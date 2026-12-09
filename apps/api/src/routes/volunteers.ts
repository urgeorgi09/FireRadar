import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import sql from '../db/client.js'
import { BULGARIA_BBOX } from '../config.js'
import { loadBulgariaBoundaryGeoJSON } from '../services/bulgariaBoundary.js'
import { requireActiveUser } from '../services/authorization.js'
import { assertTransition, DroneTransitionError, type VolunteerMissionStatus } from '../services/droneStateMachine.js'

const LocationSchema = z.object({
  lat: z.number().min(BULGARIA_BBOX.minLat).max(BULGARIA_BBOX.maxLat),
  lon: z.number().min(BULGARIA_BBOX.minLon).max(BULGARIA_BBOX.maxLon),
  accuracy_m: z.number().min(0).max(10_000).optional(),
  battery_pct: z.number().min(0).max(100).optional(),
})

const MissionStatusSchema = z.object({
  status: z.enum(['en_route', 'on_scene', 'completed', 'aborted']),
})

type VolunteerActor = { id: number }

async function requireVerifiedVolunteer(req: FastifyRequest, reply: FastifyReply) {
  await requireActiveUser(['volunteer'])(req, reply)
  if (reply.sent) return

  const actor = req.user as VolunteerActor
  const [profile] = await sql`
    SELECT is_verified
    FROM volunteer_profiles
    WHERE user_id = ${actor.id}
  `
  if (!profile?.is_verified)
    return reply.status(403).send({
      error: 'Доброволецът трябва да бъде верифициран за достъп до оперативните функции.',
    })
}

export default async function volunteerRoutes(app: FastifyInstance) {
  const boundary = loadBulgariaBoundaryGeoJSON()

  app.get('/on-duty-locations', {
    preHandler: requireActiveUser(['dispatcher', 'admin']),
  }, async () => {
    const volunteers = await sql`
      SELECT location.user_id,
        ST_AsGeoJSON(location.geom)::json AS geometry,
        location.accuracy_m, location.battery_pct, location.updated_at
      FROM volunteer_locations location
      JOIN users ON users.id = location.user_id
      WHERE users.active AND location.is_on_duty
      ORDER BY location.updated_at DESC
    `
    return {
      type: 'FeatureCollection',
      features: volunteers.map(volunteer => ({
        type: 'Feature',
        geometry: volunteer.geometry,
        properties: {
          user_id: volunteer.user_id,
          accuracy_m: volunteer.accuracy_m,
          battery_pct: volunteer.battery_pct,
          updated_at: volunteer.updated_at,
          is_on_duty: true,
        },
      })),
    }
  })

  app.post('/location', {
    preHandler: requireVerifiedVolunteer,
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const body = LocationSchema.safeParse(req.body)
    if (!body.success) return reply.status(400).send({ error: 'Невалидни координати или данни за позицията' })
    const [{ inside }] = await sql<{ inside: boolean }[]>`
      SELECT ST_Intersects(
        ST_SetSRID(ST_GeomFromGeoJSON(${boundary}), 4326),
        ST_SetSRID(ST_MakePoint(${body.data.lon}, ${body.data.lat}), 4326)
      ) AS inside
    `
    if (!inside) return reply.status(400).send({ error: 'Координатите трябва да са в България' })

    const actor = req.user as VolunteerActor
    const [location] = await sql`
      INSERT INTO volunteer_locations (user_id, geom, accuracy_m, battery_pct, is_on_duty, updated_at)
      VALUES (
        ${actor.id},
        ST_SetSRID(ST_MakePoint(${body.data.lon}, ${body.data.lat}), 4326),
        ${body.data.accuracy_m ?? null},
        ${body.data.battery_pct ?? null},
        true,
        NOW()
      )
      ON CONFLICT (user_id) DO UPDATE SET
        geom = EXCLUDED.geom,
        accuracy_m = EXCLUDED.accuracy_m,
        battery_pct = EXCLUDED.battery_pct,
        is_on_duty = true,
        updated_at = NOW()
      RETURNING user_id, updated_at
    `
    if (!location) throw new Error('Failed to store volunteer location')
    return { updated: true, updated_at: location.updated_at }
  })

  app.patch('/missions/:id', {
    preHandler: requireVerifiedVolunteer,
    config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const params = z.object({ id: z.coerce.number().int().positive() }).safeParse(req.params)
    const body = MissionStatusSchema.safeParse(req.body)
    if (!params.success || !body.success)
      return reply.status(400).send({ error: 'Невалиден идентификатор или статус на мисия' })

    const actor = req.user as VolunteerActor
    const result = await sql.begin(async tx => {
      const [mission] = await tx<{
        id: number
        assigned_to: number
        status: VolunteerMissionStatus
      }[]>`
        SELECT id, assigned_to, status
        FROM volunteer_missions
        WHERE id = ${params.data.id}
        FOR UPDATE
      `
      if (!mission)
        return { ok: false as const, error: 'Мисията не е намерена', statusCode: 404 as const }
      if (mission.assigned_to !== actor.id)
        return { ok: false as const, error: 'Можете да променяте само собствените си мисии', statusCode: 403 as const }

      try {
        assertTransition('volunteer_mission', mission.status, body.data.status)
      } catch (error) {
        if (!(error instanceof DroneTransitionError)) throw error
        return { ok: false as const, error: error.message, statusCode: 409 as const }
      }

      const [updated] = await tx`
        UPDATE volunteer_missions
        SET status = ${body.data.status}, updated_at = NOW()
        WHERE id = ${mission.id} AND assigned_to = ${actor.id}
        RETURNING id, status, updated_at
      `
      if (!updated) throw new Error('Failed to update volunteer mission')
      return { ok: true as const, mission: updated }
    })
    if (!result.ok)
      return reply.status(result.statusCode).send({ error: result.error })
    return result.mission
  })
}

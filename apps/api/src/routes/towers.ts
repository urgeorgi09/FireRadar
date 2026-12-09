import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import sql from '../db/client.js'
import { requireActiveUser } from '../services/authorization.js'
import { BULGARIA_BBOX } from '../config.js'
import { realtimeBus, toRealtimeTimestamp } from '../services/realtimeBus.js'

const TowerAlertSchema = z.object({
  lat:        z.number().min(BULGARIA_BBOX.minLat).max(BULGARIA_BBOX.maxLat),
  lon:        z.number().min(BULGARIA_BBOX.minLon).max(BULGARIA_BBOX.maxLon),
  confidence: z.number().min(0).max(1).default(0.8),
})

export default async function towerRoutes(app: FastifyInstance) {
  app.addHook('preHandler', requireActiveUser(['dispatcher', 'admin']))

  // Всички кули с покривни зони
  app.get('/', async () => {
    return sql`
      SELECT
        id, name, lat, lon,
        ST_AsGeoJSON(geom)::json        AS geom,
        ST_AsGeoJSON(cover_zone)::json  AS cover_zone,
        radius_km, status
      FROM watch_towers
      ORDER BY id
    `
  })

  app.get('/telemetry', async () => {
    const readings = await sql`
      SELECT DISTINCT ON (telemetry.tower_id)
        telemetry.tower_id, tower.name,
        ST_AsGeoJSON(tower.geom)::json AS geometry,
        telemetry.recorded_at, telemetry.payload
      FROM tower_telemetry telemetry
      JOIN watch_towers tower ON tower.id = telemetry.tower_id
      ORDER BY telemetry.tower_id, telemetry.recorded_at DESC, telemetry.id DESC
    `
    return {
      type: 'FeatureCollection',
      features: readings.map(reading => ({
        type: 'Feature',
        geometry: reading.geometry,
        properties: {
          tower_id: reading.tower_id,
          name: reading.name,
          recorded_at: reading.recorded_at,
          payload: reading.payload,
        },
      })),
    }
  })

  // Сигнал от кула (само dispatcher/admin)
  app.post('/:id/alert', async (req, reply) => {
    const user = req.user as { id: number; email: string }
    const { id } = req.params as { id: string }
    const body = TowerAlertSchema.safeParse(req.body)
    if (!body.success) return reply.status(400).send({ error: 'Невалидни данни' })

    const alert = await sql.begin(async tx => {
      const [created] = await tx`
        INSERT INTO tower_alerts (tower_id, lat, lon, geom, confidence)
        VALUES (
          ${id}, ${body.data.lat}, ${body.data.lon},
          ST_SetSRID(ST_MakePoint(${body.data.lon}, ${body.data.lat}), 4326),
          ${body.data.confidence}
        )
        RETURNING *
      `
      if (!created) throw new Error('Failed to create tower alert')
      await tx`
        INSERT INTO audit_log (actor_id, actor_email, action, target_id, details)
        VALUES (${user.id}, ${user.email}, 'tower_alert_created', ${String(created.id)},
          ${sql.json({ tower_id: id, confidence: body.data.confidence })})
      `
      return created
    })
    realtimeBus.publish('ops', {
      type: 'tower.alert.created',
      id: alert.id,
      towerId: alert.tower_id,
      status: alert.status,
      lat: alert.lat,
      lon: alert.lon,
      confidence: alert.confidence,
      createdAt: toRealtimeTimestamp(alert.created_at),
    })
    return alert
  })

  // Всички активни сигнали от кули
  app.get('/alerts', async () => {
    return sql`
      SELECT
        ta.*,
        ST_AsGeoJSON(ta.geom)::json AS geom,
        wt.name AS tower_name
      FROM tower_alerts ta
      JOIN watch_towers wt ON wt.id = ta.tower_id
      ORDER BY ta.created_at DESC
      LIMIT 100
    `
  })

  // Обновяване на статус на сигнал
  app.patch('/alerts/:id', async (req, reply) => {
    const user = req.user as { id: number; email: string }
    const { id } = req.params as { id: string }
    const TowerAlertStatusSchema = z.object({
      status: z.enum(['pending', 'confirmed', 'false_alarm', 'extinguished']),
    })
    const parsed = TowerAlertStatusSchema.safeParse(req.body)
    if (!parsed.success) return reply.status(400).send({ error: 'Невалиден статус' })
    const { status } = parsed.data

    // State machine: pending → confirmed | false_alarm
    //                confirmed → extinguished
    //                false_alarm, extinguished → (терминални)
    const ALLOWED: Record<string, string[]> = {
      pending:     ['confirmed', 'false_alarm'],
      confirmed:   ['extinguished'],
      false_alarm: [],
      extinguished:[],
    }

    const updated = await sql.begin(async tx => {
      const [current] = await tx<{ id: number; status: string }[]>`
        SELECT id, status FROM tower_alerts WHERE id = ${id} FOR UPDATE
      `
      if (!current) return { ok: false as const, error: 'Сигналът не е намерен', code: 404 as const }
      if (!ALLOWED[current.status]?.includes(status))
        return { ok: false as const,
          error: `Преходът ${current.status} → ${status} не е позволен`,
          code: 409 as const }

      const [alert] = await tx`
        UPDATE tower_alerts SET status = ${status}, updated_at = NOW()
        WHERE id = ${id} RETURNING *
      `
      if (!alert) throw new Error('Failed to update tower alert')
      await tx`
        INSERT INTO audit_log (actor_id, actor_email, action, target_id, details)
        VALUES (${user.id}, ${user.email}, ${`tower_alert_${status}`}, ${id},
          ${sql.json({ from: current.status, to: status })})
      `
      return { ok: true as const, alert }
    })
    if (!updated.ok) return reply.status(updated.code).send({ error: updated.error })
    realtimeBus.publish('ops', {
      type: 'tower.alert.updated',
      id: updated.alert.id,
      status: updated.alert.status,
    })
    return updated.alert
  })
}

/**
 * Admin-only routes — управление на потребители, audit log, статистика.
 * Auth: requireActiveUser(['admin']) hook в plugin обхвата.
 */
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import sql from '../db/client.js'
import { requireActiveUser } from '../services/authorization.js'
import { loadBulgariaBoundaryGeoJSON } from '../services/bulgariaBoundary.js'

const RoleSchema   = z.object({ role: z.enum(['citizen', 'dispatcher', 'admin']) })
const StatusSchema = z.object({ active: z.boolean() })
const AirspaceSchema = z.object({
  name: z.string().trim().min(3).max(120),
  geometry: z.object({
    type: z.literal('Polygon'),
    coordinates: z.array(
      z.array(z.tuple([z.number(), z.number()])).min(4),
    ).min(1),
  }).superRefine((geometry, context) => {
    geometry.coordinates.forEach((ring, index) => {
      const first = ring[0]
      const last = ring[ring.length - 1]
      if (first[0] !== last[0] || first[1] !== last[1])
        context.addIssue({ code: z.ZodIssueCode.custom, path: ['coordinates', index], message: 'Контурът трябва да е затворен' })
    })
  }),
  valid_until: z.string().datetime(),
}).superRefine((zone, context) => {
  if (Date.parse(zone.valid_until) <= Date.now())
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['valid_until'], message: 'Крайният срок трябва да е в бъдещето' })
})

export default async function adminRoutes(app: FastifyInstance) {
  // Един hook за целия plugin — проверява JWT и admin роля
  app.addHook('preHandler', requireActiveUser(['admin']))

  // ── Потребители ──────────────────────────────────────────────────────────

  app.get('/users', async () => {
    return sql`SELECT id, email, role, active, created_at FROM users ORDER BY created_at DESC`
  })

  app.patch('/users/:id/role', async (req, reply) => {
    const params = z.object({ id: z.coerce.number().int().positive() }).safeParse(req.params)
    const body = RoleSchema.safeParse(req.body)
    if (!params.success || !body.success) return reply.status(400).send({ error: 'Невалидна роля' })

    const actor = req.user as { id: number; email: string }
    const { id } = params.data

    // Администраторът не може да промени собствената си роля —
    // иначе може случайно да изгуби admin достъп.
    if (actor.id === id)
      return reply.status(400).send({ error: 'Не можете да промените собствената си роля' })

    // Четем старата роля ПРЕДИ UPDATE — RETURNING връща вече новата
    const [before] = await sql`SELECT role FROM users WHERE id = ${id}`
    if (!before) return reply.status(404).send({ error: 'Потребителят не е намерен' })

    const [updated] = await sql`
      UPDATE users SET role = ${body.data.role} WHERE id = ${id}
      RETURNING id, email, role
    `
    if (!updated) return reply.status(404).send({ error: 'Потребителят не е намерен' })

    await sql`
      INSERT INTO audit_log (actor_id, actor_email, action, target_id, details)
      VALUES (${actor.id}, ${actor.email}, 'change_role', ${id},
              ${sql.json({ old_role: before.role, new_role: body.data.role })})
    `
    return updated
  })

  app.patch('/users/:id/status', async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = StatusSchema.safeParse(req.body)
    if (!body.success) return reply.status(400).send({ error: 'Невалиден статус' })

    const actor = req.user as { id: number; email: string }
    if (String(actor.id) === id)
      return reply.status(400).send({ error: 'Не можете да деактивирате собствения си акаунт' })

    const [updated] = await sql`
      UPDATE users SET active = ${body.data.active} WHERE id = ${id}
      RETURNING id, email, role, active
    `
    if (!updated) return reply.status(404).send({ error: 'Потребителят не е намерен' })

    await sql`
      INSERT INTO audit_log (actor_id, actor_email, action, target_id, details)
      VALUES (${actor.id}, ${actor.email},
              ${body.data.active ? 'activate_user' : 'deactivate_user'},
              ${id}, ${sql.json({ email: updated.email })})
    `
    return updated
  })

  app.patch('/verify/volunteers/:userId', async (req, reply) => {
    const params = z.object({ userId: z.coerce.number().int().positive() }).safeParse(req.params)
    const body = z.object({ is_verified: z.boolean() }).safeParse(req.body)
    if (!params.success || !body.success)
      return reply.status(400).send({ error: 'Невалидни данни за верификация' })

    const actor = req.user as { id: number; email: string }
    const result = await sql.begin(async tx => {
      const [updated] = await tx`
        UPDATE volunteer_profiles AS profile
        SET is_verified = ${body.data.is_verified},
            verified_by = CASE WHEN ${body.data.is_verified} THEN ${actor.id} ELSE NULL END,
            verified_at = CASE WHEN ${body.data.is_verified} THEN NOW() ELSE NULL END
        FROM users AS target
        WHERE profile.user_id = target.id
          AND target.id = ${params.data.userId}
          AND target.role = 'volunteer'
        RETURNING profile.user_id, profile.is_verified
      `
      if (!updated)
        return { ok: false as const, error: 'Верифициран volunteer профил не е намерен' }
      await tx`
        INSERT INTO audit_log (actor_id, actor_email, action, target_id, details)
        VALUES (
          ${actor.id},
          ${actor.email},
          ${body.data.is_verified ? 'verify_volunteer' : 'revoke_volunteer_verification'},
          ${params.data.userId},
          ${sql.json({ is_verified: body.data.is_verified })}
        )
      `
      return { ok: true as const, profile: updated }
    })
    if (!result.ok) return reply.status(404).send({ error: result.error })
    return result.profile
  })

  app.patch('/verify/drone-operators/:userId', async (req, reply) => {
    const params = z.object({ userId: z.coerce.number().int().positive() }).safeParse(req.params)
    const body = z.object({ is_verified: z.boolean() }).safeParse(req.body)
    if (!params.success || !body.success)
      return reply.status(400).send({ error: 'Невалидни данни за верификация' })

    const actor = req.user as { id: number; email: string }
    const result = await sql.begin(async tx => {
      const [updated] = await tx`
        UPDATE drone_operators AS operator
        SET is_verified = ${body.data.is_verified}
        FROM users AS target
        WHERE operator.user_id = target.id
          AND target.id = ${params.data.userId}
          AND target.role = 'pilot'
        RETURNING operator.user_id, operator.is_verified
      `
      if (!updated)
        return { ok: false as const, error: 'Профил на drone operator не е намерен' }
      await tx`
        INSERT INTO audit_log (actor_id, actor_email, action, target_id, details)
        VALUES (
          ${actor.id},
          ${actor.email},
          ${body.data.is_verified ? 'verify_drone_operator' : 'revoke_drone_operator_verification'},
          ${params.data.userId},
          ${sql.json({ is_verified: body.data.is_verified })}
        )
      `
      return { ok: true as const, profile: updated }
    })
    if (!result.ok) return reply.status(404).send({ error: result.error })
    return result.profile
  })

  app.post('/airspace', async (req, reply) => {
    const body = AirspaceSchema.safeParse(req.body)
    if (!body.success)
      return reply.status(400).send({ error: 'Невалидно име, контур или срок на NOTAM зоната' })

    const actor = req.user as { id: number; email: string }
    const geometry = JSON.stringify(body.data.geometry)
    const boundary = loadBulgariaBoundaryGeoJSON()
    const result = await sql.begin(async tx => {
      const [zone] = await tx`
        WITH drawn AS (
          SELECT ST_SetSRID(ST_GeomFromGeoJSON(${geometry}), 4326) AS geom
        )
        INSERT INTO airspace_zones (zone_type, name, geom, valid_from, valid_until, is_active)
        SELECT 'NOTAM_ACTIVE', ${body.data.name}, ST_Multi(drawn.geom), NOW(),
          ${body.data.valid_until}::timestamptz, true
        FROM drawn
        WHERE ST_IsValid(drawn.geom)
          AND ST_Covers(ST_SetSRID(ST_GeomFromGeoJSON(${boundary}), 4326), drawn.geom)
        RETURNING id, zone_type, name, ST_AsGeoJSON(geom)::json AS geometry,
          valid_from, valid_until, is_active
      `
      if (!zone) return null

      await tx`
        INSERT INTO audit_log (actor_id, actor_email, action, target_id, details)
        VALUES (
          ${actor.id}, ${actor.email}, 'airspace_notam_created', ${String(zone.id)},
          ${sql.json({ name: zone.name, zone_type: zone.zone_type, valid_until: zone.valid_until })}
        )
      `
      return zone
    })
    if (!result)
      return reply.status(400).send({ error: 'Контурът трябва да е валиден и изцяло в България' })
    return reply.status(201).send(result)
  })

  // DELETE /admin/airspace/:id
  //
  // Твърдо изтриване (DELETE), не меко (is_active=false).
  // Основание: airspace_zones няма FK от drone_missions или audit_log
  // (те пазят zone id като TEXT в target_id, не като FK). Зоните
  // изтичат сами по valid_until — мекото изтриване би дублирало
  // тази логика. Ако в бъдеще се добави FK за история на
  // блокирани dispatch-и, ще трябва миграция към ON DELETE SET NULL.
  app.delete('/airspace/:id', async (req, reply) => {
    const params = z.object({ id: z.coerce.number().int().positive() }).safeParse(req.params)
    if (!params.success)
      return reply.status(400).send({ error: 'Невалиден идентификатор на зона' })

    const actor = req.user as { id: number; email: string }
    const { id } = params.data
    const result = await sql.begin(async tx => {
      const [deleted] = await tx`
        DELETE FROM airspace_zones
        WHERE id = ${id}
        RETURNING id, name, zone_type
      `
      if (!deleted) return null
      await tx`
        INSERT INTO audit_log (actor_id, actor_email, action, target_id, details)
        VALUES (
          ${actor.id}, ${actor.email}, 'airspace_notam_deleted', ${String(id)},
          ${sql.json({ name: deleted.name, zone_type: deleted.zone_type })}
        )
      `
      return deleted
    })
    if (!result)
      return reply.status(404).send({ error: 'Зоната не е намерена' })
    return result
  })

  // ── Audit log ────────────────────────────────────────────────────────────

  app.get('/audit', async (req) => {
    const query = z.object({
      limit:  z.coerce.number().int().min(1).max(200).default(50),
      offset: z.coerce.number().int().min(0).default(0),
    }).safeParse(req.query)
    if (!query.success) return { error: 'Невалидни параметри' }
    const { limit, offset } = query.data
    return sql`
      SELECT * FROM audit_log
      ORDER BY created_at DESC
      LIMIT ${limit}
      OFFSET ${offset}
    `
  })

  // ── Чакащи верификации ───────────────────────────────────────────────────

  app.get('/pending-verifications', async (req, reply) => {
    const query = z.object({
      status: z.enum(['pending', 'verified', 'all']).default('pending'),
    }).safeParse(req.query)
    if (!query.success) return reply.status(400).send({ error: 'Невалиден status параметър' })
    const { status } = query.data

    const volunteerFilter = status === 'pending'
      ? sql`WHERE NOT vp.is_verified`
      : status === 'verified'
        ? sql`WHERE vp.is_verified`
        : sql``
    const operatorFilter = status === 'pending'
      ? sql`WHERE NOT dop.is_verified`
      : status === 'verified'
        ? sql`WHERE dop.is_verified`
        : sql``

    const volunteers = await sql`
      SELECT vp.user_id, u.email, vp.formation_name, vp.zzb_certificate_no,
             vp.is_verified, vp.verified_at
      FROM volunteer_profiles vp
      JOIN users u ON u.id = vp.user_id
      ${volunteerFilter}
      ORDER BY vp.user_id
    `
    const operators = await sql`
      SELECT dop.user_id, u.email, dop.gva_operator_id, dop.pilot_license_cat,
             dop.license_expires_at, dop.is_verified
      FROM drone_operators dop
      JOIN users u ON u.id = dop.user_id
      ${operatorFilter}
      ORDER BY dop.user_id
    `
    return { volunteers, operators }
  })

  // ── Системна статистика ──────────────────────────────────────────────────

  app.get('/stats', async () => {
    const [stats] = await sql`
      SELECT
        (SELECT COUNT(*) FROM users)                             AS total_users,
        (SELECT COUNT(*) FROM users WHERE role='citizen')        AS citizens,
        (SELECT COUNT(*) FROM users WHERE role='dispatcher')     AS dispatchers,
        (SELECT COUNT(*) FROM cells)                             AS total_cells,
        (SELECT COUNT(*) FROM risk_forecasts)                    AS total_forecasts,
        (SELECT COUNT(*) FROM alerts)                            AS total_alerts,
        (SELECT COUNT(*) FROM alerts WHERE status='confirmed')   AS confirmed_alerts,
        (SELECT COUNT(*) FROM tower_alerts)                      AS tower_alerts,
        (SELECT COUNT(*) FROM drones WHERE status != 'idle')     AS active_drones,
        (SELECT MAX(created_at) FROM risk_forecasts)             AS last_forecast_at,
        (SELECT COUNT(*) FROM push_subscriptions WHERE is_active) AS push_subscribers,
        (SELECT COUNT(*) FROM volunteer_profiles WHERE NOT is_verified) AS pending_volunteers,
        (SELECT COUNT(*) FROM drone_operators WHERE NOT is_verified)    AS pending_operators
    `
    return stats
  })
}

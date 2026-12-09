/**
 * Drones API
 * - GET /drones — списък (само dispatcher/admin)
 * - POST /dispatch/recon — изпращане на разузнавателен дрон
 * - POST /dispatch/tanker — изпращане на водоносен дрон
 * - PATCH /:id/status — обновяване на статус
 * - POST /:id/move — симулиране на движение (позиция по интерполация)
 */
import type { FastifyInstance } from 'fastify'
import type { TransactionSql } from 'postgres'
import { z } from 'zod'
import sql from '../db/client.js'
import { requireActiveUser } from '../services/authorization.js'
import { assertTransition, DroneTransitionError, type DroneStatus } from '../services/droneStateMachine.js'
import { realtimeBus } from '../services/realtimeBus.js'

type DispatchActor = { id: number; email: string }
type AirspaceZone = { id: number; name: string; zone_type: string }
type DispatchTarget = { lat: number; lon: number; type: 'tower_alert' | 'citizen_alert'; id: number }

const BLOCKING_AIRSPACE_TYPES = ['NOTAM_ACTIVE', 'GVA_RESTRICTED'] as const

async function checkDispatchAirspace(
  tx: TransactionSql,
  actor: DispatchActor,
  target: DispatchTarget,
) {
  const zones = await tx<AirspaceZone[]>`
    SELECT z.id, z.name, z.zone_type
    FROM airspace_zones z
    WHERE z.is_active
      AND (z.valid_from IS NULL OR z.valid_from <= NOW())
      AND (z.valid_until IS NULL OR z.valid_until > NOW())
      AND z.zone_type IN ('NOTAM_ACTIVE', 'GVA_RESTRICTED', 'NATURA2000')
      AND ST_Intersects(
        z.geom,
        ST_SetSRID(ST_MakePoint(${target.lon}, ${target.lat}), 4326)
      )
    ORDER BY z.id
  `
  const blockedZone = zones.find(zone =>
    BLOCKING_AIRSPACE_TYPES.some(zoneType => zoneType === zone.zone_type),
  ) ?? null
  if (blockedZone) {
    await tx`
      INSERT INTO audit_log (actor_id, actor_email, action, target_id, details)
      VALUES (
        ${actor.id},
        ${actor.email},
        'dispatch_blocked_airspace',
        ${`airspace_zone:${blockedZone.id}`},
        ${sql.json({
          target_type: target.type,
          target_id: target.id,
          lat: target.lat,
          lon: target.lon,
          zone: blockedZone,
        })}
      )
    `
  }
  return {
    blockedZone,
    warnings: zones.filter(zone => zone.zone_type === 'NATURA2000'),
  }
}

function publishDroneStatus(id: number, status: string, lat: number | null, lon: number | null) {
  realtimeBus.publish('ops', { type: 'drone.status.updated', id, status, lat, lon })
}

export default async function droneRoutes(app: FastifyInstance) {
  app.addHook('preHandler', requireActiveUser(['dispatcher', 'admin']))

  // ── GET /drones ──────────────────────────────────────────────────────────
  app.get('/', async () => {
    return sql`
      SELECT
        d.*,
        ST_AsGeoJSON(d.base_geom)::json       AS base_geom,
        ST_AsGeoJSON(d.current_geom)::json    AS current_geom,
        ST_AsGeoJSON(d.mission_polygon)::json AS mission_polygon
      FROM drones d
      ORDER BY d.type, d.id
    `
  })

  // ── POST /dispatch/recon ─────────────────────────────────────────────────
  //
  // Конкурентен достъп: FOR UPDATE SKIP LOCKED.
  //   При едновременни заявки за изпращане (напр. два диспечера кликват
  //   едновременно) обикновеното SELECT би върнало един и същ свободен дрон
  //   и на двете транзакции. FOR UPDATE заключва избрания ред, а SKIP LOCKED
  //   кара втората транзакция да прескочи заключения ред, вместо да чака —
  //   така тя или намери следващия свободен дрон, или върне 409.
  //   Транзакцията гарантира, че заключването и UPDATE-ът са атомарни.
  app.post('/dispatch/recon', async (req, reply) => {
    const body = z.object({ tower_alert_id: z.number().int().positive() }).safeParse(req.body)
    if (!body.success) return reply.status(400).send({ error: 'Невалиден tower_alert_id' })
    const { tower_alert_id } = body.data
    const actor = req.user as { id: number; email: string }
    const result = await sql.begin(async tx => {
      const [alert] = await tx<{ id: number; lat: number; lon: number; status: string }[]>`
        SELECT id, lat, lon, status FROM tower_alerts WHERE id = ${tower_alert_id}
      `
      if (!alert) return { ok: false as const, error: 'Сигналът не е намерен', status: 404 as const }

      const airspace = await checkDispatchAirspace(tx, actor, {
        type: 'tower_alert',
        id: alert.id,
        lat: alert.lat,
        lon: alert.lon,
      })
      if (airspace.blockedZone)
        return {
          ok: false as const,
          error: 'Целта попада в забранена въздушна зона',
          status: 409 as const,
          zone: airspace.blockedZone,
        }

      const [drone] = await tx<{ id: number; name: string; base_lat: number; base_lon: number }[]>`
        SELECT d.*
        FROM drones d
        WHERE d.type = 'recon' AND d.status = 'idle'
        ORDER BY ST_Distance(
          d.base_geom::geography,
          ST_SetSRID(ST_MakePoint(${alert.lon}, ${alert.lat}), 4326)::geography
        )
        LIMIT 1
        FOR UPDATE SKIP LOCKED
      `
      if (!drone) return { ok: false as const, error: 'Няма свободен разузнавателен дрон в момента. Опитай след малко.', status: 409 as const }

      assertTransition('idle', 'en_route')
      const delta = 0.009
      const missionPoly = `POLYGON((
        ${alert.lon - delta} ${alert.lat - delta},
        ${alert.lon + delta} ${alert.lat - delta},
        ${alert.lon + delta} ${alert.lat + delta},
        ${alert.lon - delta} ${alert.lat + delta},
        ${alert.lon - delta} ${alert.lat - delta}
      ))`
      const [updated] = await tx<{ id: number; name: string; status: string; base_lat: number; base_lon: number; tower_alert_id: number }[]>`
        UPDATE drones SET
          status = 'en_route', current_lat = base_lat, current_lon = base_lon,
          current_geom = base_geom,
          mission_polygon = ST_SetSRID(ST_GeomFromText(${missionPoly}), 4326),
          tower_alert_id = ${tower_alert_id}, updated_at = NOW()
        WHERE id = ${drone.id}
        RETURNING id, name, status, base_lat, base_lon, tower_alert_id
      `
      if (!updated) throw new Error('Failed to update dispatched drone')
      await tx`UPDATE tower_alerts SET drone_recon_id = ${drone.id}, updated_at = NOW() WHERE id = ${tower_alert_id}`
      const [mission] = await tx<{ id: number }[]>`
        INSERT INTO drone_missions (drone_id, tower_alert_id, status)
        VALUES (${drone.id}, ${tower_alert_id}, 'dispatched')
        RETURNING id
      `
      if (!mission) throw new Error('Failed to create drone mission')
      await tx`
        INSERT INTO audit_log (actor_id, actor_email, action, target_id, details)
        VALUES (${actor.id}, ${actor.email}, 'dispatch_drone', ${String(drone.id)},
          ${sql.json({ drone_type: 'recon', tower_alert_id })})
      `
      return {
        ok: true as const,
        drone: updated,
        missionId: mission.id,
        warnings: airspace.warnings,
        baseLat: drone.base_lat,
        baseLon: drone.base_lon,
        targetLat: alert.lat,
        targetLon: alert.lon,
      }
    })
    if (!result.ok)
      return reply.status(result.status).send({
        error: result.error,
        ...('zone' in result ? { zone: result.zone } : {}),
      })
    publishDroneStatus(result.drone.id, result.drone.status, result.baseLat, result.baseLon)
    startDroneAnimation(result.drone.id, result.baseLat, result.baseLon, result.targetLat, result.targetLon, 'recon', app, result.missionId)
    return {
      drone: result.drone,
      message: `${result.drone.name} изпратен към сигнал #${tower_alert_id}`,
      ...(result.warnings.length ? { warnings: result.warnings } : {}),
    }
  })

  app.post('/dispatch/citizen-alert', async (req, reply) => {
    const body = z.object({ alert_id: z.number().int().positive() }).safeParse(req.body)
    if (!body.success) return reply.status(400).send({ error: 'Невалиден граждански сигнал' })
    const { alert_id } = body.data
    const actor = req.user as { id: number; email: string }
    const result = await sql.begin(async tx => {
      const [alert] = await tx<{ id: number; lat: number; lon: number; status: string; drone_recon_id: number | null }[]>`
        SELECT id, lat, lon, status, drone_recon_id
        FROM alerts
        WHERE id = ${alert_id}
        FOR UPDATE
      `
      if (!alert) return { ok: false as const, error: 'Сигналът не е намерен', status: 404 as const }
      if (alert.status === 'dismissed')
        return { ok: false as const, error: 'Отхвърлен сигнал не може да получи дрон', status: 409 as const }
      if (alert.drone_recon_id)
        return { ok: false as const, error: 'Към този сигнал вече е изпратен дрон', status: 409 as const }

      const airspace = await checkDispatchAirspace(tx, actor, {
        type: 'citizen_alert',
        id: alert.id,
        lat: alert.lat,
        lon: alert.lon,
      })
      if (airspace.blockedZone)
        return {
          ok: false as const,
          error: 'Целта попада в забранена въздушна зона',
          status: 409 as const,
          zone: airspace.blockedZone,
        }

      const [drone] = await tx<{ id: number; name: string; base_lat: number; base_lon: number }[]>`
        SELECT d.id, d.name, d.base_lat, d.base_lon
        FROM drones d
        WHERE d.type = 'recon' AND d.status = 'idle'
        ORDER BY ST_Distance(
          d.base_geom::geography,
          ST_SetSRID(ST_MakePoint(${alert.lon}, ${alert.lat}), 4326)::geography
        )
        LIMIT 1
        FOR UPDATE SKIP LOCKED
      `
      if (!drone)
        return { ok: false as const, error: 'Няма свободен разузнавателен дрон в момента.', status: 409 as const }

      assertTransition('idle', 'en_route')
      const delta = 0.009
      const missionPoly = `POLYGON((
        ${alert.lon - delta} ${alert.lat - delta},
        ${alert.lon + delta} ${alert.lat - delta},
        ${alert.lon + delta} ${alert.lat + delta},
        ${alert.lon - delta} ${alert.lat + delta},
        ${alert.lon - delta} ${alert.lat - delta}
      ))`
      await tx`
        UPDATE drones SET
          status = 'en_route',
          current_lat = base_lat,
          current_lon = base_lon,
          current_geom = base_geom,
          mission_polygon = ST_SetSRID(ST_GeomFromText(${missionPoly}), 4326),
          citizen_alert_id = ${alert.id},
          updated_at = NOW()
        WHERE id = ${drone.id}
      `
      await tx`UPDATE alerts SET drone_recon_id = ${drone.id} WHERE id = ${alert.id}`
      const [mission] = await tx<{ id: number }[]>`
        INSERT INTO drone_missions (drone_id, alert_id, status)
        VALUES (${drone.id}, ${alert.id}, 'dispatched')
        RETURNING id
      `
      if (!mission) throw new Error('Failed to create drone mission')
      await tx`
        INSERT INTO audit_log (actor_id, actor_email, action, target_id, details)
        VALUES (${actor.id}, ${actor.email}, 'dispatch_drone', ${String(drone.id)},
          ${sql.json({ drone_type: 'recon', citizen_alert_id: alert.id })})
      `
      return { ok: true as const, alert, drone, missionId: mission.id, warnings: airspace.warnings }
    })
    if (!result.ok)
      return reply.status(result.status).send({
        error: result.error,
        ...('zone' in result ? { zone: result.zone } : {}),
      })
    publishDroneStatus(result.drone.id, 'en_route', result.drone.base_lat, result.drone.base_lon)
    startDroneAnimation(result.drone.id, result.drone.base_lat, result.drone.base_lon, result.alert.lat, result.alert.lon, 'recon', app, result.missionId)
    return {
      drone: result.drone,
      message: `${result.drone.name} изпратен към граждански сигнал #${alert_id}`,
      ...(result.warnings.length ? { warnings: result.warnings } : {}),
    }
  })

  app.post('/dispatch/citizen-alert/tanker', async (req, reply) => {
    const body = z.object({ alert_id: z.number().int().positive() }).safeParse(req.body)
    if (!body.success) return reply.status(400).send({ error: 'Невалиден граждански сигнал' })
    const { alert_id } = body.data
    const actor = req.user as { id: number; email: string }
    const result = await sql.begin(async tx => {
      const [alert] = await tx<{
        id: number
        lat: number
        lon: number
        status: string
        drone_tanker_id: number | null
      }[]>`
        SELECT id, lat, lon, status, drone_tanker_id
        FROM alerts
        WHERE id = ${alert_id}
        FOR UPDATE
      `
      if (!alert) return { ok: false as const, error: 'Сигналът не е намерен', status: 404 as const }
      if (alert.status !== 'confirmed')
        return { ok: false as const, error: 'Водоноска може да се изпрати само към потвърден граждански сигнал', status: 409 as const }
      if (alert.drone_tanker_id)
        return { ok: false as const, error: 'Към този сигнал вече е изпратена водоноска', status: 409 as const }

      const airspace = await checkDispatchAirspace(tx, actor, {
        type: 'citizen_alert',
        id: alert.id,
        lat: alert.lat,
        lon: alert.lon,
      })
      if (airspace.blockedZone)
        return {
          ok: false as const,
          error: 'Целта попада в забранена въздушна зона',
          status: 409 as const,
          zone: airspace.blockedZone,
        }

      const [drone] = await tx<{ id: number; name: string; base_lat: number; base_lon: number }[]>`
        SELECT d.id, d.name, d.base_lat, d.base_lon
        FROM drones d
        WHERE d.type = 'tanker' AND d.status = 'idle'
        ORDER BY ST_Distance(
          d.base_geom::geography,
          ST_SetSRID(ST_MakePoint(${alert.lon}, ${alert.lat}), 4326)::geography
        )
        LIMIT 1
        FOR UPDATE SKIP LOCKED
      `
      if (!drone)
        return { ok: false as const, error: 'Няма свободна водоноска в момента.', status: 409 as const }

      assertTransition('idle', 'en_route')
      const delta = 0.005
      const missionPoly = `POLYGON((
        ${alert.lon - delta} ${alert.lat - delta},
        ${alert.lon + delta} ${alert.lat - delta},
        ${alert.lon + delta} ${alert.lat + delta},
        ${alert.lon - delta} ${alert.lat + delta},
        ${alert.lon - delta} ${alert.lat - delta}
      ))`
      await tx`
        UPDATE drones SET
          status = 'en_route',
          current_lat = base_lat,
          current_lon = base_lon,
          current_geom = base_geom,
          mission_polygon = ST_SetSRID(ST_GeomFromText(${missionPoly}), 4326),
          citizen_alert_id = ${alert.id},
          updated_at = NOW()
        WHERE id = ${drone.id}
      `
      await tx`UPDATE alerts SET drone_tanker_id = ${drone.id} WHERE id = ${alert.id}`
      const [mission] = await tx<{ id: number }[]>`
        INSERT INTO drone_missions (drone_id, alert_id, status)
        VALUES (${drone.id}, ${alert.id}, 'dispatched')
        RETURNING id
      `
      if (!mission) throw new Error('Failed to create drone mission')
      await tx`
        INSERT INTO audit_log (actor_id, actor_email, action, target_id, details)
        VALUES (${actor.id}, ${actor.email}, 'dispatch_drone', ${String(drone.id)},
          ${sql.json({ drone_type: 'tanker', citizen_alert_id: alert.id })})
      `
      return { ok: true as const, alert, drone, missionId: mission.id, warnings: airspace.warnings }
    })
    if (!result.ok)
      return reply.status(result.status).send({
        error: result.error,
        ...('zone' in result ? { zone: result.zone } : {}),
      })
    publishDroneStatus(result.drone.id, 'en_route', result.drone.base_lat, result.drone.base_lon)
    startDroneAnimation(result.drone.id, result.drone.base_lat, result.drone.base_lon, result.alert.lat, result.alert.lon, 'tanker', app, result.missionId)
    return {
      drone: result.drone,
      message: `${result.drone.name} изпратена към граждански сигнал #${alert_id}`,
      ...(result.warnings.length ? { warnings: result.warnings } : {}),
    }
  })

  // ── POST /dispatch/tanker ─────────────────────────────────────────────────
  // Вж. коментара при dispatch/recon за обяснение на FOR UPDATE SKIP LOCKED.
  // Водоноска се изпраща само към ПОТВЪРДЕН пожар — диспечерът трябва първо
  // да потвърди сигнала от кулата, преди да изпрати танк. Това предотвратява
  // изпращане на скъп ресурс към фалшива тревога.
  app.post('/dispatch/tanker', async (req, reply) => {
    const body = z.object({ tower_alert_id: z.number().int().positive() }).safeParse(req.body)
    if (!body.success) return reply.status(400).send({ error: 'Невалиден tower_alert_id' })
    const { tower_alert_id } = body.data
    const actor = req.user as { id: number; email: string }
    const result = await sql.begin(async tx => {
      const [alert] = await tx<{ id: number; lat: number; lon: number; status: string }[]>`
        SELECT id, lat, lon, status FROM tower_alerts WHERE id = ${tower_alert_id} FOR SHARE
      `
      if (!alert) return { ok: false as const, error: 'Сигналът не е намерен', status: 404 as const }
      if (alert.status !== 'confirmed')
        return { ok: false as const, error: 'Водоноска може да се изпрати само към потвърден пожар', status: 409 as const }

      const airspace = await checkDispatchAirspace(tx, actor, {
        type: 'tower_alert',
        id: alert.id,
        lat: alert.lat,
        lon: alert.lon,
      })
      if (airspace.blockedZone)
        return {
          ok: false as const,
          error: 'Целта попада в забранена въздушна зона',
          status: 409 as const,
          zone: airspace.blockedZone,
        }

      const [drone] = await tx<{ id: number; name: string; base_lat: number; base_lon: number }[]>`
        SELECT d.*
        FROM drones d
        WHERE d.type = 'tanker' AND d.status = 'idle'
        ORDER BY ST_Distance(
          d.base_geom::geography,
          ST_SetSRID(ST_MakePoint(${alert.lon}, ${alert.lat}), 4326)::geography
        )
        LIMIT 1
        FOR UPDATE SKIP LOCKED
      `
      if (!drone) return { ok: false as const, error: 'Няма свободна водоноска в момента.', status: 409 as const }

      assertTransition('idle', 'en_route')
      const delta = 0.005
      const missionPoly = `POLYGON((
        ${alert.lon - delta} ${alert.lat - delta},
        ${alert.lon + delta} ${alert.lat - delta},
        ${alert.lon + delta} ${alert.lat + delta},
        ${alert.lon - delta} ${alert.lat + delta},
        ${alert.lon - delta} ${alert.lat - delta}
      ))`
      const [updated] = await tx<{ id: number; name: string; status: string; base_lat: number; base_lon: number; tower_alert_id: number }[]>`
        UPDATE drones SET
          status = 'en_route', current_lat = base_lat, current_lon = base_lon,
          current_geom = base_geom,
          mission_polygon = ST_SetSRID(ST_GeomFromText(${missionPoly}), 4326),
          tower_alert_id = ${tower_alert_id}, updated_at = NOW()
        WHERE id = ${drone.id}
        RETURNING id, name, status, base_lat, base_lon, tower_alert_id
      `
      if (!updated) throw new Error('Failed to update dispatched drone')
      await tx`UPDATE tower_alerts SET drone_tanker_id = ${drone.id}, updated_at = NOW() WHERE id = ${tower_alert_id}`
      const [mission] = await tx<{ id: number }[]>`
        INSERT INTO drone_missions (drone_id, tower_alert_id, status)
        VALUES (${drone.id}, ${tower_alert_id}, 'dispatched')
        RETURNING id
      `
      if (!mission) throw new Error('Failed to create drone mission')
      await tx`
        INSERT INTO audit_log (actor_id, actor_email, action, target_id, details)
        VALUES (${actor.id}, ${actor.email}, 'dispatch_drone', ${String(drone.id)},
          ${sql.json({ drone_type: 'tanker', tower_alert_id })})
      `
      return {
        ok: true as const,
        drone: updated,
        missionId: mission.id,
        warnings: airspace.warnings,
        baseLat: drone.base_lat,
        baseLon: drone.base_lon,
        targetLat: alert.lat,
        targetLon: alert.lon,
      }
    })
    if (!result.ok)
      return reply.status(result.status).send({
        error: result.error,
        ...('zone' in result ? { zone: result.zone } : {}),
      })
    publishDroneStatus(result.drone.id, result.drone.status, result.baseLat, result.baseLon)
    startDroneAnimation(result.drone.id, result.baseLat, result.baseLon, result.targetLat, result.targetLon, 'tanker', app, result.missionId)
    return {
      drone: result.drone,
      message: `${result.drone.name} изпратена към пожар #${tower_alert_id}`,
      ...(result.warnings.length ? { warnings: result.warnings } : {}),
    }
  })

  // ── PATCH /:id/status ────────────────────────────────────────────────────
  app.patch('/:id/status', async (req, reply) => {
    const { id } = req.params as { id: string }
    const actor = req.user as { id: number; email: string }
    const DroneStatusSchema = z.object({
      status:      z.enum(['idle', 'en_route', 'inspecting', 'firefighting', 'returning']),
      current_lat: z.number().optional(),
      current_lon: z.number().optional(),
    })
    const parsed = DroneStatusSchema.safeParse(req.body)
    if (!parsed.success) return reply.status(400).send({ error: 'Невалиден статус' })
    const { status, current_lat, current_lon } = parsed.data

    const updated = await sql.begin(async tx => {
      const [current] = await tx<{ id: number; status: DroneStatus }[]>`
        SELECT id, status FROM drones WHERE id = ${id} FOR UPDATE
      `
      if (!current) return { ok: false as const, error: 'Дронът не е намерен', code: 404 as const }
      try {
        assertTransition(current.status, status)
      } catch (error) {
        if (!(error instanceof DroneTransitionError)) throw error
        return { ok: false as const, error: error.message, code: 409 as const }
      }

      const [drone] = await tx`
        UPDATE drones SET
          status       = ${status},
          current_lat  = COALESCE(${current_lat ?? null}::double precision, current_lat),
          current_lon  = COALESCE(${current_lon ?? null}::double precision, current_lon),
          current_geom = CASE
            WHEN ${current_lat ?? null}::double precision IS NOT NULL
              OR ${current_lon ?? null}::double precision IS NOT NULL
            THEN ST_SetSRID(ST_MakePoint(
              COALESCE(${current_lon ?? null}::double precision, current_lon, base_lon),
              COALESCE(${current_lat ?? null}::double precision, current_lat, base_lat)
            ), 4326)
            ELSE current_geom
          END,
          tower_alert_id   = CASE WHEN ${status} = 'idle' THEN NULL ELSE tower_alert_id END,
          citizen_alert_id = CASE WHEN ${status} = 'idle' THEN NULL ELSE citizen_alert_id END,
          updated_at   = NOW()
        WHERE id = ${id}
        RETURNING id, name, status, current_lat, current_lon
      `
      if (!drone) throw new Error('Failed to update drone status')
      await tx`
        INSERT INTO audit_log (actor_id, actor_email, action, target_id, details)
        VALUES (${actor.id}, ${actor.email}, 'drone_status_changed', ${id},
          ${sql.json({ from: current.status, to: status })})
      `
      return { ok: true as const, drone }
    })
    if (!updated.ok) return reply.status(updated.code).send({ error: updated.error })
    publishDroneStatus(
      updated.drone.id,
      updated.drone.status,
      updated.drone.current_lat ?? null,
      updated.drone.current_lon ?? null,
    )
    return updated.drone
  })
}

/**
 * Симулира движението на дрон по права линия в три фази:
 *   1. en_route: интерполира позицията от базата към целта за MOVE_STEPS секунди.
 *   2. inspecting/firefighting: стои на целта MISSION_DURATION ms.
 *   3. returning: интерполира обратно към базата.
 *
 * Позициите се записват в базата и се публикуват към оперативния WS канал
 * след успешно завършване на всяка заявка.
 *
 * При грешка в UPDATE (напр. DB рестарт) дронът остава в последната записана
 * позиция, а след API рестарт recoverDrones.ts го връща в idle.
 */
export function startDroneAnimation(
  droneId: number,
  baseLat: number, baseLon: number,
  targetLat: number, targetLon: number,
  type: 'recon' | 'tanker',
  app: FastifyInstance,
  missionId?: number,
) {
  const MOVE_STEPS = 30
  const MISSION_DURATION = 8000  // ms на мисия

  const toTarget = interpolatePath(baseLat, baseLon, targetLat, targetLon, MOVE_STEPS)
  const toBase   = interpolatePath(targetLat, targetLon, baseLat, baseLon, MOVE_STEPS)

  let step = 0
  // Фаза 1: en_route към целта
  const phase1 = setInterval(async () => {
    step++
    const pos = toTarget[Math.min(step, toTarget.length - 1)]
    try {
      const [position] = await sql`
        UPDATE drones SET
          current_lat  = ${pos.lat},
          current_lon  = ${pos.lon},
          current_geom = ST_SetSRID(ST_MakePoint(${pos.lon}, ${pos.lat}), 4326),
          updated_at   = NOW()
        WHERE id = ${droneId}
        RETURNING id
      `
      if (position)
        realtimeBus.publish('ops', { type: 'drone.position.updated', id: droneId, lat: pos.lat, lon: pos.lon })
    } catch (err) {
      app.log.error({ err, droneId }, 'Грешка при обновяване позицията на дрона')
    }

    if (step === 1 && missionId) {
      try {
        await sql`
          UPDATE drone_missions
          SET status = 'en_route', updated_at = NOW()
          WHERE id = ${missionId} AND status = 'dispatched'
        `
      } catch (err) {
        app.log.error({ err, droneId, missionId }, 'Грешка при промяна статуса на мисията')
      }
    }

    if (step >= MOVE_STEPS) {
      clearInterval(phase1)
      const missionStatus = type === 'recon' ? 'inspecting' : 'firefighting'
      assertTransition('en_route', missionStatus)
      // Пристигна — сменяме статуса
      try {
        const arrived = await sql.begin(async tx => {
          const [updated] = await tx`
            UPDATE drones SET status = ${missionStatus}, updated_at = NOW()
            WHERE id = ${droneId} AND status = 'en_route'
            RETURNING id
          `
          if (!updated) return false
          if (missionId) {
            await tx`
              UPDATE drone_missions
              SET status = 'on_station', updated_at = NOW()
              WHERE id = ${missionId}
            `
          }
          return true
        })
        if (!arrived) return
        publishDroneStatus(droneId, missionStatus, targetLat, targetLon)
      } catch (err) {
        app.log.error({ err, droneId }, 'Грешка при промяна статуса на дрона')
        return
      }

      // Фаза 2: мисия на целта
      setTimeout(async () => {
        assertTransition(missionStatus, 'returning')
        try {
          const startedReturn = await sql.begin(async tx => {
            const [updated] = await tx`
              UPDATE drones SET status = 'returning', updated_at = NOW()
              WHERE id = ${droneId} AND status = ${missionStatus}
              RETURNING id
            `
            if (!updated) return false
            if (missionId) {
              await tx`
                UPDATE drone_missions
                SET status = 'returning', updated_at = NOW()
                WHERE id = ${missionId}
              `
            }
            return true
          })
          if (!startedReturn) return
          publishDroneStatus(droneId, 'returning', targetLat, targetLon)
        } catch (err) {
          app.log.error({ err, droneId }, 'Грешка при промяна статуса на дрона')
          return
        }
        let retStep = 0
        // Фаза 3: en_route обратно към базата
        const phase3 = setInterval(async () => {
          retStep++
          const retPos = toBase[Math.min(retStep, toBase.length - 1)]
          try {
            const [position] = await sql`
              UPDATE drones SET
                current_lat  = ${retPos.lat},
                current_lon  = ${retPos.lon},
                current_geom = ST_SetSRID(ST_MakePoint(${retPos.lon}, ${retPos.lat}), 4326),
                updated_at   = NOW()
              WHERE id = ${droneId}
              RETURNING id
            `
            if (position)
              realtimeBus.publish('ops', { type: 'drone.position.updated', id: droneId, lat: retPos.lat, lon: retPos.lon })
          } catch (err) {
            app.log.error({ err, droneId }, 'Грешка при обновяване позицията на дрона')
          }

          if (retStep >= MOVE_STEPS) {
            clearInterval(phase3)
            assertTransition('returning', 'idle')
            // Прибрал се — idle
            void sql.begin(async tx => {
              const [updated] = await tx`
                UPDATE drones SET
                  status = 'idle', tower_alert_id = NULL, citizen_alert_id = NULL,
                  mission_polygon = NULL, updated_at = NOW()
                WHERE id = ${droneId} AND status = 'returning'
                RETURNING id
              `
              if (!updated) return false
              if (missionId) {
                await tx`
                  UPDATE drone_missions
                  SET status = 'completed', updated_at = NOW()
                  WHERE id = ${missionId}
                `
              }
              return true
            }).then(completed => {
              if (completed) publishDroneStatus(droneId, 'idle', baseLat, baseLon)
            }).catch(err => { app.log.error({ err, droneId }, 'Грешка при приключване на мисията') })
          }
        }, 1000)
      }, MISSION_DURATION)
    }
  }, 1000)
}

function interpolatePath(
  startLat: number, startLon: number,
  endLat: number,   endLon: number,
  steps: number
): { lat: number; lon: number }[] {
  const pts = []
  for (let i = 0; i <= steps; i++) {
    const t = i / steps
    pts.push({
      lat: +(startLat + (endLat - startLat) * t).toFixed(5),
      lon: +(startLon + (endLon - startLon) * t).toFixed(5),
    })
  }
  return pts
}

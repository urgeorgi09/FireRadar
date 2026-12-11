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
import { timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import sql from '../db/client.js'
import { requireActiveUser, requireVerifiedDronePilot } from '../services/authorization.js'
import {
  assertTransition,
  DroneTransitionError,
  type DroneMissionStatus,
  type DroneStatus,
} from '../services/droneStateMachine.js'
import { bridgeClient as defaultBridgeClient, type BridgeClient } from '../services/bridgeClient.js'
import { realtimeBus } from '../services/realtimeBus.js'
import { loadBulgariaBoundaryGeoJSON } from '../services/bulgariaBoundary.js'

type DispatchActor = { id: number; email: string }
type AirspaceZone = { id: number; name: string; zone_type: string }
type DispatchTarget = { lat: number; lon: number; type: 'tower_alert' | 'citizen_alert'; id: number }
type DroneRouteOptions = { bridgeClient?: BridgeClient }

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

/**
 * Verify the bridge service token passed as Authorization: Bearer.
 *
 * Security model:
 * - PRODUCTION (NODE_ENV=production): a missing API_SERVICE_TOKEN is a
 *   misconfiguration — the endpoint is closed (401) to prevent unauthenticated
 *   access.  The startup validator (validateServiceTokenConfig) will also emit
 *   an error so the operator notices before the service goes live.
 * - DEVELOPMENT (any other NODE_ENV): a missing token allows access so that
 *   local development does not require a token to be set, but only when
 *   explicitly not in production.  This is intentional and opt-in.
 *
 * Token comparison uses a constant-time comparison to prevent timing attacks.
 * The raw token value is NEVER logged.
 */
function requireServiceToken(req: { headers: Record<string, string | string[] | undefined> }, reply: { status: (code: number) => { send: (body: unknown) => unknown } }): boolean {
  const serviceToken = process.env.API_SERVICE_TOKEN
  const isProduction = process.env.NODE_ENV === 'production'

  if (!serviceToken) {
    if (isProduction) {
      // Fail closed — misconfigured production must not expose bridge endpoints
      reply.status(401).send({ error: 'Service token niet geconfigureerd' })
      return false
    }
    // Dev/test: allow without token (explicitly opt-in non-production behaviour)
    return true
  }

  const auth = req.headers['authorization'] as string | undefined
  const token = auth?.startsWith('Bearer ') ? auth.slice(7) : undefined

  if (!token) {
    reply.status(401).send({ error: 'Service token vereist' })
    return false
  }

  // Constant-time comparison to prevent timing attacks
  const tokBuf = Buffer.from(serviceToken, 'utf8')
  const reqBuf = Buffer.from(token, 'utf8')
  const valid = tokBuf.length === reqBuf.length && timingSafeEqual(tokBuf, reqBuf)

  if (!valid) {
    reply.status(401).send({ error: 'Невалиден service token' })
    return false
  }
  return true
}

type VoronoiInput = { drone_id: number; sysid: number | null; lat: number; lon: number }

async function computeVoronoiSectors(
  drones: VoronoiInput[],
  reply: { status: (code: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
) {
  if (drones.length === 0) {
    return reply.send({
      type: 'FeatureCollection',
      features: [],
      calculation_status: 'no_active_drones',
    })
  }

  // Deduplicate by lat+lon (PostGIS degenerates on exact duplicates)
  const seen = new Set<string>()
  const uniqueDrones = drones.filter(d => {
    const key = `${d.lat.toFixed(6)},${d.lon.toFixed(6)}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })

  if (uniqueDrones.length === 0) {
    return reply.send({
      type: 'FeatureCollection',
      features: [],
      calculation_status: 'all_duplicates',
    })
  }

  // Load Bulgaria boundary for clipping
  let boundaryGeoJSON: string
  try {
    boundaryGeoJSON = loadBulgariaBoundaryGeoJSON()
  } catch (err) {
    return (reply as { status: (c: number) => { send: (b: unknown) => unknown } })
      .status(500).send({ error: 'Липсва граничен файл за България' })
  }

  // Build a VALUES list of SRID 4326 points then transform to UTM 32635 for
  // metric Voronoi calculation, then clip with the boundary and transform back.
  const pointValues = uniqueDrones.map((d, i) =>
    sql`(${d.drone_id}, ${d.sysid}, ${d.lat}, ${d.lon})`,
  )

  // Construct input geometry collection in SRID 32635 (UTM Zone 35N — Bulgaria)
  const pointsSql = uniqueDrones.map(d =>
    sql`ST_Transform(ST_SetSRID(ST_MakePoint(${d.lon}, ${d.lat}), 4326), 32635)`,
  )

  // For single drone: return whole Bulgaria boundary as its sector
  if (uniqueDrones.length === 1) {
    const d = uniqueDrones[0]
    const [row] = await sql<{ geojson: object }[]>`
      SELECT ST_AsGeoJSON(ST_SetSRID(ST_GeomFromGeoJSON(${boundaryGeoJSON}), 4326))::json AS geojson
    `
    return reply.send({
      type: 'FeatureCollection',
      features: [{
        type: 'Feature' as const,
        geometry: row?.geojson ?? null,
        properties: { drone_id: d.drone_id, sysid: d.sysid },
      }],
      calculation_status: 'single_drone',
    })
  }

  // ≥2 drones: use ST_VoronoiPolygons in SRID 32635, clip, transform back
  try {
    // Build input as WKT strings passed as parameters — safe, no sql injection
    const pointWkts = uniqueDrones.map(d => `POINT(${d.lon} ${d.lat})`)

    const voronoiRows = await sql<{ idx: number; geojson: object }[]>`
      WITH
        boundary AS (
          SELECT ST_Transform(
            ST_SetSRID(ST_GeomFromGeoJSON(${boundaryGeoJSON}), 4326),
            32635
          ) AS geom
        ),
        pts(idx, geom) AS (
          SELECT
            (ordinality - 1)::int,
            ST_Transform(ST_SetSRID(ST_GeomFromText(wkt), 4326), 32635)
          FROM unnest(${pointWkts}::text[]) WITH ORDINALITY AS t(wkt, ordinality)
        ),
        collection AS (
          SELECT ST_Collect(ARRAY(SELECT geom FROM pts ORDER BY idx)) AS geom
        ),
        voronoi AS (
          SELECT (ST_Dump(ST_VoronoiPolygons(collection.geom))).geom AS geom
          FROM collection
        ),
        clipped AS (
          SELECT
            ST_Transform(ST_Intersection(v.geom, b.geom), 4326) AS clipped_geom,
            v.geom AS utm_geom
          FROM voronoi v, boundary b
          WHERE NOT ST_IsEmpty(ST_Intersection(v.geom, b.geom))
        ),
        matched AS (
          SELECT DISTINCT ON (p.idx)
            c.clipped_geom,
            p.idx
          FROM clipped c
          JOIN pts p ON ST_Within(p.geom, c.utm_geom)
          ORDER BY p.idx
        )
      SELECT
        idx,
        ST_AsGeoJSON(clipped_geom)::json AS geojson
      FROM matched
      ORDER BY idx
    `

    const features = voronoiRows.map(row => {
      const drone = uniqueDrones[row.idx]
      return {
        type: 'Feature' as const,
        geometry: row.geojson,
        properties: { drone_id: drone?.drone_id ?? null, sysid: drone?.sysid ?? null },
      }
    })

    return reply.send({
      type: 'FeatureCollection',
      features,
      calculation_status: 'computed',
    })
  } catch (err) {
    return (reply as { status: (c: number) => { send: (b: unknown) => unknown } })
      .status(500).send({ error: 'Грешка при изчисление на Вороной секторите' })
  }
}

export default async function droneRoutes(app: FastifyInstance, options: DroneRouteOptions = {}) {
  const bridge = options.bridgeClient ?? defaultBridgeClient
  app.addHook('preHandler', async (req, reply) => {
    const isAbortRoute = req.routeOptions.url?.endsWith('/missions/:id/abort')
      || /(?:^|\/)missions\/[^/?]+\/abort(?:\?|$)/.test(req.url)
    const routeUrl = req.routeOptions.url ?? ''
    // Bridge-facing endpoints use service token auth (handled per-route)
    // Note: '/voronoi-sectors' POST has its own dual-auth (bridge token OR staff JWT).
    // GET /voronoi-sectors is staff-only and falls through to the standard role check below.
    // routeOptions.url includes the prefix (e.g. '/drones/:id/telemetry')
    const isBridgeRoute = (
      routeUrl.endsWith('/:id/telemetry')
      || routeUrl.endsWith('/:id/lost')
      || routeUrl.endsWith('/missions/:id/bridge-ack')
      || (routeUrl.endsWith('/voronoi-sectors') && req.method === 'POST')
    )
    if (isBridgeRoute) return
    const isManualControlRoute = !isAbortRoute && (
      routeUrl.endsWith('/dispatch/recon')
      || routeUrl.endsWith('/dispatch/citizen-alert')
      || routeUrl.endsWith('/dispatch/citizen-alert/tanker')
      || routeUrl.endsWith('/dispatch/tanker')
      || routeUrl.endsWith('/:id/status')
    )
    const roles = isAbortRoute
      ? ['dispatcher', 'admin', 'pilot'] as const
      : isManualControlRoute
        ? ['dispatcher', 'admin', 'pilot'] as const
        : ['dispatcher', 'admin'] as const
    await requireActiveUser(roles)(req, reply)
    if (!reply.sent && isManualControlRoute)
      await requireVerifiedDronePilot(req, reply)
  })

  app.post('/missions/:id/abort', async (req, reply) => {
    const { id } = req.params as { id: string }
    const missionId = Number(id)
    if (!Number.isSafeInteger(missionId) || missionId <= 0)
      return reply.status(400).send({ error: 'Невалиден идентификатор на мисия' })
    const body = z.object({ reason: z.string().trim().min(10).max(500) }).safeParse(req.body)
    if (!body.success) return reply.status(400).send({ error: 'Причината трябва да е между 10 и 500 знака' })

    const actor = req.user as { id: number; email: string }
    const result = await sql.begin(async tx => {
      const [mission] = await tx<{
        id: number
        drone_id: number
        status: DroneMissionStatus
        bridge_sync_required: boolean
      }[]>`
        SELECT id, drone_id, status, bridge_sync_required
        FROM drone_missions
        WHERE id = ${missionId}
        FOR UPDATE
      `
      if (!mission) return { ok: false as const, error: 'Мисията не е намерена', code: 404 as const }

      if (['completed', 'aborted_override', 'failed'].includes(mission.status))
        return {
          ok: true as const,
          changed: false as const,
          mission,
          drone: null,
          isSimulated: false,
          bridgeSyncRequired: mission.bridge_sync_required,
        }

      try {
        assertTransition('drone_mission', mission.status, 'aborted_override')
      } catch (error) {
        if (!(error instanceof DroneTransitionError)) throw error
        return { ok: false as const, error: error.message, code: 409 as const }
      }

      const [drone] = await tx<{
        id: number
        status: DroneStatus
        is_simulated: boolean
        sysid: number | null
        gva_registration_no: string | null
        current_lat: number | null
        current_lon: number | null
        base_lat: number
        base_lon: number
      }[]>`
        SELECT id, status, is_simulated, sysid, gva_registration_no,
          current_lat, current_lon, base_lat, base_lon
        FROM drones
        WHERE id = ${mission.drone_id}
        FOR UPDATE
      `
      if (!drone) return { ok: false as const, error: 'Дронът не е намерен', code: 404 as const }

      if (drone.status !== 'returning') {
        try {
          assertTransition(drone.status, 'returning')
        } catch (error) {
          if (!(error instanceof DroneTransitionError)) throw error
          return { ok: false as const, error: error.message, code: 409 as const }
        }
      }

      const bridgeSyncRequired = !(drone.is_simulated && !bridge.isConfiguredFor(drone))
      const [updatedMission] = await tx<{
        id: number
        drone_id: number
        status: DroneMissionStatus
        bridge_sync_required: boolean
      }[]>`
        UPDATE drone_missions
        SET status = 'aborted_override',
          override_by = ${actor.id},
          override_reason = ${body.data.reason},
          bridge_sync_required = ${bridgeSyncRequired},
          updated_at = NOW()
        WHERE id = ${missionId}
        RETURNING id, drone_id, status, bridge_sync_required
      `
      if (!updatedMission) throw new Error('Failed to abort drone mission')

      const [updatedDrone] = await tx<{
        id: number
        status: DroneStatus
        current_lat: number | null
        current_lon: number | null
        base_lat: number
        base_lon: number
      }[]>`
        UPDATE drones
        SET status = 'returning',
          tower_alert_id = NULL,
          citizen_alert_id = NULL,
          mission_polygon = NULL,
          updated_at = NOW()
        WHERE id = ${drone.id}
        RETURNING id, status, current_lat, current_lon, base_lat, base_lon
      `
      if (!updatedDrone) throw new Error('Failed to return drone after abort')

      await tx`
        INSERT INTO audit_log (actor_id, actor_email, action, target_id, details)
        VALUES (
          ${actor.id}, ${actor.email}, 'drone_mission_aborted', ${String(missionId)},
          ${sql.json({
            drone_id: drone.id,
            from_status: mission.status,
            to_status: 'aborted_override',
            override_reason: body.data.reason,
            bridge_sync_required: bridgeSyncRequired,
          })}
        )
      `
      return {
        ok: true as const,
        changed: true as const,
        mission: updatedMission,
        drone: updatedDrone,
        isSimulated: drone.is_simulated,
        bridgeSyncRequired,
      }
    })

    if (!result.ok) return reply.status(result.code).send({ error: result.error })
    if (!result.changed)
      return reply.status(200).send({
        mission: { id: result.mission.id, status: result.mission.status },
        bridge_sync_required: result.bridgeSyncRequired,
        idempotent: true,
      })

    stopDroneAnimation(missionId)
    let bridgeSyncRequired = result.bridgeSyncRequired
    if (!bridgeSyncRequired && result.isSimulated && result.drone) {
      startAbortReturnAnimation(
        result.drone.id,
        missionId,
        result.drone.current_lat ?? result.drone.base_lat,
        result.drone.current_lon ?? result.drone.base_lon,
        result.drone.base_lat,
        result.drone.base_lon,
        app,
      )
    } else if (result.drone) {
      let acknowledged = false
      try {
        acknowledged = await bridge.abortMission({
          missionId,
          droneId: result.drone.id,
          status: 'aborted_override',
          isSimulated: result.isSimulated,
          reason: body.data.reason,
        })
      } catch (error) {
        app.log.error({ error, missionId, droneId: result.drone.id }, 'Грешка при изпращане на abort към моста')
      }
      if (acknowledged) {
        try {
          await sql.begin(async tx => {
            const [synced] = await tx`
              UPDATE drone_missions
              SET bridge_sync_required = false, updated_at = NOW()
              WHERE id = ${missionId} AND status = 'aborted_override'
              RETURNING id
            `
            if (!synced) throw new Error('Aborted mission disappeared before bridge ACK was recorded')
          })
          bridgeSyncRequired = false
        } catch (error) {
          app.log.error({ error, missionId }, 'Abort е приет от моста, но не можа да се запише ACK')
        }
      }
    }

    publishDroneStatus(
      result.drone.id,
      result.drone.status,
      result.drone.current_lat,
      result.drone.current_lon,
    )
    realtimeBus.publish('ops', {
      type: 'drone.mission.updated',
      id: missionId,
      droneId: result.drone.id,
      status: 'aborted_override',
      bridgeSyncRequired,
    })
    return reply.status(bridgeSyncRequired ? 202 : 200).send({
      mission: { id: missionId, status: 'aborted_override' },
      drone: result.drone,
      bridge_sync_required: bridgeSyncRequired,
      idempotent: false,
    })
  })

  // ── GET /drones ──────────────────────────────────────────────────────────
  app.get('/', async () => {
    return sql`
      SELECT
        d.*,
        ST_AsGeoJSON(d.base_geom)::json       AS base_geom,
        ST_AsGeoJSON(d.current_geom)::json    AS current_geom,
        ST_AsGeoJSON(d.mission_polygon)::json AS mission_polygon,
        mission.active_mission_id
      FROM drones d
      LEFT JOIN LATERAL (
        SELECT id AS active_mission_id
        FROM drone_missions
        WHERE drone_id = d.id
          AND status IN ('queued', 'dispatched', 'en_route', 'on_station', 'returning')
        ORDER BY updated_at DESC, id DESC
        LIMIT 1
      ) mission ON true
      ORDER BY d.type, d.id
    `
  })

  app.get('/airspace-zones', async () => {
    const zones = await sql`
      SELECT id, zone_type, name, ST_AsGeoJSON(geom)::json AS geometry,
        valid_from, valid_until
      FROM airspace_zones
      WHERE is_active AND (valid_until IS NULL OR valid_until > NOW())
      ORDER BY id
    `
    return {
      type: 'FeatureCollection',
      features: zones.map(zone => ({
        type: 'Feature',
        geometry: zone.geometry,
        properties: {
          id: zone.id,
          zone_type: zone.zone_type,
          name: zone.name,
          valid_from: zone.valid_from,
          valid_until: zone.valid_until,
        },
      })),
    }
  })

  // ── GET /drones/voronoi-sectors ─────────────────────────────────────────
  // Returns current active drones (en_route / on_station) partitioned into
  // Voronoi sectors clipped to the Bulgarian boundary in SRID 4326.
  //
  // Also accepts an optional POST body { drones: [{drone_id, sysid, lat, lon}] }
  // so the hardware bridge can request sector assignment for a specific set of
  // drones.  The GET variant uses all currently active drones.
  app.get('/voronoi-sectors', async (_req, reply) => {
    const rows = await sql<{ id: number; sysid: number | null; current_lat: number | null; current_lon: number | null }[]>`
      SELECT id, sysid, current_lat, current_lon
      FROM drones
      WHERE status IN ('en_route', 'on_station', 'inspecting', 'firefighting')
        AND current_lat IS NOT NULL
        AND current_lon IS NOT NULL
    `
    return computeVoronoiSectors(rows.map(r => ({
      drone_id: r.id,
      sysid: r.sysid ?? null,
      lat: r.current_lat!,
      lon: r.current_lon!,
    })), reply)
  })

  // POST /voronoi-sectors — only accessible by the bridge (service token) or dispatcher/admin.
  // The bridge sends its own drone snapshot; dispatchers query live sectors from the API.
  // Input is validated with strict limits to prevent expensive PostGIS computations.
  //
  // Authentication strategy:
  //   1. If the Authorization header contains the configured API_SERVICE_TOKEN → bridge path.
  //      This is determined by a constant-time token comparison, not by header format alone.
  //      A Bearer JWT from a staff user will NOT match the service token and will fall through.
  //   2. Otherwise → staff JWT path (dispatcher/admin via cookie or Bearer JWT).
  //   3. Unauthenticated requests → 401.
  //
  // This prevents staff users with Bearer JWT from being incorrectly routed into the
  // service-token path when their JWT happens to use the same "Bearer …" header format.
  app.post('/voronoi-sectors', async (req, reply) => {
    const serviceToken = process.env.API_SERVICE_TOKEN
    const isProduction = process.env.NODE_ENV === 'production'
    const auth = req.headers['authorization'] as string | undefined
    const bearerToken = typeof auth === 'string' && auth.startsWith('Bearer ')
      ? auth.slice(7)
      : undefined

    // Determine whether the caller is authenticating as the bridge service.
    // We only enter the service-token path when the token actually matches — this
    // prevents any Bearer JWT (staff or otherwise) from accidentally matching.
    let isBridgeAuth = false
    if (bearerToken && serviceToken) {
      const tokBuf = Buffer.from(serviceToken, 'utf8')
      const reqBuf = Buffer.from(bearerToken, 'utf8')
      isBridgeAuth = tokBuf.length === reqBuf.length && timingSafeEqual(tokBuf, reqBuf)
    } else if (bearerToken && !serviceToken && !isProduction) {
      // Dev/test with no token configured: treat any Bearer as bridge auth
      // (intentional dev bypass, same as requireServiceToken behaviour).
      isBridgeAuth = true
    }

    if (isBridgeAuth) {
      // Bridge service-token path: already authenticated above.
      // Nothing further to check — fall through to body validation below.
    } else {
      // Staff JWT path (dispatcher/admin) — handles cookie, Bearer JWT, CSRF.
      // requireActiveUser will send 401/403 if authentication/authorisation fails.
      const staffAuth = requireActiveUser(['dispatcher', 'admin'] as const)
      await staffAuth(req, reply)
      if (reply.sent) return
    }

    const bodySchema = z.object({
      drones: z.array(z.object({
        drone_id: z.number().int().positive(),
        sysid: z.number().int().positive().nullable().optional(),
        lat: z.number().min(-90).max(90),
        lon: z.number().min(-180).max(180),
      })).max(50, 'Максимум 50 дрона за едно изчисление'),
    })

    const parsed = bodySchema.safeParse(req.body)
    if (!parsed.success)
      return reply.status(400).send({ error: 'Невалидни данни', details: parsed.error.issues })

    return computeVoronoiSectors(
      parsed.data.drones.map(d => ({ drone_id: d.drone_id, sysid: d.sysid ?? null, lat: d.lat, lon: d.lon })),
      reply,
    )
  })

  // ── PATCH /drones/:id/telemetry — called by the hardware bridge ──────────
  // Updates battery_pct and last_heartbeat_at received from MAVLink telemetry.
  app.patch('/:id/telemetry', async (req, reply) => {
    if (!requireServiceToken(req, reply)) return
    const droneId = Number((req.params as { id: string }).id)
    if (!Number.isSafeInteger(droneId) || droneId <= 0)
      return reply.status(400).send({ error: 'Невалиден идентификатор на дрон' })

    const body = z.object({
      battery_pct: z.number().min(0).max(100).optional(),
      last_heartbeat_at: z.number().positive().optional(),
    }).safeParse(req.body)
    if (!body.success) return reply.status(400).send({ error: 'Невалидни данни за телеметрия' })

    const { battery_pct, last_heartbeat_at } = body.data
    const heartbeat_ts = last_heartbeat_at
      ? new Date(last_heartbeat_at * 1000).toISOString()
      : null

    const [drone] = await sql<{ id: number; status: string; current_lat: number | null; current_lon: number | null }[]>`
      UPDATE drones
      SET
        battery_pct        = COALESCE(${battery_pct ?? null}, battery_pct),
        last_heartbeat_at  = COALESCE(${heartbeat_ts}, last_heartbeat_at),
        updated_at         = NOW()
      WHERE id = ${droneId}
      RETURNING id, status, current_lat, current_lon
    `
    if (!drone) return reply.status(404).send({ error: 'Дронът не е намерен' })

    realtimeBus.publish('ops', {
      type: 'drone.status.updated',
      id: droneId,
      status: drone.status,
      lat: drone.current_lat,
      lon: drone.current_lon,
    })
    return reply.status(200).send({ ok: true })
  })

  // ── POST /drones/:id/lost — heartbeat timeout, called by hardware bridge ─
  app.post('/:id/lost', async (req, reply) => {
    if (!requireServiceToken(req, reply)) return
    const droneId = Number((req.params as { id: string }).id)
    if (!Number.isSafeInteger(droneId) || droneId <= 0)
      return reply.status(400).send({ error: 'Невалиден идентификатор на дрон' })

    const body = z.object({
      sysid: z.number().int().positive().optional(),
      reason: z.string().default('heartbeat_timeout'),
    }).safeParse(req.body)
    if (!body.success) return reply.status(400).send({ error: 'Невалидни данни' })

    const [drone] = await sql<{ id: number; status: DroneStatus; current_lat: number | null; current_lon: number | null }[]>`
      SELECT id, status, current_lat, current_lon FROM drones WHERE id = ${droneId}
    `
    if (!drone) return reply.status(404).send({ error: 'Дронът не е намерен' })

    app.log.warn({ droneId, sysid: body.data.sysid, reason: body.data.reason }, 'Дрон загубен — без heartbeat')

    realtimeBus.publish('ops', {
      type: 'drone.status.updated',
      id: droneId,
      status: drone.status,
      lat: drone.current_lat,
      lon: drone.current_lon,
    })

    return reply.status(200).send({ ok: true, drone_id: droneId, status: drone.status })
  })

  // ── POST /drones/missions/:id/bridge-ack — ACK from hardware bridge ──────
  app.post('/missions/:id/bridge-ack', async (req, reply) => {
    if (!requireServiceToken(req, reply)) return
    const missionId = Number((req.params as { id: string }).id)
    if (!Number.isSafeInteger(missionId) || missionId <= 0)
      return reply.status(400).send({ error: 'Невалиден идентификатор на мисия' })

    const body = z.object({
      success: z.boolean(),
      detail: z.string().default(''),
    }).safeParse(req.body)
    if (!body.success) return reply.status(400).send({ error: 'Невалидни данни за ACK' })

    const { success, detail } = body.data

    if (success) {
      await sql`
        UPDATE drone_missions
        SET bridge_sync_required = false, updated_at = NOW()
        WHERE id = ${missionId}
      `
    } else {
      app.log.warn({ missionId, detail }, 'Мостът съобщи неуспех за мисия — bridge_sync_required остава true')
      // Leave bridge_sync_required = true so recoverDrones will retry
    }

    return reply.status(200).send({ ok: true, mission_id: missionId, success })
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

type DroneTimer = ReturnType<typeof setInterval>

const missionTimers = new Map<number, Set<DroneTimer>>()
const abortedReturnTimers = new Map<number, Set<DroneTimer>>()

function trackTimer(registry: Map<number, Set<DroneTimer>>, id: number, timer: DroneTimer) {
  const timers = registry.get(id) ?? new Set<DroneTimer>()
  timers.add(timer)
  registry.set(id, timers)
}

function clearTimers(registry: Map<number, Set<DroneTimer>>, id: number) {
  const timers = registry.get(id)
  if (!timers) return
  for (const timer of timers) {
    clearInterval(timer)
    clearTimeout(timer)
  }
  registry.delete(id)
}

export function stopDroneAnimation(missionId: number) {
  clearTimers(missionTimers, missionId)
}

function stopAbortedReturn(droneId: number) {
  clearTimers(abortedReturnTimers, droneId)
}

function publishMissionStatus(missionId: number, droneId: number, status: string, bridgeSyncRequired = false) {
  realtimeBus.publish('ops', {
    type: 'drone.mission.updated',
    id: missionId,
    droneId,
    status,
    bridgeSyncRequired,
  })
}

export function startDroneAnimation(
  droneId: number,
  baseLat: number, baseLon: number,
  targetLat: number, targetLon: number,
  type: 'recon' | 'tanker',
  app: FastifyInstance,
  missionId: number,
) {
  const MOVE_STEPS = 30
  const MISSION_DURATION = 8000
  const toTarget = interpolatePath(baseLat, baseLon, targetLat, targetLon, MOVE_STEPS)
  let step = 0
  let phaseOneRunning = false

  const phase1 = setInterval(async () => {
    if (phaseOneRunning) return
    phaseOneRunning = true
    try {
      const position = toTarget[Math.min(step + 1, toTarget.length - 1)]
      const moved = await sql.begin(async tx => {
        const [mission] = await tx<{ status: DroneMissionStatus }[]>`
          SELECT status FROM drone_missions WHERE id = ${missionId} FOR UPDATE
        `
        if (!mission) return false
        if (mission.status === 'dispatched') {
          assertTransition('drone_mission', mission.status, 'en_route')
          await tx`
            UPDATE drone_missions SET status = 'en_route', updated_at = NOW()
            WHERE id = ${missionId} AND status = 'dispatched'
          `
        } else if (mission.status !== 'en_route') {
          return false
        }
        const [updated] = await tx`
          UPDATE drones SET
            current_lat = ${position.lat},
            current_lon = ${position.lon},
            current_geom = ST_SetSRID(ST_MakePoint(${position.lon}, ${position.lat}), 4326),
            updated_at = NOW()
          WHERE id = ${droneId}
            AND status = 'en_route'
            AND EXISTS (
              SELECT 1 FROM drone_missions
              WHERE id = ${missionId} AND status = 'en_route'
            )
          RETURNING id
        `
        return Boolean(updated)
      })
      if (!moved) {
        stopDroneAnimation(missionId)
        return
      }

      step++
      realtimeBus.publish('ops', { type: 'drone.position.updated', id: droneId, lat: position.lat, lon: position.lon })
      if (step >= MOVE_STEPS) {
        clearInterval(phase1)
        const missionStatus = type === 'recon' ? 'inspecting' : 'firefighting'
        const arrived = await sql.begin(async tx => {
          const [mission] = await tx<{ status: DroneMissionStatus }[]>`
            SELECT status FROM drone_missions WHERE id = ${missionId} FOR UPDATE
          `
          if (!mission || mission.status !== 'en_route') return false
          assertTransition('drone_mission', mission.status, 'on_station')
          assertTransition('en_route', missionStatus)
          const [drone] = await tx`
            UPDATE drones SET status = ${missionStatus}, updated_at = NOW()
            WHERE id = ${droneId} AND status = 'en_route'
            RETURNING id
          `
          if (!drone) return false
          await tx`
            UPDATE drone_missions SET status = 'on_station', updated_at = NOW()
            WHERE id = ${missionId} AND status = 'en_route'
          `
          return true
        })
        if (!arrived) {
          stopDroneAnimation(missionId)
          return
        }
        publishDroneStatus(droneId, missionStatus, targetLat, targetLon)
        publishMissionStatus(missionId, droneId, 'on_station')

        const phase2 = setTimeout(async () => {
          try {
            const startedReturn = await sql.begin(async tx => {
              const [mission] = await tx<{ status: DroneMissionStatus }[]>`
                SELECT status FROM drone_missions WHERE id = ${missionId} FOR UPDATE
              `
              if (!mission || mission.status !== 'on_station') return false
              assertTransition('drone_mission', mission.status, 'returning')
              assertTransition(missionStatus, 'returning')
              const [drone] = await tx`
                UPDATE drones SET status = 'returning', updated_at = NOW()
                WHERE id = ${droneId} AND status = ${missionStatus}
                RETURNING id
              `
              if (!drone) return false
              await tx`
                UPDATE drone_missions SET status = 'returning', updated_at = NOW()
                WHERE id = ${missionId} AND status = 'on_station'
              `
              return true
            })
            if (!startedReturn) {
              stopDroneAnimation(missionId)
              return
            }
            publishDroneStatus(droneId, 'returning', targetLat, targetLon)
            publishMissionStatus(missionId, droneId, 'returning')

            const toBase = interpolatePath(targetLat, targetLon, baseLat, baseLon, MOVE_STEPS)
            let returnStep = 0
            let returnRunning = false
            const phase3 = setInterval(async () => {
              if (returnRunning) return
              returnRunning = true
              try {
                const position = toBase[Math.min(returnStep + 1, toBase.length - 1)]
                const [updated] = await sql`
                  UPDATE drones SET
                    current_lat = ${position.lat},
                    current_lon = ${position.lon},
                    current_geom = ST_SetSRID(ST_MakePoint(${position.lon}, ${position.lat}), 4326),
                    updated_at = NOW()
                  WHERE id = ${droneId}
                    AND status = 'returning'
                    AND EXISTS (
                      SELECT 1 FROM drone_missions
                      WHERE id = ${missionId} AND status = 'returning'
                    )
                  RETURNING id
                `
                if (!updated) {
                  stopDroneAnimation(missionId)
                  return
                }
                returnStep++
                realtimeBus.publish('ops', {
                  type: 'drone.position.updated',
                  id: droneId,
                  lat: position.lat,
                  lon: position.lon,
                })
                if (returnStep >= MOVE_STEPS) {
                  const completed = await sql.begin(async tx => {
                    const [mission] = await tx<{ status: DroneMissionStatus }[]>`
                      SELECT status FROM drone_missions WHERE id = ${missionId} FOR UPDATE
                    `
                    if (!mission || mission.status !== 'returning') return false
                    assertTransition('drone_mission', mission.status, 'completed')
                    assertTransition('returning', 'idle')
                    const [drone] = await tx`
                      UPDATE drones SET
                        status = 'idle',
                        current_lat = base_lat,
                        current_lon = base_lon,
                        current_geom = base_geom,
                        tower_alert_id = NULL,
                        citizen_alert_id = NULL,
                        mission_polygon = NULL,
                        updated_at = NOW()
                      WHERE id = ${droneId} AND status = 'returning'
                      RETURNING id
                    `
                    if (!drone) return false
                    await tx`
                      UPDATE drone_missions SET status = 'completed', updated_at = NOW()
                      WHERE id = ${missionId} AND status = 'returning'
                    `
                    return true
                  })
                  if (completed) {
                    publishDroneStatus(droneId, 'idle', baseLat, baseLon)
                    publishMissionStatus(missionId, droneId, 'completed')
                  }
                  stopDroneAnimation(missionId)
                }
              } catch (error) {
                app.log.error({ error, droneId, missionId }, 'Грешка при движение на дрона към базата')
              } finally {
                returnRunning = false
              }
            }, 1000)
            trackTimer(missionTimers, missionId, phase3)
          } catch (error) {
            app.log.error({ error, droneId, missionId }, 'Грешка при промяна статуса на мисията')
          }
        }, MISSION_DURATION)
        trackTimer(missionTimers, missionId, phase2)
      }
    } catch (error) {
      app.log.error({ error, droneId, missionId }, 'Грешка при обновяване на мисията на дрона')
    } finally {
      phaseOneRunning = false
    }
  }, 1000)
  trackTimer(missionTimers, missionId, phase1)
}

function startAbortReturnAnimation(
  droneId: number,
  missionId: number,
  startLat: number,
  startLon: number,
  baseLat: number,
  baseLon: number,
  app: FastifyInstance,
) {
  stopAbortedReturn(droneId)
  const steps = 30
  const path = interpolatePath(startLat, startLon, baseLat, baseLon, steps)
  let step = 0
  let running = false
  const timer = setInterval(async () => {
    if (running) return
    running = true
    try {
      const position = path[Math.min(step + 1, path.length - 1)]
      const [updated] = await sql`
        UPDATE drones SET
          current_lat = ${position.lat},
          current_lon = ${position.lon},
          current_geom = ST_SetSRID(ST_MakePoint(${position.lon}, ${position.lat}), 4326),
          updated_at = NOW()
        WHERE id = ${droneId}
          AND status = 'returning'
          AND EXISTS (
            SELECT 1 FROM drone_missions
            WHERE id = ${missionId} AND status = 'aborted_override'
          )
        RETURNING id
      `
      if (!updated) {
        stopAbortedReturn(droneId)
        return
      }
      step++
      realtimeBus.publish('ops', { type: 'drone.position.updated', id: droneId, lat: position.lat, lon: position.lon })
      if (step >= steps) {
        const returned = await sql.begin(async tx => {
          const [mission] = await tx<{ status: DroneMissionStatus }[]>`
            SELECT status FROM drone_missions WHERE id = ${missionId} FOR UPDATE
          `
          if (!mission || mission.status !== 'aborted_override') return false
          const [drone] = await tx<{ status: DroneStatus }[]>`
            SELECT status FROM drones WHERE id = ${droneId} FOR UPDATE
          `
          if (!drone || drone.status !== 'returning') return false
          assertTransition(drone.status, 'idle')
          const [updatedDrone] = await tx`
            UPDATE drones SET
              status = 'idle',
              current_lat = base_lat,
              current_lon = base_lon,
              current_geom = base_geom,
              tower_alert_id = NULL,
              citizen_alert_id = NULL,
              mission_polygon = NULL,
              updated_at = NOW()
            WHERE id = ${droneId} AND status = 'returning'
            RETURNING id
          `
          return Boolean(updatedDrone)
        })
        if (returned) publishDroneStatus(droneId, 'idle', baseLat, baseLon)
        stopAbortedReturn(droneId)
      }
    } catch (error) {
      app.log.error({ error, droneId, missionId }, 'Грешка при връщане на дрон след abort')
    } finally {
      running = false
    }
  }, 1000)
  trackTimer(abortedReturnTimers, droneId, timer)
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

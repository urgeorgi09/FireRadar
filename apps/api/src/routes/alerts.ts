import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import sql from '../db/client.js'
import { loadBulgariaBoundaryGeoJSON } from '../services/bulgariaBoundary.js'
import { verifyTurnstile } from '../services/turnstile.js'
import { requireActiveUser } from '../services/authorization.js'
import { assertTransition } from '../services/droneStateMachine.js'
import { startDroneAnimation } from './drones.js'
import { SYSTEM_ACTOR } from '../config.js'
import { AlertSchema } from '@fireradar/shared'
import { realtimeBus, toRealtimeTimestamp } from '../services/realtimeBus.js'
import { notifyAlertConfirmed } from '../services/pushNotifications.js'

const XML_ESCAPE_MAP: Record<string, string> = {
  '<': '&lt;',
  '>': '&gt;',
  '&': '&amp;',
  "'": '&apos;',
  '"': '&quot;',
}

function escapeXml(value: string): string {
  return value.replace(/[<>&'"]/g, (c) => XML_ESCAPE_MAP[c] ?? c)
}

export default async function alertRoutes(app: FastifyInstance) {
  const boundaryGeoJSON = loadBulgariaBoundaryGeoJSON()

  // Публично подаване без акаунт; Turnstile и IP rate limit ограничават спама.
  app.post('/', {
    config: { rateLimit: { max: 5, timeWindow: '1 hour' } },
  }, async (req, reply) => {
    const body = AlertSchema.safeParse(req.body)
    if (!body.success) {
      const msg = body.error.issues[0]?.message ?? 'Невалидни данни'
      return reply.status(400).send({ error: msg })
    }
    const [{ inside }] = await sql`
      SELECT ST_Intersects(
        ST_SetSRID(ST_MakePoint(${body.data.lon}, ${body.data.lat}), 4326),
        ST_SetSRID(ST_GeomFromGeoJSON(${boundaryGeoJSON}), 4326)
      ) AS inside
    `
    if (!inside) return reply.status(400).send({ error: 'Координатите трябва да са в България' })

    const turnstileSecret = process.env.TURNSTILE_SECRET_KEY
    if (!turnstileSecret) {
      req.log.error('TURNSTILE_SECRET_KEY не е конфигуриран')
      return reply.status(503).send({ error: 'Защитата от спам временно не е конфигурирана.' })
    }
    let captchaValid: boolean
    try {
      captchaValid = await verifyTurnstile(body.data.captchaToken, turnstileSecret)
    } catch (err) {
      req.log.error({ err }, 'Грешка при проверка на Turnstile')
      return reply.status(503).send({ error: 'Проверката CAPTCHA временно е недостъпна. Опитай отново.' })
    }
    if (!captchaValid)
      return reply.status(400).send({ error: 'CAPTCHA проверката е невалидна. Опитай отново.' })

    const result = await sql.begin(async tx => {
      // ── Идемпотентност: ако клиентът изпраща повторна заявка със същия ключ,
      //    върни оригиналния ред вместо да правим нов INSERT.
      if (body.data.client_idempotency_key) {
        const [existing] = await tx<{
          id: number; lat: number; lon: number; drone_recon_id: number | null
          status: string; created_at: Date | string
        }[]>`
          SELECT id, lat, lon, drone_recon_id, status, created_at
          FROM alerts
          WHERE client_idempotency_key = ${body.data.client_idempotency_key}
        `
        if (existing) return { alert: existing, drone: null, missionId: undefined, idempotent: true }
      }

      const [alert] = await tx<{
        id: number; lat: number; lon: number; drone_recon_id: number | null
        status: string; created_at: Date | string
      }[]>`
        INSERT INTO alerts (user_id, lat, lon, description, client_idempotency_key, camera_heading_deg, photo_url)
        VALUES (
          NULL,
          ${body.data.lat},
          ${body.data.lon},
          ${body.data.description ?? null},
          ${body.data.client_idempotency_key ?? null},
          ${body.data.camera_heading_deg ?? null},
          ${body.data.photo_url ?? null}
        )
        RETURNING id, lat, lon, drone_recon_id, status, created_at
      `
      if (!alert) throw new Error('Failed to create citizen alert')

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
      if (!drone) return { alert, drone: null }

      const delta = 0.009
      const missionPoly = `POLYGON((
        ${alert.lon - delta} ${alert.lat - delta},
        ${alert.lon + delta} ${alert.lat - delta},
        ${alert.lon + delta} ${alert.lat + delta},
        ${alert.lon - delta} ${alert.lat + delta},
        ${alert.lon - delta} ${alert.lat - delta}
      ))`
      assertTransition('idle', 'en_route')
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
      const [updatedAlert] = await tx<{
        id: number; lat: number; lon: number; drone_recon_id: number
        status: string; created_at: Date | string
      }[]>`
        UPDATE alerts SET drone_recon_id = ${drone.id} WHERE id = ${alert.id} RETURNING *
      `
      const [mission] = await tx<{ id: number }[]>`
        INSERT INTO drone_missions (drone_id, alert_id, status)
        VALUES (${drone.id}, ${alert.id}, 'dispatched')
        RETURNING id
      `
      await tx`
        INSERT INTO audit_log (actor_id, actor_email, action, target_id, details)
        VALUES (NULL, ${SYSTEM_ACTOR}, 'auto_dispatch_recon', ${String(drone.id)},
          ${sql.json({ drone_type: 'recon', citizen_alert_id: alert.id })})
      `
      if (!updatedAlert) throw new Error('Failed to link reconnaissance drone to citizen alert')
      if (!mission) throw new Error('Failed to create drone mission for automatic dispatch')
      return { alert: updatedAlert, drone, missionId: mission.id }
    })

    // Идемпотентен повтор — върни оригиналния ред без странични ефекти
    if ((result as any).idempotent) return result.alert

    realtimeBus.publish('ops', {
      type: 'alert.created',
      id: result.alert.id,
      status: result.alert.status,
      lat: result.alert.lat,
      lon: result.alert.lon,
      createdAt: toRealtimeTimestamp(result.alert.created_at),
    })
    if (result.drone) {
      realtimeBus.publish('ops', {
        type: 'drone.status.updated',
        id: result.drone.id,
        status: 'en_route',
        lat: result.drone.base_lat,
        lon: result.drone.base_lon,
      })
      startDroneAnimation(
        result.drone.id,
        result.drone.base_lat,
        result.drone.base_lon,
        result.alert.lat,
        result.alert.lon,
        'recon',
        app,
        result.missionId,
      )
    }
    return result.alert
  })

  // Диспечер/Admin вижда всички сигнали
  app.get('/', { preHandler: requireActiveUser(['dispatcher', 'admin']) }, async (req) => {
    return sql`
      SELECT a.*,
             u.email AS reporter_email,
             recon.name AS drone_recon_name,
             recon.status AS drone_recon_status,
             tanker.name AS drone_tanker_name,
             tanker.status AS drone_tanker_status
      FROM alerts a
      LEFT JOIN users u ON u.id = a.user_id
      LEFT JOIN drones recon ON recon.id = a.drone_recon_id
      LEFT JOIN drones tanker ON tanker.id = a.drone_tanker_id
      ORDER BY a.created_at DESC
      LIMIT 200
    `
  })

  // ── Експорт на сигнал — CAP (Common Alerting Protocol) XML ──────────────
  //
  // CAP 1.2 е международният стандарт за оперативно оповестяване (ISO 22324).
  // Използва се от метеорологичните служби, НСРЗП и EU Emergency оповестяване.
  // Експортът позволява FireRadar да изпраща сигнали към CAP-съвместими системи.
  app.get('/:id/cap', { preHandler: requireActiveUser(['dispatcher', 'admin']) }, async (req, reply) => {
    const params = z.object({ id: z.coerce.number().int().positive() }).safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Невалиден идентификатор' })

    const [a] = await sql`SELECT * FROM alerts WHERE id = ${params.data.id}`
    if (!a) return reply.status(404).send({ error: 'Сигналът не е намерен' })

    const sent = new Date(a.created_at).toISOString()
    const expires = new Date(Date.parse(a.created_at) + 24 * 3600 * 1000).toISOString()
    const statusMap: Record<string, string> = {
      pending: 'Exercise', confirmed: 'Actual', dismissed: 'Cancel', extinguished: 'Cancel',
    }
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<alert xmlns="urn:oasis:names:tc:emergency:cap:1.2">
  <identifier>fireradar-alert-${a.id}</identifier>
  <sender>fireradar-bg.org</sender>
  <sent>${sent}</sent>
  <status>${statusMap[a.status] ?? 'Exercise'}</status>
  <msgType>Alert</msgType>
  <scope>Public</scope>
  <info>
    <language>bg-BG</language>
    <category>Fire</category>
    <event>Горски пожар</event>
    <urgency>Immediate</urgency>
    <severity>Severe</severity>
    <certainty>${a.status === 'confirmed' ? 'Observed' : 'Possible'}</certainty>
    <expires>${expires}</expires>
    <description>${escapeXml(a.description ?? 'Граждански сигнал за пожар')}</description>
    <area>
      <areaDesc>България</areaDesc>
      <circle>${Number(a.lat).toFixed(5)},${Number(a.lon).toFixed(5)} 1.0</circle>
    </area>
  </info>
</alert>`
    reply.header('Content-Type', 'application/xml; charset=utf-8')
    reply.header('Content-Disposition', `attachment; filename="alert-${a.id}.cap.xml"`)
    return reply.send(xml)
  })

  // ── Експорт на сигнал — GeoJSON ──────────────────────────────────────────
  app.get('/:id/geojson', { preHandler: requireActiveUser(['dispatcher', 'admin']) }, async (req, reply) => {
    const params = z.object({ id: z.coerce.number().int().positive() }).safeParse(req.params)
    if (!params.success) return reply.status(400).send({ error: 'Невалиден идентификатор' })

    const [a] = await sql`SELECT * FROM alerts WHERE id = ${params.data.id}`
    if (!a) return reply.status(404).send({ error: 'Сигналът не е намерен' })

    reply.header('Content-Disposition', `attachment; filename="alert-${a.id}.geojson"`)
    return {
      type: 'FeatureCollection',
      features: [{
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [Number(a.lon), Number(a.lat)] },
        properties: {
          id:          a.id,
          status:      a.status,
          description: a.description ?? null,
          created_at:  a.created_at,
          source:      'FireRadar',
          standard:    'GeoJSON RFC 7946',
        },
      }],
    }
  })

  // Диспечер потвърждава/отхвърля сигнал
  app.patch('/:id', { preHandler: requireActiveUser(['dispatcher', 'admin']) }, async (req, reply) => {
    const user = req.user as { role: string; id: number; email: string }
    if (!['dispatcher', 'admin'].includes(user.role))
      return reply.status(403).send({ error: 'Забранен достъп' })

    const params = z.object({ id: z.coerce.number().int().positive() }).safeParse(req.params)
    const body = z.object({ status: z.enum(['confirmed', 'dismissed', 'extinguished']) }).safeParse(req.body)
    if (!params.success || !body.success)
      return reply.status(400).send({ error: 'Невалиден статус' })
    const { id } = params.data
    const { status } = body.data

    const updated = await sql.begin(async tx => {
      const [current] = await tx<{ id: number; status: string }[]>`
        SELECT id, status FROM alerts WHERE id = ${id} FOR UPDATE
      `
      if (!current) return { ok: false as const, error: 'Сигналът не е намерен', statusCode: 404 as const }
      if (status === 'extinguished' && current.status !== 'confirmed')
        return { ok: false as const, error: 'Само потвърден сигнал може да бъде отбелязан като угасен', statusCode: 409 as const }

      const [alert] = await tx`UPDATE alerts SET status = ${status} WHERE id = ${id} RETURNING *`
      if (!alert) throw new Error('Failed to update citizen alert status')
      await tx`
        INSERT INTO audit_log (actor_id, actor_email, action, target_id, details)
        VALUES (${user.id}, ${user.email}, ${`alert_${status}`}, ${id},
                ${sql.json({ status, alert_id: id })})
      `
      return { ok: true as const, alert }
    })
    if (!updated.ok) return reply.status(updated.statusCode).send({ error: updated.error })

    realtimeBus.publish('ops', {
      type: 'alert.updated',
      id: updated.alert.id,
      status: updated.alert.status,
    })

    // Пуш нотификации при потвърждаване на сигнала — не блокира отговора
    if (status === 'confirmed') {
      void notifyAlertConfirmed({
        lat: Number(updated.alert.lat),
        lon: Number(updated.alert.lon),
      }).catch(err => req.log.error({ err }, '[push] notifyAlertConfirmed failed'))
    }

    return updated.alert
  })
}
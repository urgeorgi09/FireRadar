/**
 * Sensor API — endpoint за приемане на данни от сензори на кули.
 * Автентикация: X-API-Key header (или Bearer token за диспечери).
 *
 * Използване:
 *   POST /sensors/tower-alert
 *   Headers: X-API-Key: <ключ>
 *   Body: { lat, lon, confidence, smoke_density?, temperature? }
 *
 * Кулата извиква този endpoint когато сензорът засече дим/топлина.
 * Демо симулатор: GET /sensors/simulate/:tower_id  (само за dispatcher/admin)
 */
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import sql from '../db/client.js'
import { generateSensorApiKey, hashSensorApiKey } from '../services/sensorApiKey.js'
import { requireActiveUser } from '../services/authorization.js'
import { loadBulgariaBoundaryGeoJSON } from '../services/bulgariaBoundary.js'
import { SensorAlertPayloadSchema } from '@fireradar/shared'
import { realtimeBus, toRealtimeTimestamp } from '../services/realtimeBus.js'
import { notifyTowerAlert } from '../services/pushNotifications.js'

// Зарежда веднъж при стартиране — не при всяка заявка
let _boundary: string | null = null
function loadBoundary(): string {
  if (!_boundary) _boundary = loadBulgariaBoundaryGeoJSON()
  return _boundary
}

export default async function sensorRoutes(app: FastifyInstance) {
  // ── Сензорен endpoint (X-API-Key) ────────────────────────────────────────
  // Rate limit: 60 заявки/мин на IP — повече от достатъчно за реален сензор,
  // но ограничава злоупотреба ако ключ изтече.
  app.post('/tower-alert', {
    config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const header = req.headers['x-api-key']
    const apiKey = typeof header === 'string' ? header.trim() : undefined
    if (!apiKey)
      return reply.status(401).send({ error: 'Липсва X-API-Key header' })

    // Проверка на ключа и намиране на кулата
    const [keyRow] = await sql`
      SELECT k.tower_id, k.active, wt.name AS tower_name
      FROM sensor_api_keys k
      JOIN watch_towers wt ON wt.id = k.tower_id
      WHERE k.api_key_hash = ${hashSensorApiKey(apiKey)}
    `
    if (!keyRow)
      return reply.status(401).send({ error: 'Невалиден API ключ' })
    if (!keyRow.active)
      return reply.status(403).send({ error: 'API ключът е деактивиран' })

    const body = SensorAlertPayloadSchema.safeParse(req.body)
    if (!body.success)
      return reply.status(400).send({ error: 'Невалидни данни', details: body.error.issues })

    const { lat, lon, confidence, smoke_density, temperature } = body.data

    // Проверяваме координатите по границата на България
    const [{ inside }] = await sql`
      SELECT ST_Intersects(
        ST_SetSRID(ST_MakePoint(${lon}, ${lat}), 4326),
        ST_SetSRID(ST_GeomFromGeoJSON(${loadBoundary()}), 4326)
      ) AS inside
    `
    if (!inside)
      return reply.status(400).send({ error: 'Координатите трябва да са в България' })

    const alert = await sql.begin(async tx => {
      const [created] = await tx`
        INSERT INTO tower_alerts (tower_id, lat, lon, geom, confidence, smoke_density, temperature)
        VALUES (
          ${keyRow.tower_id},
          ${lat}, ${lon},
          ST_SetSRID(ST_MakePoint(${lon}, ${lat}), 4326),
          ${confidence},
          ${smoke_density ?? null},
          ${temperature ?? null}
        )
        RETURNING id, tower_id, lat, lon, confidence, smoke_density, temperature, status, created_at
      `
      if (!created) throw new Error('Failed to create sensor tower alert')

      await tx`
        INSERT INTO audit_log (actor_id, actor_email, action, target_id, details)
        VALUES (NULL, ${`sensor:tower${keyRow.tower_id}`}, 'sensor_tower_alert', ${String(created.id)},
          ${sql.json({ tower_id: keyRow.tower_id, confidence, smoke_density: smoke_density ?? null, temperature: temperature ?? null })})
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
    // Пуш нотификации — не блокира отговора; грешките се логват вътрешно
    void notifyTowerAlert({
      lat:        alert.lat,
      lon:        alert.lon,
      confidence: alert.confidence,
      towerName:  keyRow.tower_name,
    }).catch(err => app.log.error({ err }, '[push] notifyTowerAlert failed'))
    app.log.info({ towerId: keyRow.tower_id, confidence }, 'Получен е сигнал от сензор на кула')
    return { alert, tower: { id: keyRow.tower_id, name: keyRow.tower_name } }
  })

  // ── Демо симулатор ────────────────────────────────────────────────────────
  // Генерира реалистичен сигнал от избрана кула (само за dispatcher/admin)
  app.post('/simulate/:tower_id', {
    preHandler: requireActiveUser(['dispatcher', 'admin']),
  }, async (req, reply) => {
    const user = req.user as { role: string }

    const { tower_id } = req.params as { tower_id: string }
    const [tower] = await sql`SELECT * FROM watch_towers WHERE id = ${tower_id}`
    if (!tower) return reply.status(404).send({ error: 'Кулата не е намерена' })

    // Добавяме малко случайно отклонение (~0-5 км) от центъра на кулата
    const jitter = () => (Math.random() - 0.5) * 0.08
    const lat = +(tower.lat + jitter()).toFixed(5)
    const lon = +(tower.lon + jitter()).toFixed(5)
    const confidence = +(0.65 + Math.random() * 0.35).toFixed(2)  // 0.65–1.00

    const [alert] = await sql`
      INSERT INTO tower_alerts (tower_id, lat, lon, geom, confidence)
      VALUES (${tower.id}, ${lat}, ${lon},
              ST_SetSRID(ST_MakePoint(${lon}, ${lat}), 4326),
              ${confidence})
      RETURNING id, tower_id, lat, lon, confidence, status, created_at
    `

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

    return {
      message: `Симулиран сигнал от "${tower.name}"`,
      alert,
      note: 'Това е тестов сигнал, генериран от симулатора. При реална работа се изпраща от сензора на кулата чрез POST /sensors/tower-alert с X-API-Key header.'
    }
  })

  // ── Управление на API ключове (само admin) ────────────────────────────────
  app.get('/keys', { preHandler: requireActiveUser(['admin']) }, async (req, reply) => {
    const user = req.user as { role: string }
    if (user.role !== 'admin') return reply.status(403).send({ error: 'Само администратори' })
    return sql`
      SELECT k.id, k.tower_id, wt.name AS tower_name,
             k.description, k.active, k.created_at
      FROM sensor_api_keys k
      JOIN watch_towers wt ON wt.id = k.tower_id
      ORDER BY k.created_at DESC
    `
  })

  app.post('/keys', { preHandler: requireActiveUser(['admin']) }, async (req, reply) => {
    const user = req.user as { role: string }
    if (user.role !== 'admin') return reply.status(403).send({ error: 'Само администратори' })

    const body = z.object({
      tower_id: z.number().int().positive(),
      description: z.string().max(200).optional(),
    }).safeParse(req.body)
    if (!body.success) return reply.status(400).send({ error: 'Невалидни данни за API ключ' })

    const apiKey = generateSensorApiKey()
    const apiKeyHash = hashSensorApiKey(apiKey)

    const [key] = await sql`
      INSERT INTO sensor_api_keys (tower_id, api_key_hash, description)
      VALUES (${body.data.tower_id}, ${apiKeyHash}, ${body.data.description ?? null})
      RETURNING id, tower_id, description, created_at
    `
    return { ...key, api_key: apiKey }
  })
}

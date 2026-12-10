/**
 * Dev-only endpoints — изключително за локален E2E стек.
 *
 * НИКОГА не се регистрира при NODE_ENV=production или ако DATABASE_URL
 * не сочи към localhost / 127.0.0.1.  Проверката е в index.ts.
 *
 * POST /dev/tower-alert
 *   Вмъква tower_alert с точно зададени координати (не случаен jitter).
 *   Изисква tower_id + lat + lon + confidence в тялото.
 *   Не изисква auth — само за тестов seed.
 *
 * DELETE /dev/tower-alert/:id
 *   Изтрива tower_alert по id (cleanup след тест).
 */
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import sql from '../db/client.js'

function assertLocalhostDatabase() {
  const url = process.env.DATABASE_URL ?? ''
  const isLocal =
    url.includes('localhost') ||
    url.includes('127.0.0.1') ||
    url.includes('@db:') ||      // docker-compose service name
    url.includes('@postgres:')   // common compose alias
  if (!isLocal) {
    throw new Error(
      `Dev seed endpoint отказва при нелокален DATABASE_URL. ` +
      `DATABASE_URL трябва да сочи към localhost, 127.0.0.1, @db или @postgres. ` +
      `Текуща стойност: ${url.replace(/:\/\/[^@]+@/, '://<creds>@')}`,
    )
  }
}

export default async function devRoutes(app: FastifyInstance) {
  assertLocalhostDatabase()

  // POST /dev/tower-alert — seed детерминиран сигнал от кула
  app.post('/tower-alert', async (req, reply) => {
    const body = z.object({
      tower_id:   z.number().int().positive(),
      lat:        z.number().min(41).max(44),   // разумен обхват за България
      lon:        z.number().min(22).max(29),
      confidence: z.number().min(0).max(1).default(0.9),
    }).safeParse(req.body)
    if (!body.success)
      return reply.status(400).send({ error: 'Невалидни данни за dev tower alert', details: body.error.issues })

    const { tower_id, lat, lon, confidence } = body.data
    const [tower] = await sql`SELECT id FROM watch_towers WHERE id = ${tower_id}`
    if (!tower)
      return reply.status(404).send({ error: `Кула ${tower_id} не съществува` })

    const [alert] = await sql`
      INSERT INTO tower_alerts (tower_id, lat, lon, geom, confidence)
      VALUES (
        ${tower_id}, ${lat}, ${lon},
        ST_SetSRID(ST_MakePoint(${lon}, ${lat}), 4326),
        ${confidence}
      )
      RETURNING id, tower_id, lat, lon, confidence, status, created_at
    `
    return reply.status(201).send({ alert })
  })

  // DELETE /dev/tower-alert/:id — cleanup след тест
  app.delete('/tower-alert/:id', async (req, reply) => {
    const { id } = req.params as { id: string }
    const alertId = Number(id)
    if (!Number.isSafeInteger(alertId) || alertId <= 0)
      return reply.status(400).send({ error: 'Невалиден id' })

    const [deleted] = await sql`
      DELETE FROM tower_alerts WHERE id = ${alertId} RETURNING id
    `
    if (!deleted) return reply.status(404).send({ error: 'Tower alert не е намерен' })
    return { id: deleted.id }
  })
}

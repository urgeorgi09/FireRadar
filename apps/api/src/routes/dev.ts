/**
 * Dev-only endpoints — изключително за локален E2E стек.
 *
 * НИКОГА не се регистрира при NODE_ENV=production или ако DATABASE_URL
 * не сочи към доверен хост.  Проверките са в assertLocalhostDatabase()
 * и в devGuard() (loopback / DEV_SEED_KEY).
 *
 * POST /dev/tower-alert
 *   Вмъква tower_alert с точно зададени координати (не случаен jitter).
 *   Изисква tower_id + lat + lon + confidence в тялото.
 *   Не изисква auth — само за тестов seed.
 *
 * DELETE /dev/tower-alert/:id
 *   Изтрива tower_alert по id (cleanup след тест).
 */
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify'
import { z } from 'zod'
import sql from '../db/client.js'

/** Доверени хостове за DATABASE_URL. */
const TRUSTED_DB_HOSTS = new Set(['localhost', '127.0.0.1', '::1', 'db', 'postgres'])

/**
 * Парсира DATABASE_URL с new URL() и сравнява точния hostname
 * (без порт, без path) срещу TRUSTED_DB_HOSTS.
 *
 * Хвърля при:
 *  - невалиден URL
 *  - hostname извън доверения списък
 *    (включително подвеждащ като postgres://u:p@evil.com/db?host=localhost)
 */
export function assertLocalhostDatabase(): void {
  const raw = process.env.DATABASE_URL ?? ''
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw new Error(
      `Dev seed endpoint отказва: DATABASE_URL не е валиден URL. ` +
      `Текуща стойност (без креденшъли): ${raw.replace(/:\/\/[^@]+@/, '://<creds>@')}`,
    )
  }

  // new URL() обгражда IPv6 адреси в скоби: "[::1]" → премахваме ги
  const rawHost = parsed.hostname.toLowerCase()
  const host = rawHost.startsWith('[') && rawHost.endsWith(']')
    ? rawHost.slice(1, -1)
    : rawHost
  if (!TRUSTED_DB_HOSTS.has(host)) {
    throw new Error(
      `Dev seed endpoint отказва при нелокален DATABASE_URL. ` +
      `Hostname "${host}" не е в доверения списък: ${[...TRUSTED_DB_HOSTS].join(', ')}. ` +
      `Текуща стойност (без креденшъли): ${raw.replace(/:\/\/[^@]+@/, '://<creds>@')}`,
    )
  }
}

/**
 * Prehandler: пропуска заявки само ако идват от loopback (127.0.0.1 / ::1)
 * или носят валиден DEV_SEED_KEY в заглавието X-Dev-Key.
 * При всички останали случаи връща 404 (не 401/403, за да не се издава
 * наличието на маршрута).
 */
async function devGuard(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const ip = req.ip

  // Loopback IPv4 и IPv6
  if (ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1') return

  const key = process.env.DEV_SEED_KEY
  if (key && key.length > 0 && req.headers['x-dev-key'] === key) return

  await reply.status(404).send({ error: 'Not found' })
}

export default async function devRoutes(app: FastifyInstance) {
  assertLocalhostDatabase()

  // Прилагаме guard към всички маршрути в плъгина
  app.addHook('preHandler', devGuard)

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

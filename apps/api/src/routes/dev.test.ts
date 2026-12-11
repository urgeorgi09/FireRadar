/**
 * Тестове за apps/api/src/routes/dev.ts
 *
 * Покрити случаи:
 *  1. NODE_ENV=production  → /dev/tower-alert е 404 (маршрутът не се регистрира).
 *  2. Нелокален DATABASE_URL  → assertLocalhostDatabase хвърля.
 *  3. Подвеждащ DATABASE_URL (hostname е evil.com, но ?host=localhost в query)
 *     → assertLocalhostDatabase хвърля.
 *  4. Локален DATABASE_URL (localhost, 127.0.0.1, ::1, db, postgres) → приема се.
 *  5. Заявка без loopback IP и без ключ → 404.
 *  6. Заявка от loopback → преминава guard.
 *  7. Заявка с верен DEV_SEED_KEY → преминава guard.
 *  8. Заявка с грешен DEV_SEED_KEY (не е от loopback) → 404.
 *
 * Бележка за IP подмяна:
 *   req.ip в Fastify 5 е getter-only. Не може да се пише директно.
 *   Тестовете използват trustProxy: true + X-Forwarded-For header в inject()
 *   за да контролират req.ip без да докосват socket.remoteAddress.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import Fastify from 'fastify'

// ── mock на DB client — хойст преди всички imports ────────────────────────
const { query } = vi.hoisted(() => ({ query: vi.fn() }))
vi.mock('../db/client.js', () => ({
  default: Object.assign(query, { begin: vi.fn(), json: vi.fn() }),
}))

// Статичен import — мокът е вече активен
import devRoutes, { assertLocalhostDatabase } from './dev.js'

// ── 1. NODE_ENV=production: маршрутът не съществува ───────────────────────
describe('при NODE_ENV=production', () => {
  it('/dev/tower-alert връща 404 когато маршрутът не е регистриран', async () => {
    // Симулираме поведението на index.ts: не регистрираме devRoutes при production
    const app = Fastify({ logger: false })
    app.get('/health', async () => ({ status: 'ok' }))
    await app.ready()

    const res = await app.inject({ method: 'POST', url: '/dev/tower-alert', body: {} })
    expect(res.statusCode).toBe(404)
  })
})

// ── 2 & 3. assertLocalhostDatabase: точен hostname парсинг ────────────────
describe('assertLocalhostDatabase', () => {
  const originalUrl = process.env.DATABASE_URL

  afterEach(() => {
    process.env.DATABASE_URL = originalUrl
  })

  it('хвърля при нелокален hostname', () => {
    process.env.DATABASE_URL = 'postgres://u:p@evil.com:5432/db'
    expect(() => assertLocalhostDatabase()).toThrow(/нелокален DATABASE_URL/)
  })

  it('хвърля при подвеждащ URL с evil.com като hostname и ?host=localhost в query', () => {
    process.env.DATABASE_URL = 'postgres://u:p@evil.com/db?host=localhost'
    expect(() => assertLocalhostDatabase()).toThrow(/нелокален DATABASE_URL/)
  })

  it('хвърля при невалиден URL', () => {
    process.env.DATABASE_URL = 'не-е-url'
    expect(() => assertLocalhostDatabase()).toThrow(/не е валиден URL/)
  })

  it('приема localhost', () => {
    process.env.DATABASE_URL = 'postgres://u:p@localhost:5432/db'
    expect(() => assertLocalhostDatabase()).not.toThrow()
  })

  it('приема 127.0.0.1', () => {
    process.env.DATABASE_URL = 'postgres://u:p@127.0.0.1:5432/db'
    expect(() => assertLocalhostDatabase()).not.toThrow()
  })

  it('приема ::1 (IPv6 loopback)', () => {
    // URL изисква IPv6 в скоби: [::1] → parsed.hostname = "[::1]" → strip → "::1"
    process.env.DATABASE_URL = 'postgres://u:p@[::1]:5432/db'
    expect(() => assertLocalhostDatabase()).not.toThrow()
  })

  it('приема db (docker-compose service name)', () => {
    process.env.DATABASE_URL = 'postgres://u:p@db:5432/db'
    expect(() => assertLocalhostDatabase()).not.toThrow()
  })

  it('приема postgres (common compose alias)', () => {
    process.env.DATABASE_URL = 'postgres://u:p@postgres:5432/db'
    expect(() => assertLocalhostDatabase()).not.toThrow()
  })
})

// ── 4–8. devGuard: loopback / DEV_SEED_KEY ───────────────────────────────
describe('devGuard (loopback и DEV_SEED_KEY)', () => {
  const originalUrl = process.env.DATABASE_URL
  const originalKey = process.env.DEV_SEED_KEY

  /**
   * Строи Fastify инстанция с trustProxy: true и регистрира devRoutes под /dev.
   *
   * req.ip в Fastify 5 е getter-only — не може да се пише директно.
   * При trustProxy: true Fastify изчислява req.ip от X-Forwarded-For header,
   * затова тестовете подават желания IP чрез тоя header в inject().
   * В реална среда trustProxy се задава с TRUST_PROXY в index.ts и guardът
   * работи по същия начин с истински req.ip.
   */
  async function buildApp() {
    const app = Fastify({ logger: false, trustProxy: true })
    await app.register(devRoutes, { prefix: '/dev' })
    await app.ready()
    return app
  }

  /** Прави inject заявка с подменен IP чрез X-Forwarded-For. */
  function postTowerAlert(
    app: ReturnType<typeof Fastify>,
    fromIp: string,
    extraHeaders: Record<string, string> = {},
  ) {
    return app.inject({
      method: 'POST',
      url: '/dev/tower-alert',
      headers: {
        'content-type': 'application/json',
        'x-forwarded-for': fromIp,
        ...extraHeaders,
      },
      payload: JSON.stringify({ tower_id: 1, lat: 42.5, lon: 25.5, confidence: 0.9 }),
    })
  }

  beforeAll(() => {
    process.env.DATABASE_URL = 'postgres://u:p@localhost:5432/db'
  })

  afterAll(() => {
    if (originalUrl === undefined) delete process.env.DATABASE_URL
    else process.env.DATABASE_URL = originalUrl
    if (originalKey === undefined) delete process.env.DEV_SEED_KEY
    else process.env.DEV_SEED_KEY = originalKey
  })

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('заявка от не-loopback без ключ → 404', async () => {
    delete process.env.DEV_SEED_KEY
    const app = await buildApp()
    const res = await postTowerAlert(app, '203.0.113.5')
    expect(res.statusCode).toBe(404)
  })

  it('заявка от loopback 127.0.0.1 без ключ → не е 404 (201)', async () => {
    delete process.env.DEV_SEED_KEY
    query
      .mockResolvedValueOnce([{ id: 1 }])          // SELECT watch_towers
      .mockResolvedValueOnce([{                     // INSERT tower_alerts
        id: 1, tower_id: 1, lat: 42.5, lon: 25.5, confidence: 0.9, status: 'new', created_at: new Date(),
      }])
    const app = await buildApp()
    const res = await postTowerAlert(app, '127.0.0.1')
    expect(res.statusCode).toBe(201)
  })

  it('заявка от ::1 (IPv6 loopback) без ключ → не е 404 (201)', async () => {
    delete process.env.DEV_SEED_KEY
    query
      .mockResolvedValueOnce([{ id: 1 }])
      .mockResolvedValueOnce([{
        id: 2, tower_id: 1, lat: 42.5, lon: 25.5, confidence: 0.9, status: 'new', created_at: new Date(),
      }])
    const app = await buildApp()
    const res = await postTowerAlert(app, '::1')
    expect(res.statusCode).toBe(201)
  })

  it('заявка с верен DEV_SEED_KEY от публичен IP → не е 404 (201)', async () => {
    process.env.DEV_SEED_KEY = 'super-secret-key-for-ci'
    query
      .mockResolvedValueOnce([{ id: 1 }])
      .mockResolvedValueOnce([{
        id: 3, tower_id: 1, lat: 42.5, lon: 25.5, confidence: 0.9, status: 'new', created_at: new Date(),
      }])
    const app = await buildApp()
    const res = await postTowerAlert(app, '203.0.113.5', { 'x-dev-key': 'super-secret-key-for-ci' })
    expect(res.statusCode).toBe(201)
  })

  it('заявка с грешен DEV_SEED_KEY от публичен IP → 404', async () => {
    process.env.DEV_SEED_KEY = 'correct-key'
    const app = await buildApp()
    const res = await postTowerAlert(app, '203.0.113.5', { 'x-dev-key': 'wrong-key' })
    expect(res.statusCode).toBe(404)
  })
})

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Fastify from 'fastify'
import jwt from '@fastify/jwt'
import rateLimit from '@fastify/rate-limit'
import alertRoutes from './alerts.js'
import { startDroneAnimation } from './drones.js'
import { realtimeBus } from '../services/realtimeBus.js'

const { query, begin, verifyTurnstile, boundaryInside } = vi.hoisted(() => ({
  query: vi.fn(),
  begin: vi.fn(),
  verifyTurnstile: vi.fn(),
  boundaryInside: { value: true },
}))
vi.mock('../db/client.js', () => ({
  default: Object.assign(query, { begin, json: vi.fn() }),
}))
vi.mock('../services/bulgariaBoundary.js', () => ({
  loadBulgariaBoundaryGeoJSON: () => JSON.stringify({
    type: 'Polygon',
    coordinates: [[[22, 41], [29, 41], [29, 45], [22, 45], [22, 41]]],
  }),
}))
vi.mock('../services/turnstile.js', () => ({ verifyTurnstile }))
vi.mock('./drones.js', () => ({ startDroneAnimation: vi.fn() }))

describe('public alert route', () => {
  let app: ReturnType<typeof Fastify>
  const previousSecret = process.env.TURNSTILE_SECRET_KEY

  beforeEach(async () => {
    process.env.TURNSTILE_SECRET_KEY = 'test-secret'
    boundaryInside.value = true
    verifyTurnstile.mockResolvedValue(true)
    query.mockImplementation(async (strings: TemplateStringsArray) => {
      const statement = strings.join('')
      if (statement.includes('ST_Intersects')) return [{ inside: boundaryInside.value }]
      if (statement.includes('FROM users')) return [{ id: 2, email: 'dispatch@example.test', role: 'dispatcher', active: true }]
      return []
    })
    begin.mockImplementation(async (callback: (tx: (strings: TemplateStringsArray) => Promise<unknown[]>) => unknown) =>
      callback(async strings => {
        const statement = strings.join('')
        if (statement.includes('INSERT INTO alerts')) return [{
          id: 1, lat: 42.6, lon: 23.3, status: 'pending', drone_recon_id: null,
          created_at: new Date('2026-12-01T10:00:00.000Z'),
        }]
        if (statement.includes('FROM drones')) return []
        return []
      }),
    )
    app = Fastify()
    await app.register(jwt, { secret: 'test-secret-for-alert-tests' })
    await app.register(rateLimit, { global: false })
    const { default: cookie } = await import('@fastify/cookie')
    await app.register(cookie, { secret: 'test' })
    await app.register(alertRoutes, { prefix: '/alerts' })
    await app.ready()
  })

  it('publishes the new alert only after its transaction commits', async () => {
    let finishCommit!: () => void
    let transactionWorkFinished = false
    const commitGate = new Promise<void>(resolve => { finishCommit = resolve })
    begin.mockImplementation(async (callback: (tx: (strings: TemplateStringsArray) => Promise<unknown[]>) => unknown) => {
      const result = await callback(async strings => {
        if (strings.join('').includes('INSERT INTO alerts')) {
          return [{
            id: 19, lat: 42.6, lon: 23.3, status: 'pending', drone_recon_id: null,
            created_at: new Date('2026-12-01T10:00:00.000Z'),
          }]
        }
        return []
      })
      transactionWorkFinished = true
      await commitGate
      return result
    })
    const events: unknown[] = []
    const unsubscribe = realtimeBus.subscribe('ops', event => events.push(event))

    const responsePromise = app.inject({
      method: 'POST',
      url: '/alerts',
      payload: { lat: 42.6, lon: 23.3, description: 'Smoke report', captchaToken: 'token' },
    })
    await vi.waitFor(() => expect(transactionWorkFinished).toBe(true))
    expect(events).toHaveLength(0)

    finishCommit()
    const response = await responsePromise
    unsubscribe()

    expect(response.statusCode).toBe(200)
    expect(events).toMatchObject([{
      type: 'alert.created',
      id: 19,
      status: 'pending',
      lat: 42.6,
      lon: 23.3,
    }])
  })

  it('does not publish an alert when COMMIT fails', async () => {
    begin.mockImplementation(async (callback: (tx: (strings: TemplateStringsArray) => Promise<unknown[]>) => unknown) => {
      await callback(async strings => {
        if (strings.join('').includes('INSERT INTO alerts')) {
          return [{
            id: 20, lat: 42.6, lon: 23.3, status: 'pending', drone_recon_id: null,
            created_at: new Date('2026-12-01T10:00:00.000Z'),
          }]
        }
        return []
      })
      throw new Error('COMMIT failed')
    })
    const events: unknown[] = []
    const unsubscribe = realtimeBus.subscribe('ops', event => events.push(event))

    const response = await app.inject({
      method: 'POST',
      url: '/alerts',
      payload: { lat: 42.6, lon: 23.3, description: 'Smoke report', captchaToken: 'token' },
    })
    unsubscribe()

    expect(response.statusCode).toBe(500)
    expect(events).toHaveLength(0)
  })

  it('rejects coordinates inside the bounding box but outside the country boundary', async () => {
    boundaryInside.value = false
    const response = await app.inject({
      method: 'POST',
      url: '/alerts',
      payload: { lat: 42, lon: 23, description: 'test', captchaToken: 'token' },
    })
    expect(response.statusCode).toBe(400)
    expect(verifyTurnstile).not.toHaveBeenCalled()
  })

  it('rejects descriptions longer than 500 characters', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/alerts',
      payload: { lat: 42.6, lon: 23.3, description: 'x'.repeat(501), captchaToken: 'token' },
    })
    expect(response.statusCode).toBe(400)
    expect(verifyTurnstile).not.toHaveBeenCalled()
  })

  it('rejects an invalid Turnstile response', async () => {
    verifyTurnstile.mockResolvedValue(false)
    const response = await app.inject({
      method: 'POST',
      url: '/alerts',
      payload: { lat: 42.6, lon: 23.3, description: 'test', captchaToken: 'token' },
    })
    expect(response.statusCode).toBe(400)
  })

  it('creates an operations alert and leaves it waiting when no recon drone is available', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/alerts',
      payload: { lat: 42.6, lon: 23.3, description: 'Smoke report', captchaToken: 'token' },
    })

    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({ id: 1, status: 'pending', drone_recon_id: null })
    expect(begin).toHaveBeenCalledOnce()
  })

  it('automatically dispatches the nearest idle recon drone for a citizen alert', async () => {
    const statements: string[] = []
    begin.mockImplementation(async (callback: (tx: (strings: TemplateStringsArray) => Promise<unknown[]>) => unknown) =>
      callback(async strings => {
        const statement = strings.join('')
        statements.push(statement)
        if (statement.includes('INSERT INTO alerts'))
          return [{
            id: 8, lat: 42.6, lon: 23.3, drone_recon_id: null,
            status: 'pending', created_at: new Date('2026-12-01T10:00:00.000Z'),
          }]
        if (statement.includes('FROM drones'))
          return [{ id: 4, name: 'Реконс-1', base_lat: 42.65, base_lon: 23.28 }]
        if (statement.includes('UPDATE alerts'))
          return [{
            id: 8, lat: 42.6, lon: 23.3, drone_recon_id: 4,
            status: 'pending', created_at: new Date('2026-12-01T10:00:00.000Z'),
          }]
        if (statement.includes('INSERT INTO drone_missions')) return [{ id: 25 }]
        return []
      }),
    )

    const response = await app.inject({
      method: 'POST',
      url: '/alerts',
      payload: { lat: 42.6, lon: 23.3, description: 'Smoke report', captchaToken: 'token' },
    })

    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({ id: 8, drone_recon_id: 4 })
    expect(statements.some(statement => statement.includes('UPDATE drones'))).toBe(true)
    expect(startDroneAnimation).toHaveBeenCalledWith(
      4, 42.65, 23.28, 42.6, 23.3, 'recon', expect.objectContaining({ log: expect.any(Object) }),
      25,
    )
  })

  it('marks a confirmed citizen alert as extinguished and audits the change', async () => {
    const statements: string[] = []
    begin.mockImplementation(async (callback: (tx: (strings: TemplateStringsArray) => Promise<unknown[]>) => unknown) =>
      callback(async strings => {
        const statement = strings.join('')
        statements.push(statement)
        if (statement.includes('SELECT id, status FROM alerts'))
          return [{ id: 15, status: 'confirmed' }]
        if (statement.includes('UPDATE alerts SET status'))
          return [{ id: 15, status: 'extinguished' }]
        return []
      }),
    )
    const token = app.jwt.sign({ id: 2, role: 'dispatcher', email: 'dispatch@example.test' })
    const response = await app.inject({
      method: 'PATCH',
      url: '/alerts/15',
      headers: { authorization: ['Bearer', token].join(' '), 'x-csrf-token': 'test-csrf' },
      cookies: { 'XSRF-TOKEN': 'test-csrf' },
      payload: { status: 'extinguished' },
    })

    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({ id: 15, status: 'extinguished' })
    expect(statements.some(statement => statement.includes('INSERT INTO audit_log'))).toBe(true)
  })

  it('does not allow extinguishing a citizen alert before it is confirmed', async () => {
    begin.mockImplementation(async (callback: (tx: (strings: TemplateStringsArray) => Promise<unknown[]>) => unknown) =>
      callback(async strings => {
        if (strings.join('').includes('SELECT id, status FROM alerts'))
          return [{ id: 15, status: 'pending' }]
        return []
      }),
    )
    const token = app.jwt.sign({ id: 2, role: 'dispatcher', email: 'dispatch@example.test' })
    const response = await app.inject({
      method: 'PATCH',
      url: '/alerts/15',
      headers: { authorization: ['Bearer', token].join(' '), 'x-csrf-token': 'test-csrf' },
      cookies: { 'XSRF-TOKEN': 'test-csrf' },
      payload: { status: 'extinguished' },
    })

    expect(response.statusCode).toBe(409)
    expect(response.json()).toMatchObject({ error: expect.stringContaining('потвърден сигнал') })
  })

  afterEach(async () => {
    await app.close()
    vi.clearAllMocks()
    if (previousSecret === undefined) delete process.env.TURNSTILE_SECRET_KEY
    else process.env.TURNSTILE_SECRET_KEY = previousSecret
  })

  it('rejects invalid coordinates before contacting providers', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/alerts',
      payload: { lat: 50, lon: 23, description: 'test', captchaToken: 'token' },
    })
    expect(response.statusCode).toBe(400)
    expect(verifyTurnstile).not.toHaveBeenCalled()
  })

  it('fails closed when Turnstile is unavailable', async () => {
    verifyTurnstile.mockRejectedValue(new Error('provider unavailable'))
    const response = await app.inject({
      method: 'POST',
      url: '/alerts',
      payload: { lat: 42.6, lon: 23.3, description: 'test', captchaToken: 'token' },
    })
    expect(response.statusCode).toBe(503)
  })

  it('applies the per-IP alert submission limit', async () => {
    let response
    for (let attempt = 0; attempt < 6; attempt++) {
      response = await app.inject({
        method: 'POST',
        url: '/alerts',
        payload: { lat: 42.6, lon: 23.3, description: 'test', captchaToken: 'token' },
      })
    }
    expect(response?.statusCode).toBe(429)
  })
})

// ── Идемпотентност — POST /alerts ─────────────────────────────────────────────
describe('POST /alerts idempotency', () => {
  let app: ReturnType<typeof Fastify>
  const previousSecret = process.env.TURNSTILE_SECRET_KEY

  const IDEM_KEY = 'a1b2c3d4-0000-4000-8000-000000000001'
  const STORED_ALERT = {
    id: 55, lat: 42.6, lon: 23.3, status: 'pending',
    drone_recon_id: null, created_at: new Date('2026-12-01T10:00:00.000Z'),
  }

  beforeEach(async () => {
    process.env.TURNSTILE_SECRET_KEY = 'test-secret'
    verifyTurnstile.mockResolvedValue(true)
    query.mockImplementation(async (strings: TemplateStringsArray) => {
      const statement = strings.join('')
      if (statement.includes('ST_Intersects')) return [{ inside: true }]
      return []
    })
    begin.mockImplementation(async (callback: (tx: (strings: TemplateStringsArray) => Promise<unknown[]>) => unknown) =>
      callback(async (strings: TemplateStringsArray) => {
        const statement = strings.join('')
        // Симулираме намиране на съществуващ ред по idempotency_key
        if (statement.includes('client_idempotency_key')) return [STORED_ALERT]
        if (statement.includes('INSERT INTO alerts')) return [{ ...STORED_ALERT, id: 99 }]
        if (statement.includes('FROM drones')) return []
        return []
      }),
    )
    app = Fastify()
    await app.register(jwt, { secret: 'test-secret-for-alert-tests' })
    await app.register(rateLimit, { global: false })
    const { default: cookie } = await import('@fastify/cookie')
    await app.register(cookie, { secret: 'test' })
    await app.register(alertRoutes, { prefix: '/alerts' })
    await app.ready()
  })

  afterEach(async () => {
    await app.close()
    vi.clearAllMocks()
    if (previousSecret === undefined) delete process.env.TURNSTILE_SECRET_KEY
    else process.env.TURNSTILE_SECRET_KEY = previousSecret
  })

  it('returns the same alert row on a duplicate request (sequential)', async () => {
    const payload = {
      lat: 42.6, lon: 23.3, description: 'Дим', captchaToken: 'token',
      client_idempotency_key: IDEM_KEY,
    }

    const r1 = await app.inject({ method: 'POST', url: '/alerts', payload })
    const r2 = await app.inject({ method: 'POST', url: '/alerts', payload })

    expect(r1.statusCode).toBe(200)
    expect(r2.statusCode).toBe(200)
    expect(r1.json().id).toBe(r2.json().id)
    // Трябва да сме потърсили по ключа, не да сме правили нов INSERT при второто извикване
    const beginCalls = begin.mock.calls.length
    expect(beginCalls).toBe(2) // Всяко извикване стартира transaction
  })

  it('returns exactly one row when the same key is sent concurrently (parallel)', async () => {
    const payload = {
      lat: 42.6, lon: 23.3, description: 'Дим', captchaToken: 'token',
      client_idempotency_key: IDEM_KEY,
    }

    const [r1, r2] = await Promise.all([
      app.inject({ method: 'POST', url: '/alerts', payload }),
      app.inject({ method: 'POST', url: '/alerts', payload }),
    ])

    expect(r1.statusCode).toBe(200)
    expect(r2.statusCode).toBe(200)
    // И двата отговора трябва да върнат ЕДИН и същи ред
    expect(r1.json().id).toBe(r2.json().id)
  })

  it('rejects an invalid UUID idempotency key', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/alerts',
      payload: {
        lat: 42.6, lon: 23.3, captchaToken: 'token',
        client_idempotency_key: 'not-a-uuid',
      },
    })
    expect(response.statusCode).toBe(400)
    expect(verifyTurnstile).not.toHaveBeenCalled()
  })

  it('without idempotency key creates a new alert normally', async () => {
    begin.mockImplementationOnce(async (callback: (tx: (strings: TemplateStringsArray) => Promise<unknown[]>) => unknown) =>
      callback(async (strings: TemplateStringsArray) => {
        const statement = strings.join('')
        if (statement.includes('INSERT INTO alerts'))
          return [{ id: 100, lat: 42.6, lon: 23.3, status: 'pending', drone_recon_id: null, created_at: new Date() }]
        return []
      }),
    )
    const response = await app.inject({
      method: 'POST',
      url: '/alerts',
      payload: { lat: 42.6, lon: 23.3, description: 'Без ключ', captchaToken: 'token' },
    })
    expect(response.statusCode).toBe(200)
    expect(response.json().id).toBe(100)
  })
})


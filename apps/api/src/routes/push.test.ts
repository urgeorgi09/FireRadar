/**
 * Тестове за POST /push/subscribe и DELETE /push/subscribe
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Fastify from 'fastify'
import jwt from '@fastify/jwt'
import rateLimit from '@fastify/rate-limit'
import cookie from '@fastify/cookie'
import pushRoutes from './push.js'

// ── Mocks ─────────────────────────────────────────────────────────────────────

const { query } = vi.hoisted(() => ({ query: vi.fn() }))
vi.mock('../db/client.js', () => ({ default: query }))

vi.mock('expo-server-sdk', () => ({
  Expo: class {
    static isExpoPushToken(token: unknown) {
      return typeof token === 'string' && token.startsWith('ExponentPushToken[')
    }
  },
}))

// ── Helpers ───────────────────────────────────────────────────────────────────

const VALID_TOKEN = 'ExponentPushToken[validToken0001]'
const VALID_PAYLOAD = {
  expo_push_token: VALID_TOKEN,
  device_platform: 'android',
  home_lon: 23.3,
  home_lat: 42.6,
  radius_km: 50,
}

// ── Тестове ───────────────────────────────────────────────────────────────────

describe('POST /push/subscribe', () => {
  let app: ReturnType<typeof Fastify>

  beforeEach(async () => {
    query.mockResolvedValue([{
      id: 1, expo_push_token: VALID_TOKEN, device_platform: 'android',
      radius_km: 50, min_risk_class: null, is_active: true,
      updated_at: new Date().toISOString(),
    }])
    app = Fastify()
    await app.register(jwt, { secret: 'test-secret' })
    await app.register(rateLimit, { global: false })
    await app.register(cookie, { secret: 'test' })
    await app.register(pushRoutes)
    await app.ready()
  })

  afterEach(async () => {
    await app.close()
    vi.clearAllMocks()
  })

  it('upserts a valid subscription and returns 200', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/subscribe',
      payload: VALID_PAYLOAD,
    })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({ expo_push_token: VALID_TOKEN, is_active: true })
  })

  it('rejects an invalid Expo push token', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/subscribe',
      payload: { ...VALID_PAYLOAD, expo_push_token: 'not-a-valid-expo-token' },
    })
    expect(response.statusCode).toBe(400)
    expect(response.json()).toMatchObject({ error: expect.stringContaining('токен') })
  })

  it('rejects radius_km > 250', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/subscribe',
      payload: { ...VALID_PAYLOAD, radius_km: 300 },
    })
    expect(response.statusCode).toBe(400)
  })

  it('allows anonymous subscription (no auth token)', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/subscribe',
      payload: VALID_PAYLOAD,
    })
    expect(response.statusCode).toBe(200)
    // DB трябва да е извикан с user_id = null
    const [, ...params] = query.mock.calls[0] as [TemplateStringsArray, ...unknown[]]
    expect(params).toContain(null)
  })

  it('is idempotent — second subscribe with same token returns 200', async () => {
    const r1 = await app.inject({ method: 'POST', url: '/subscribe', payload: VALID_PAYLOAD })
    const r2 = await app.inject({ method: 'POST', url: '/subscribe', payload: VALID_PAYLOAD })
    expect(r1.statusCode).toBe(200)
    expect(r2.statusCode).toBe(200)
  })

  it('stores min_risk_class when provided', async () => {
    query.mockResolvedValueOnce([{
      id: 2, expo_push_token: VALID_TOKEN, device_platform: 'ios',
      radius_km: 100, min_risk_class: 'high', is_active: true,
      updated_at: new Date().toISOString(),
    }])
    const response = await app.inject({
      method: 'POST',
      url: '/subscribe',
      payload: { ...VALID_PAYLOAD, device_platform: 'ios', radius_km: 100, min_risk_class: 'high' },
    })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({ min_risk_class: 'high' })
  })
})

describe('DELETE /push/subscribe', () => {
  let app: ReturnType<typeof Fastify>

  beforeEach(async () => {
    app = Fastify()
    await app.register(jwt, { secret: 'test-secret' })
    await app.register(rateLimit, { global: false })
    await app.register(cookie, { secret: 'test' })
    await app.register(pushRoutes)
    await app.ready()
  })

  afterEach(async () => {
    await app.close()
    vi.clearAllMocks()
  })

  it('deactivates an existing subscription', async () => {
    query.mockResolvedValueOnce([{ id: 1 }])
    const response = await app.inject({
      method: 'DELETE',
      url: '/subscribe',
      payload: { expo_push_token: VALID_TOKEN },
    })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({ unsubscribed: true })
  })

  it('returns 200 even when token does not exist (idempotent)', async () => {
    query.mockResolvedValueOnce([]) // Не намерен
    const response = await app.inject({
      method: 'DELETE',
      url: '/subscribe',
      payload: { expo_push_token: VALID_TOKEN },
    })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({ unsubscribed: false })
  })

  it('rejects missing expo_push_token', async () => {
    const response = await app.inject({
      method: 'DELETE',
      url: '/subscribe',
      payload: {},
    })
    expect(response.statusCode).toBe(400)
  })
})

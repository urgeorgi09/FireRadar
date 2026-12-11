/**
 * Tests for requireServiceToken() — the guard used by bridge-facing endpoints
 * (PATCH /:id/telemetry, POST /:id/lost, POST /missions/:id/bridge-ack).
 *
 * Verifies:
 *  - Missing token in production → 401 (fail closed)
 *  - Missing token in non-production → 200 (explicit dev bypass)
 *  - Invalid token → 401
 *  - Valid token → endpoint proceeds
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Fastify from 'fastify'
import cookie from '@fastify/cookie'
import jwt from '@fastify/jwt'

const { query, begin } = vi.hoisted(() => ({
  query: vi.fn(),
  begin: vi.fn(),
}))
vi.mock('../db/client.js', () => ({
  default: Object.assign(query, { begin, json: (value: unknown) => value }),
}))

import droneRoutes from './drones.js'

const TEST_SERVICE_TOKEN = 'test-bridge-service-token-32ch'

async function createTestApp() {
  const app = Fastify()
  await app.register(jwt, { secret: 'test-secret-for-service-token-tests' })
  await app.register(cookie, { secret: 'test-cookie-secret' })
  await app.register(droneRoutes, { prefix: '/drones' })
  await app.ready()
  return app
}

describe('requireServiceToken — bridge endpoint protection', () => {
  let app: ReturnType<typeof Fastify>
  const originalNodeEnv = process.env.NODE_ENV
  const originalToken = process.env.API_SERVICE_TOKEN

  afterEach(async () => {
    await app.close()
    vi.clearAllMocks()
    process.env.NODE_ENV = originalNodeEnv
    if (originalToken === undefined) {
      delete process.env.API_SERVICE_TOKEN
    } else {
      process.env.API_SERVICE_TOKEN = originalToken
    }
  })

  beforeEach(async () => {
    // Mock a valid drone existing in DB for telemetry endpoint
    query.mockResolvedValue([
      { id: 1, status: 'en_route', current_lat: 42.6, current_lon: 23.3 },
    ])
    app = await createTestApp()
  })

  describe('production environment', () => {
    beforeEach(() => {
      process.env.NODE_ENV = 'production'
    })

    it('returns 401 when API_SERVICE_TOKEN is not set', async () => {
      delete process.env.API_SERVICE_TOKEN
      const response = await app.inject({
        method: 'PATCH',
        url: '/drones/1/telemetry',
        payload: { battery_pct: 85 },
      })
      expect(response.statusCode).toBe(401)
    })

    it('returns 401 when Authorization header is missing but token is configured', async () => {
      process.env.API_SERVICE_TOKEN = TEST_SERVICE_TOKEN
      const response = await app.inject({
        method: 'PATCH',
        url: '/drones/1/telemetry',
        payload: { battery_pct: 85 },
      })
      expect(response.statusCode).toBe(401)
    })

    it('returns 401 when the wrong token is provided', async () => {
      process.env.API_SERVICE_TOKEN = TEST_SERVICE_TOKEN
      const response = await app.inject({
        method: 'PATCH',
        url: '/drones/1/telemetry',
        headers: { authorization: 'Bearer wrong-token-value' },
        payload: { battery_pct: 85 },
      })
      expect(response.statusCode).toBe(401)
    })

    it('returns 200 when the correct token is provided', async () => {
      process.env.API_SERVICE_TOKEN = TEST_SERVICE_TOKEN
      const response = await app.inject({
        method: 'PATCH',
        url: '/drones/1/telemetry',
        headers: { authorization: `Bearer ${TEST_SERVICE_TOKEN}` },
        payload: { battery_pct: 85 },
      })
      expect(response.statusCode).toBe(200)
    })
  })

  describe('development environment', () => {
    beforeEach(() => {
      process.env.NODE_ENV = 'test'
    })

    it('returns 200 without a token when API_SERVICE_TOKEN is not set (dev bypass)', async () => {
      delete process.env.API_SERVICE_TOKEN
      const response = await app.inject({
        method: 'PATCH',
        url: '/drones/1/telemetry',
        payload: { battery_pct: 85 },
      })
      // Dev bypass: missing token allows access in non-production
      expect(response.statusCode).toBe(200)
    })

    it('returns 401 when API_SERVICE_TOKEN is set but wrong token is sent', async () => {
      process.env.API_SERVICE_TOKEN = TEST_SERVICE_TOKEN
      const response = await app.inject({
        method: 'PATCH',
        url: '/drones/1/telemetry',
        headers: { authorization: 'Bearer definitely-wrong-token' },
        payload: { battery_pct: 85 },
      })
      expect(response.statusCode).toBe(401)
    })

    it('returns 200 with the correct token', async () => {
      process.env.API_SERVICE_TOKEN = TEST_SERVICE_TOKEN
      const response = await app.inject({
        method: 'PATCH',
        url: '/drones/1/telemetry',
        headers: { authorization: `Bearer ${TEST_SERVICE_TOKEN}` },
        payload: { battery_pct: 85 },
      })
      expect(response.statusCode).toBe(200)
    })
  })

  describe('bridge-ack endpoint', () => {
    beforeEach(() => {
      process.env.NODE_ENV = 'test'
      delete process.env.API_SERVICE_TOKEN
      // bridge-ack does a simple UPDATE; mock empty return (no rows changed)
      query.mockResolvedValue([])
    })

    it('returns 401 in production when no service token is configured', async () => {
      process.env.NODE_ENV = 'production'
      delete process.env.API_SERVICE_TOKEN
      const response = await app.inject({
        method: 'POST',
        url: '/drones/missions/5/bridge-ack',
        payload: { success: true, detail: 'ok' },
      })
      expect(response.statusCode).toBe(401)
    })

    it('returns 200 in dev when no service token is configured (dev bypass)', async () => {
      delete process.env.API_SERVICE_TOKEN
      const response = await app.inject({
        method: 'POST',
        url: '/drones/missions/5/bridge-ack',
        payload: { success: true, detail: 'ok' },
      })
      expect(response.statusCode).toBe(200)
    })
  })

  describe('POST /voronoi-sectors — requires auth', () => {
    beforeEach(() => {
      process.env.NODE_ENV = 'test'
    })

    it('returns 401 when no auth is provided (no cookie, no bearer)', async () => {
      delete process.env.API_SERVICE_TOKEN
      // No token and no staff cookie — must reject
      // In dev mode without token, service-token path is bypassed,
      // but cookie path falls through to requireActiveUser which returns 401
      const response = await app.inject({
        method: 'POST',
        url: '/drones/voronoi-sectors',
        payload: { drones: [] },
      })
      // Without any auth credential, should be 401
      expect(response.statusCode).toBe(401)
    })

    it('returns 400 when drones array exceeds max 50', async () => {
      // Use dev service token bypass path
      delete process.env.API_SERVICE_TOKEN
      const tooManyDrones = Array.from({ length: 51 }, (_, i) => ({
        drone_id: i + 1,
        lat: 42.0 + i * 0.001,
        lon: 23.0 + i * 0.001,
      }))
      const response = await app.inject({
        method: 'POST',
        url: '/drones/voronoi-sectors',
        headers: { authorization: 'Bearer any-token-dev-bypass' },
        payload: { drones: tooManyDrones },
      })
      expect(response.statusCode).toBe(400)
    })

    it('returns 400 for invalid coordinate ranges', async () => {
      delete process.env.API_SERVICE_TOKEN
      const response = await app.inject({
        method: 'POST',
        url: '/drones/voronoi-sectors',
        headers: { authorization: 'Bearer any-token-dev-bypass' },
        payload: {
          drones: [{ drone_id: 1, lat: 999, lon: 23.0 }],
        },
      })
      expect(response.statusCode).toBe(400)
    })
  })
})

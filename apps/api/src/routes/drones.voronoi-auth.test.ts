/**
 * Tests for POST /voronoi-sectors authentication.
 *
 * The endpoint supports two authentication methods:
 *   1. Bridge service-token: Authorization: Bearer <exact service token>
 *   2. Staff JWT: dispatcher/admin via Bearer JWT or cookie
 *
 * Critical requirement: a staff Bearer JWT must NOT be misrouted into the
 * service-token path. The routing must be based on token value matching, not
 * header format.
 *
 * Tests cover (per audit requirements):
 *  - Valid service token
 *  - Invalid service token
 *  - Missing service token (no auth at all)
 *  - Valid dispatcher JWT (Bearer)
 *  - Valid admin JWT (Bearer)
 *  - Invalid JWT
 *  - Regular user JWT (citizen)
 *  - Cookie-based staff authentication
 *  - Malformed Authorization header
 *  - Oversized drone array (> 50)
 *  - Invalid coordinates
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
const JWT_SECRET = 'test-jwt-secret-for-voronoi-tests'

async function createApp() {
  const app = Fastify()
  await app.register(jwt, { secret: JWT_SECRET })
  await app.register(cookie, { secret: JWT_SECRET })
  await app.register(droneRoutes, { prefix: '/drones' })
  await app.ready()
  return app
}

function signJwt(app: ReturnType<typeof Fastify>, role: string, userId = 100) {
  return app.jwt.sign({ id: userId, role, email: `${role}@test.example` })
}

describe('POST /voronoi-sectors — authentication', () => {
  let app: ReturnType<typeof Fastify>
  const originalNodeEnv = process.env.NODE_ENV
  const originalToken = process.env.API_SERVICE_TOKEN

  beforeEach(async () => {
    process.env.NODE_ENV = 'test'
    process.env.API_SERVICE_TOKEN = TEST_SERVICE_TOKEN

    // DB mock: return a matching user for the given role
    query.mockImplementation(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const statement = Array.from(strings).join(' ')
      if (statement.includes('FROM users')) {
        // Return the user that matches the JWT id
        const userId = values[0] as number
        const roleMap: Record<number, string> = {
          1:   'dispatcher',
          2:   'admin',
          3:   'citizen',
          100: 'dispatcher',
          101: 'admin',
          102: 'citizen',
        }
        const role = roleMap[userId] ?? 'citizen'
        return [{ id: userId, email: `${role}@test.example`, role, active: true }]
      }
      return []
    })
    app = await createApp()
  })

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

  const validPayload = {
    drones: [{ drone_id: 1, lat: 42.5, lon: 23.3 }],
  }

  // ── Service token ──────────────────────────────────────────────────────────

  it('allows access with the valid service token', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/drones/voronoi-sectors',
      headers: { authorization: `Bearer ${TEST_SERVICE_TOKEN}` },
      payload: validPayload,
    })
    // 500 is acceptable here because PostGIS is unavailable in unit tests;
    // what we care about is that auth passed (not 401/403).
    expect(res.statusCode).not.toBe(401)
    expect(res.statusCode).not.toBe(403)
  })

  it('rejects an invalid service token with 401', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/drones/voronoi-sectors',
      headers: { authorization: 'Bearer wrong-service-token-value' },
      payload: validPayload,
    })
    // The token is not the service token AND is not a valid JWT → 401
    expect(res.statusCode).toBe(401)
  })

  it('rejects when no authentication is provided (no service token, no JWT, no cookie)', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/drones/voronoi-sectors',
      payload: validPayload,
    })
    expect(res.statusCode).toBe(401)
  })

  // ── Staff JWT — Bearer ─────────────────────────────────────────────────────

  it('allows dispatcher access via Bearer JWT', async () => {
    const token = signJwt(app, 'dispatcher', 100)
    const res = await app.inject({
      method: 'POST',
      url: '/drones/voronoi-sectors',
      headers: { authorization: `Bearer ${token}` },
      payload: validPayload,
    })
    // Auth passed; PostGIS error is expected in unit test environment.
    expect(res.statusCode).not.toBe(401)
    expect(res.statusCode).not.toBe(403)
  })

  it('allows admin access via Bearer JWT', async () => {
    const token = signJwt(app, 'admin', 101)
    const res = await app.inject({
      method: 'POST',
      url: '/drones/voronoi-sectors',
      headers: { authorization: `Bearer ${token}` },
      payload: validPayload,
    })
    expect(res.statusCode).not.toBe(401)
    expect(res.statusCode).not.toBe(403)
  })

  it('rejects an invalid (unsigned/tampered) JWT', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/drones/voronoi-sectors',
      headers: { authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJpZCI6MX0.invalid' },
      payload: validPayload,
    })
    expect(res.statusCode).toBe(401)
  })

  it('rejects a regular (citizen) user JWT with 403', async () => {
    const token = signJwt(app, 'citizen', 102)
    const res = await app.inject({
      method: 'POST',
      url: '/drones/voronoi-sectors',
      headers: { authorization: `Bearer ${token}` },
      payload: validPayload,
    })
    // Citizen has an authenticated identity but is not authorized
    expect(res.statusCode).toBe(403)
  })

  // ── Staff JWT — Cookie ─────────────────────────────────────────────────────

  it('allows dispatcher access via httpOnly cookie', async () => {
    const token = signJwt(app, 'dispatcher', 100)
    const res = await app.inject({
      method: 'POST',
      url: '/drones/voronoi-sectors',
      // Cookie auth also requires CSRF double-submit token for state-changing requests
      headers: { 'x-csrf-token': 'test-csrf' },
      cookies: { access_token: token, 'XSRF-TOKEN': 'test-csrf' },
      payload: validPayload,
    })
    // Auth passed
    expect(res.statusCode).not.toBe(401)
    expect(res.statusCode).not.toBe(403)
  })

  // ── Malformed headers ──────────────────────────────────────────────────────

  it('rejects a malformed Authorization header (no Bearer prefix)', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/drones/voronoi-sectors',
      headers: { authorization: 'Token something' },
      payload: validPayload,
    })
    expect(res.statusCode).toBe(401)
  })

  it('rejects an Authorization header with only "Bearer " and no token', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/drones/voronoi-sectors',
      headers: { authorization: 'Bearer ' },
      payload: validPayload,
    })
    expect(res.statusCode).toBe(401)
  })

  // ── Input validation ───────────────────────────────────────────────────────

  it('rejects drones array exceeding 50 elements with 400', async () => {
    const tooManyDrones = Array.from({ length: 51 }, (_, i) => ({
      drone_id: i + 1,
      lat: 42.0 + i * 0.001,
      lon: 23.0 + i * 0.001,
    }))
    const res = await app.inject({
      method: 'POST',
      url: '/drones/voronoi-sectors',
      headers: { authorization: `Bearer ${TEST_SERVICE_TOKEN}` },
      payload: { drones: tooManyDrones },
    })
    expect(res.statusCode).toBe(400)
  })

  it('rejects invalid latitude (> 90) with 400', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/drones/voronoi-sectors',
      headers: { authorization: `Bearer ${TEST_SERVICE_TOKEN}` },
      payload: {
        drones: [{ drone_id: 1, lat: 999, lon: 23.0 }],
      },
    })
    expect(res.statusCode).toBe(400)
  })

  it('rejects invalid longitude (< -180) with 400', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/drones/voronoi-sectors',
      headers: { authorization: `Bearer ${TEST_SERVICE_TOKEN}` },
      payload: {
        drones: [{ drone_id: 1, lat: 42.5, lon: -999 }],
      },
    })
    expect(res.statusCode).toBe(400)
  })

  // ── Critical: staff Bearer JWT must NOT be treated as service token ────────

  it('staff Bearer JWT must NOT be misrouted to the service-token path', async () => {
    // The service token is set. A staff user authenticates with Bearer JWT.
    // The JWT is NOT the service token, so the bridge path must NOT be taken.
    // requireActiveUser must be called and must authorise the dispatcher.
    const staffToken = signJwt(app, 'dispatcher', 100)

    // Sanity: the JWT and the service token are different strings
    expect(staffToken).not.toBe(TEST_SERVICE_TOKEN)

    const res = await app.inject({
      method: 'POST',
      url: '/drones/voronoi-sectors',
      headers: { authorization: `Bearer ${staffToken}` },
      payload: validPayload,
    })
    // 401/403 would mean the JWT was not validated correctly (e.g. misrouted to
    // service-token path and rejected because the JWT value ≠ service token).
    // 500 is acceptable (no PostGIS in tests).
    expect(res.statusCode).not.toBe(403)
    // The key assertion: auth must have succeeded for a valid dispatcher JWT
    expect(res.statusCode).not.toBe(401)
  })
})

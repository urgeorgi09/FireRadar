import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Fastify from 'fastify'
import cookie from '@fastify/cookie'
import jwt from '@fastify/jwt'

const { query, begin, actor, operator } = vi.hoisted(() => ({
  query: vi.fn(),
  begin: vi.fn(),
  actor: { id: 1, role: 'dispatcher', active: true },
  operator: { verified: false, expiresAt: 0 },
}))
vi.mock('../db/client.js', () => ({
  default: Object.assign(query, { begin, json: (value: unknown) => value }),
}))

import droneRoutes from './drones.js'

describe('drone operation authorization', () => {
  let app: ReturnType<typeof Fastify>

  beforeEach(async () => {
    actor.id = 1
    actor.role = 'dispatcher'
    actor.active = true
    operator.verified = false
    operator.expiresAt = 0
    query.mockImplementation(async (strings: TemplateStringsArray) => {
      const statement = strings.join(' ')
      if (statement.includes('FROM drone_operators')) {
        return operator.verified && operator.expiresAt > Date.now()
          ? [{ user_id: actor.id }]
          : []
      }
      return [{
        id: actor.id,
        email: 'operator@example.test',
        role: actor.role,
        active: actor.active,
      }]
    })
    begin.mockImplementation(async (callback: (tx: (strings: TemplateStringsArray) => Promise<unknown[]>) => unknown) =>
      callback(async strings => {
        const statement = strings.join(' ')
        if (statement.includes('FROM tower_alerts'))
          return [{ id: 1, lat: 42.6, lon: 23.3, status: 'pending' }]
        if (statement.includes('SELECT z.id, z.name, z.zone_type')) return []
        if (statement.includes('FROM drones d')) {
          return [{ id: 4, name: 'Recon 1', base_lat: 42.65, base_lon: 23.28 }]
        }
        if (statement.includes('UPDATE drones SET')) {
          return [{
            id: 4,
            name: 'Recon 1',
            status: 'en_route',
            base_lat: 42.65,
            base_lon: 23.28,
            tower_alert_id: 1,
          }]
        }
        if (statement.includes('INSERT INTO drone_missions')) return [{ id: 9 }]
        return []
      }),
    )
    vi.spyOn(globalThis, 'setInterval').mockReturnValue(0 as unknown as ReturnType<typeof setInterval>)
    app = Fastify()
    await app.register(jwt, { secret: 'test-secret-for-drone-authorization' })
    await app.register(cookie, { secret: 'test-cookie-secret' })
    await app.register(droneRoutes, { prefix: '/drones' })
    await app.ready()
  })

  afterEach(async () => {
    await app.close()
    vi.restoreAllMocks()
    vi.clearAllMocks()
  })

  function headers() {
    const token = app.jwt.sign({ id: actor.id, role: actor.role, email: 'operator@example.test' })
    return {
      authorization: `Bearer ${token}`,
      'x-csrf-token': 'test-csrf',
      cookie: 'XSRF-TOKEN=test-csrf',
    }
  }

  it.each([
    ['missing', false, 0],
    ['unverified', false, Date.now() + 60_000],
    ['expired', true, Date.now() - 60_000],
  ])('rejects a pilot with a %s operator license', async (_label, verified, expiresAt) => {
    actor.role = 'pilot'
    operator.verified = verified
    operator.expiresAt = expiresAt
    const response = await app.inject({
      method: 'POST',
      url: '/drones/dispatch/recon',
      headers: headers(),
      payload: { tower_alert_id: 1 },
    })
    expect(response.statusCode).toBe(403)
  })

  it('rejects a pilot without verification from changing drone status', async () => {
    actor.role = 'pilot'
    const response = await app.inject({
      method: 'PATCH',
      url: '/drones/1/status',
      headers: headers(),
      payload: { status: 'en_route' },
    })
    expect(response.statusCode).toBe(403)
  })

  it.each(['dispatcher', 'admin'])('allows %s dispatch without an operator profile', async role => {
    actor.role = role
    const response = await app.inject({
      method: 'POST',
      url: '/drones/dispatch/recon',
      headers: headers(),
      payload: { tower_alert_id: 1 },
    })
    expect(response.statusCode).toBe(200)
  })

  it('allows a verified pilot with a current license to dispatch', async () => {
    actor.role = 'pilot'
    operator.verified = true
    operator.expiresAt = Date.now() + 60_000
    const response = await app.inject({
      method: 'POST',
      url: '/drones/dispatch/recon',
      headers: headers(),
      payload: { tower_alert_id: 1 },
    })
    expect(response.statusCode).toBe(200)
  })

  it('allows pilot abort without operator verification', async () => {
    actor.role = 'pilot'
    const response = await app.inject({
      method: 'POST',
      url: '/drones/missions/99/abort',
      headers: headers(),
      payload: { reason: 'Safety override requested' },
    })
    expect(response.statusCode).toBe(404)
  })
})

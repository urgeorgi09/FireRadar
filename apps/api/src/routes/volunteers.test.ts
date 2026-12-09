import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Fastify from 'fastify'
import cookie from '@fastify/cookie'
import jwt from '@fastify/jwt'
import rateLimit from '@fastify/rate-limit'

const { query, begin, actor, volunteerVerified, locationInside, mission } = vi.hoisted(() => ({
  query: vi.fn(),
  begin: vi.fn(),
  actor: { id: 8, role: 'volunteer', active: true },
  volunteerVerified: { value: true },
  locationInside: { value: true },
  mission: { id: 12, assigned_to: 8, status: 'assigned' },
}))

vi.mock('../db/client.js', () => ({
  default: Object.assign(query, { begin }),
}))
vi.mock('../services/bulgariaBoundary.js', () => ({
  loadBulgariaBoundaryGeoJSON: () => JSON.stringify({
    type: 'Polygon',
    coordinates: [[[22, 41], [29, 41], [29, 45], [22, 45], [22, 41]]],
  }),
}))

import volunteerRoutes from './volunteers.js'
import { realtimeBus } from '../services/realtimeBus.js'

describe('volunteer routes', () => {
  let app: ReturnType<typeof Fastify>

  beforeEach(async () => {
    actor.id = 8
    actor.role = 'volunteer'
    actor.active = true
    volunteerVerified.value = true
    locationInside.value = true
    mission.id = 12
    mission.assigned_to = 8
    mission.status = 'assigned'
    query.mockImplementation(async (strings: TemplateStringsArray) => {
      const statement = strings.join(' ')
      if (statement.includes('FROM users'))
        return [{ id: actor.id, email: 'user@example.test', role: actor.role, active: actor.active }]
      if (statement.includes('FROM volunteer_profiles'))
        return [{ is_verified: volunteerVerified.value }]
      if (statement.includes('ST_Intersects'))
        return [{ inside: locationInside.value }]
      if (statement.includes('INSERT INTO volunteer_locations'))
        return [{ user_id: actor.id, updated_at: new Date() }]
      return []
    })
    begin.mockImplementation(async (callback: (tx: (strings: TemplateStringsArray) => Promise<unknown[]>) => unknown) =>
      callback(async strings => {
        const statement = strings.join(' ')
        if (statement.includes('FROM volunteer_missions'))
          return [{ ...mission }]
        if (statement.includes('UPDATE volunteer_missions')) {
          return [{ ...mission, status: 'en_route' }]
        }
        return []
      }),
    )
    app = Fastify()
    await app.register(jwt, { secret: 'test-secret-for-volunteer-routes' })
    await app.register(cookie, { secret: 'test-cookie-secret' })
    await app.register(rateLimit, { global: false })
    await app.register(volunteerRoutes, { prefix: '/volunteers' })
    await app.ready()
  })

  afterEach(async () => {
    await app.close()
    vi.clearAllMocks()
  })

  function authHeaders() {
    const token = app.jwt.sign({ id: actor.id, role: actor.role, email: 'user@example.test' })
    return {
      authorization: `Bearer ${token}`,
      'x-csrf-token': 'test-csrf',
      cookie: 'XSRF-TOKEN=test-csrf',
    }
  }

  it('rejects citizen and observer access to volunteer operations', async () => {
    for (const role of ['citizen', 'observer']) {
      actor.role = role
      const response = await app.inject({
        method: 'POST',
        url: '/volunteers/location',
        headers: authHeaders(),
        payload: { lat: 42.6, lon: 23.3 },
      })
      expect(response.statusCode).toBe(403)
    }
  })

  it('rejects an unverified volunteer location update', async () => {
    volunteerVerified.value = false
    const response = await app.inject({
      method: 'POST',
      url: '/volunteers/location',
      headers: authHeaders(),
      payload: { lat: 42.6, lon: 23.3 },
    })
    expect(response.statusCode).toBe(403)
  })

  it('rejects an unverified volunteer mission update', async () => {
    volunteerVerified.value = false
    const response = await app.inject({
      method: 'PATCH',
      url: '/volunteers/missions/12',
      headers: authHeaders(),
      payload: { status: 'en_route' },
    })
    expect(response.statusCode).toBe(403)
  })

  it('rejects an inactive volunteer', async () => {
    actor.active = false
    const response = await app.inject({
      method: 'POST',
      url: '/volunteers/location',
      headers: authHeaders(),
      payload: { lat: 42.6, lon: 23.3 },
    })
    expect(response.statusCode).toBe(401)
  })

  it('rejects volunteer coordinates outside Bulgaria', async () => {
    locationInside.value = false
    const response = await app.inject({
      method: 'POST',
      url: '/volunteers/location',
      headers: authHeaders(),
      payload: { lat: 42.6, lon: 23.3 },
    })
    expect(response.statusCode).toBe(400)
  })

  it('does not publish volunteer positions on the public realtime channel', async () => {
    const publicEvents: unknown[] = []
    const unsubscribe = realtimeBus.subscribe('public', event => publicEvents.push(event))
    const response = await app.inject({
      method: 'POST',
      url: '/volunteers/location',
      headers: authHeaders(),
      payload: { lat: 42.6, lon: 23.3 },
    })
    unsubscribe()

    expect(response.statusCode).toBe(200)
    expect(publicEvents).toEqual([])
  })

  it('rate limits volunteer location updates', async () => {
    let response
    for (let attempt = 0; attempt < 11; attempt++) {
      response = await app.inject({
        method: 'POST',
        url: '/volunteers/location',
        headers: authHeaders(),
        payload: { lat: 42.6, lon: 23.3 },
      })
    }
    expect(response?.statusCode).toBe(429)
  })

  it('rejects a volunteer mission assigned to someone else', async () => {
    mission.assigned_to = 77
    const response = await app.inject({
      method: 'PATCH',
      url: '/volunteers/missions/12',
      headers: authHeaders(),
      payload: { status: 'en_route' },
    })
    expect(response.statusCode).toBe(403)
  })

  it('allows an active verified volunteer to advance their own mission', async () => {
    const response = await app.inject({
      method: 'PATCH',
      url: '/volunteers/missions/12',
      headers: authHeaders(),
      payload: { status: 'en_route' },
    })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({ id: 12, status: 'en_route' })
  })

  it('rejects an invalid volunteer mission transition', async () => {
    mission.status = 'completed'
    const response = await app.inject({
      method: 'PATCH',
      url: '/volunteers/missions/12',
      headers: authHeaders(),
      payload: { status: 'en_route' },
    })
    expect(response.statusCode).toBe(409)
  })
})

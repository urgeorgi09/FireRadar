import { afterEach, describe, expect, it, vi } from 'vitest'
import Fastify from 'fastify'
import cookie from '@fastify/cookie'
import jwt from '@fastify/jwt'
import adminRoutes from './admin.js'
import alertRoutes from './alerts.js'
import droneRoutes from './drones.js'
import sensorRoutes from './sensors.js'
import towerRoutes from './towers.js'
import volunteerRoutes from './volunteers.js'

const { query, activeRole } = vi.hoisted(() => ({
  query: vi.fn(),
  activeRole: { value: 'citizen' },
}))
vi.mock('../db/client.js', () => ({
  default: Object.assign(query, { begin: vi.fn(), json: vi.fn() }),
}))
vi.mock('../services/bulgariaBoundary.js', () => ({
  loadBulgariaBoundaryGeoJSON: () => JSON.stringify({
    type: 'Polygon',
    coordinates: [[[22, 41], [29, 41], [29, 45], [22, 45], [22, 41]]],
  }),
}))

const OPERATIONAL_HTTP_ROUTES = [
  ['GET', '/drones'],
  ['POST', '/drones/missions/1/abort'],
  ['POST', '/drones/dispatch/recon'],
  ['POST', '/drones/dispatch/citizen-alert'],
  ['POST', '/drones/dispatch/citizen-alert/tanker'],
  ['POST', '/drones/dispatch/tanker'],
  ['PATCH', '/drones/1/status'],
  ['GET', '/admin/users'],
  ['PATCH', '/admin/users/2/role'],
  ['PATCH', '/admin/users/2/status'],
  ['PATCH', '/admin/verify/volunteers/2'],
  ['PATCH', '/admin/verify/drone-operators/2'],
  ['GET', '/admin/audit'],
  ['GET', '/admin/stats'],
  ['GET', '/alerts'],
  ['GET', '/alerts/1/cap'],
  ['GET', '/alerts/1/geojson'],
  ['PATCH', '/alerts/1'],
  ['GET', '/towers'],
  ['POST', '/towers/1/alert'],
  ['GET', '/towers/alerts'],
  ['PATCH', '/towers/alerts/1'],
  ['GET', '/sensors/keys'],
  ['POST', '/sensors/keys'],
  ['POST', '/volunteers/location'],
  ['PATCH', '/volunteers/missions/1'],
] as const

describe('citizen and observer operational HTTP access', () => {
  let app: ReturnType<typeof Fastify>

  async function createApp() {
    query.mockImplementation(async () => [{
      id: 8,
      email: 'user@example.test',
      role: activeRole.value,
      active: true,
    }])
    app = Fastify()
    await app.register(jwt, { secret: 'test-secret-for-operational-authorization' })
    await app.register(cookie, { secret: 'test-cookie-secret' })
    await app.register(adminRoutes, { prefix: '/admin' })
    await app.register(alertRoutes, { prefix: '/alerts' })
    await app.register(droneRoutes, { prefix: '/drones' })
    await app.register(sensorRoutes, { prefix: '/sensors' })
    await app.register(towerRoutes, { prefix: '/towers' })
    await app.register(volunteerRoutes, { prefix: '/volunteers' })
    await app.ready()
  }

  afterEach(async () => {
    await app.close()
    vi.clearAllMocks()
    activeRole.value = 'citizen'
  })

  it.each(['citizen', 'observer'])('returns 403 for %s on every operational HTTP route', async role => {
    activeRole.value = role
    await createApp()
    const token = app.jwt.sign({ id: 8, role, email: 'user@example.test' })

    for (const [method, url] of OPERATIONAL_HTTP_ROUTES) {
      const response = await app.inject({
        method,
        url,
        headers: {
          authorization: `Bearer ${token}`,
          'x-csrf-token': 'test-csrf',
          cookie: 'XSRF-TOKEN=test-csrf',
        },
        payload: {},
      })
      expect(response.statusCode, `${role} ${method} ${url}`).toBe(403)
    }
  })
})

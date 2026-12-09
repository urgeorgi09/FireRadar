import { afterEach, describe, expect, it, vi } from 'vitest'
import Fastify from 'fastify'
import jwt from '@fastify/jwt'
import towerRoutes from '../routes/towers.js'
import { requireActiveUser } from './authorization.js'

const { query } = vi.hoisted(() => ({ query: vi.fn() }))
vi.mock('../db/client.js', () => ({ default: query }))

describe('operational route authorization', () => {
  let app: ReturnType<typeof Fastify>

  afterEach(async () => {
    await app.close()
    vi.clearAllMocks()
  })

  async function createApp() {
    app = Fastify()
    await app.register(jwt, { secret: 'test-secret-for-route-tests' })
    await app.register(towerRoutes, { prefix: '/towers' })
    await app.ready()
  }

  it('rejects unauthenticated access to tower positions', async () => {
    query.mockResolvedValue([])
    await createApp()

    const response = await app.inject({ method: 'GET', url: '/towers' })
    expect(response.statusCode).toBe(401)
  })

  it('rejects a citizen token from operational tower data', async () => {
    query.mockResolvedValue([{ id: 1, email: 'citizen@example.test', role: 'citizen', active: true }])
    await createApp()
    const token = app.jwt.sign({ id: 1, role: 'citizen', email: 'citizen@example.test' })

    const response = await app.inject({
      method: 'GET',
      url: '/towers',
      headers: { authorization: `Bearer ${token}` },
    })
    expect(response.statusCode).toBe(403)
  })

  it('rejects a deactivated dispatcher token', async () => {
    query.mockResolvedValue([{ id: 2, email: 'dispatch@example.test', role: 'dispatcher', active: false }])
    await createApp()
    const token = app.jwt.sign({ id: 2, role: 'dispatcher', email: 'dispatch@example.test' })

    const response = await app.inject({
      method: 'GET',
      url: '/towers/alerts',
      headers: { authorization: `Bearer ${token}` },
    })
    expect(response.statusCode).toBe(401)
  })
})

describe('CSRF double-submit protection', () => {
  let app: ReturnType<typeof Fastify>

  afterEach(async () => {
    await app.close()
    vi.clearAllMocks()
  })

  async function createApp() {
    const { default: cookie } = await import('@fastify/cookie')
    app = Fastify()
    await app.register(jwt, { secret: 'test-secret-for-csrf-tests' })
    await app.register(cookie, { secret: 'csrf-cookie-secret' })
    await app.register(towerRoutes, { prefix: '/towers' })
    app.post('/csrf-test', { preHandler: requireActiveUser(['dispatcher']) }, async () => ({ ok: true }))
    await app.ready()
  }

  it('rejects cookie-authenticated POST without CSRF with 403', async () => {
    query.mockResolvedValueOnce([{ id: 3, email: 'disp@test.com', role: 'dispatcher', active: true }])
    await createApp()
    const token = app.jwt.sign({ id: 3, role: 'dispatcher', email: 'disp@test.com' })

    const res = await app.inject({
      method: 'POST',
      url: '/csrf-test',
      cookies: { access_token: token },
    })
    expect(res.statusCode).toBe(403)
  })

  it('allows a valid Bearer-authenticated POST without CSRF', async () => {
    query.mockResolvedValueOnce([{ id: 3, email: 'disp@test.com', role: 'dispatcher', active: true }])
    await createApp()
    const token = app.jwt.sign({ id: 3, role: 'dispatcher', email: 'disp@test.com' })

    const res = await app.inject({
      method: 'POST',
      url: '/csrf-test',
      headers: { authorization: `Bearer ${token}` },
    })
    expect(res.statusCode).toBe(200)
  })

  it('keeps cookie priority when an invalid Bearer is also present', async () => {
    query.mockResolvedValueOnce([{ id: 3, email: 'disp@test.com', role: 'dispatcher', active: true }])
    await createApp()
    const token = app.jwt.sign({ id: 3, role: 'dispatcher', email: 'disp@test.com' })

    const res = await app.inject({
      method: 'POST',
      url: '/csrf-test',
      headers: { authorization: 'Bearer invalid-token' },
      cookies: { access_token: token },
    })
    expect(res.statusCode).toBe(403)
  })

  it('allows PATCH when X-CSRF-Token matches XSRF-TOKEN cookie', async () => {
    // Два query mock-а: 1) за requireActiveUser, 2) за SELECT tower_alert
    query
      .mockResolvedValueOnce([{ id: 3, email: 'disp@test.com', role: 'dispatcher', active: true }])
      .mockResolvedValueOnce([])  // simulate no alert found — 404 OK за CSRF теста

    await createApp()
    const token = app.jwt.sign({ id: 3, role: 'dispatcher', email: 'disp@test.com' })
    const csrfValue = 'test-csrf-token-abc123'

    const res = await app.inject({
      method: 'PATCH',
      url: '/towers/alerts/1',
      headers: { 'x-csrf-token': csrfValue },
      cookies: { access_token: token, 'XSRF-TOKEN': csrfValue },
      payload: { status: 'confirmed' },
    })
    // 403 ако CSRF блокира, 400/404 ако CSRF премине
    expect(res.statusCode).not.toBe(403)
  })
})

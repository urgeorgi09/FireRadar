import { afterEach, describe, expect, it, vi } from 'vitest'
import Fastify from 'fastify'
import cookie from '@fastify/cookie'
import jwt from '@fastify/jwt'
import rateLimit from '@fastify/rate-limit'
import websocket from '@fastify/websocket'
import realtimeRoutes from './realtime.js'
import { REALTIME_REAUTH_CLOSE_CODE } from '@fireradar/shared'
import { realtimeBus } from '../services/realtimeBus.js'

const { query, activeRole, active } = vi.hoisted(() => ({
  query: vi.fn(),
  activeRole: { value: 'dispatcher' },
  active: { value: true },
}))
vi.mock('../db/client.js', () => ({ default: query }))

const ORIGIN = 'https://fireradar.example'

describe('realtime websocket routes', () => {
  let app: ReturnType<typeof Fastify>

  async function createApp(options: { trustProxy?: string[] } = {}) {
    query.mockImplementation(async () => [{
      id: 8,
      email: 'user@example.test',
      role: activeRole.value,
      active: active.value,
    }])
    app = Fastify({ trustProxy: options.trustProxy })
    await app.register(rateLimit, { global: false })
    await app.register(cookie, { secret: 'test-cookie-secret' })
    await app.register(jwt, { secret: 'test-jwt-secret' })
    await app.register(websocket, { options: { maxPayload: 4 * 1024 } })
    await app.register(realtimeRoutes, { allowedOrigins: [ORIGIN] })
    await app.ready()
  }

  afterEach(async () => {
    await app.close()
    vi.clearAllMocks()
    activeRole.value = 'dispatcher'
    active.value = true
  })

  it('rejects unauthenticated operations connections before upgrade', async () => {
    await createApp()
    await expect(app.injectWS('/ws/ops', { headers: { origin: ORIGIN } })).rejects.toBeDefined()
    expect(query).not.toHaveBeenCalled()
  })

  it.each(['citizen', 'observer'])('rejects the %s role from operations', async role => {
    activeRole.value = role
    await createApp()
    const token = app.jwt.sign({ id: 8, role }, { expiresIn: '15m' })
    await expect(app.injectWS('/ws/ops', {
      headers: { origin: ORIGIN, authorization: `Bearer ${token}` },
    })).rejects.toBeDefined()
  })

  it('rejects an inactive operations user', async () => {
    active.value = false
    await createApp()
    const token = app.jwt.sign({ id: 8, role: 'dispatcher' }, { expiresIn: '15m' })
    await expect(app.injectWS('/ws/ops', {
      headers: { origin: ORIGIN, authorization: `Bearer ${token}` },
    })).rejects.toBeDefined()
  })

  it.each(['pilot', 'volunteer'])('allows an active %s user in operations', async role => {
    activeRole.value = role
    await createApp()
    const token = app.jwt.sign({ id: 8, role }, { expiresIn: '15m' })
    const socket = await app.injectWS('/ws/ops', {
      headers: { origin: ORIGIN, authorization: `Bearer ${token}` },
    })
    socket.close()
  })

  it('accepts a cookie or Bearer JWT for an active operations user', async () => {
    await createApp()
    const token = app.jwt.sign({ id: 8, role: 'dispatcher' }, { expiresIn: '15m' })
    const bearer = await app.injectWS('/ws/ops', {
      headers: { origin: ORIGIN, authorization: `Bearer ${token}` },
    })
    const cookieSocket = await app.injectWS('/ws/ops', {
      headers: { origin: ORIGIN, cookie: `access_token=${token}` },
    })
    bearer.close()
    cookieSocket.close()
  })

  it('rejects origins outside the configured CORS allowlist', async () => {
    await createApp()
    await expect(app.injectWS('/ws/public', {
      headers: { origin: 'https://attacker.example' },
    })).rejects.toBeDefined()
  })

  it.each([
    ['missing', undefined],
    ['unapproved', 'https://attacker.example'],
  ] as const)('rejects cookie-authenticated operations connections with a %s Origin', async (_label, origin) => {
    await createApp()
    const token = app.jwt.sign({ id: 8, role: 'dispatcher' }, { expiresIn: '15m' })
    const headers: Record<string, string> = { cookie: `access_token=${token}` }
    if (origin) headers.origin = origin

    await expect(app.injectWS('/ws/ops', { headers })).rejects.toBeDefined()
    expect(query).not.toHaveBeenCalled()
  })

  it('uses the forwarded client IP when the connecting proxy is trusted', async () => {
    await createApp({ trustProxy: ['127.0.0.1'] })
    const sockets = await Promise.all(
      Array.from({ length: 5 }, () => app.injectWS('/ws/public', {
        socket: { remoteAddress: '127.0.0.1' },
        headers: { origin: ORIGIN, 'x-forwarded-for': '198.51.100.10' },
      })),
    )
    const additionalClient = await app.injectWS('/ws/public', {
      socket: { remoteAddress: '127.0.0.1' },
      headers: { origin: ORIGIN, 'x-forwarded-for': '198.51.100.11' },
    })
    await new Promise(resolve => setTimeout(resolve, 25))

    expect(additionalClient.readyState).toBe(additionalClient.OPEN)
    const closed = Promise.all([...sockets, additionalClient].map(socket =>
      new Promise<void>(resolve => {
        socket.once('close', () => resolve())
        socket.close()
      }),
    ))
    await closed
  })

  it('sends public events but never operations events to the public channel', async () => {
    await createApp()
    const socket = await app.injectWS('/ws/public', { headers: { origin: ORIGIN } })
    expect(app.websocketServer.clients.size).toBe(1)
    const incoming = new Promise<unknown>(resolve => {
      socket.once('message', (data: Buffer) => resolve(JSON.parse(data.toString())))
    })

    realtimeBus.publish('ops', {
      type: 'drone.position.updated',
      id: 41,
      lat: 42.6,
      lon: 23.3,
    })
    const publicEvent = {
      type: 'risk.cell.updated' as const,
      cellId: 7,
      riskLevel: 'high' as const,
      riskScore: 0.8,
      updatedAt: new Date().toISOString(),
    }
    realtimeBus.publish('public', publicEvent)

    const received = await Promise.race([
      incoming,
      new Promise(resolve => setTimeout(() => resolve('no message'), 100)),
    ])
    expect(received).toEqual(publicEvent)
    socket.close()
  })

  it('closes operations connections when the access JWT expires', async () => {
    await createApp()
    const token = app.jwt.sign({ id: 8, role: 'dispatcher' }, { expiresIn: '1s' })
    const socket = await app.injectWS('/ws/ops', {
      headers: { origin: ORIGIN, authorization: `Bearer ${token}` },
    })
    const closed = new Promise<{ code: number; reason: string }>(resolve => {
      socket.once('close', (code: number, reason: Buffer) => resolve({ code, reason: reason.toString() }))
    })

    await expect(closed).resolves.toMatchObject({
      code: REALTIME_REAUTH_CLOSE_CODE,
      reason: 'JWT expired; reauthenticate',
    })
  })
})

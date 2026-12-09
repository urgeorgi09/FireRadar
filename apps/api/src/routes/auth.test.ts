/**
 * Тестове за auth маршрутите с httpOnly бисквитки + CSRF.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Fastify from 'fastify'
import jwt from '@fastify/jwt'
import cookie from '@fastify/cookie'
import rateLimit from '@fastify/rate-limit'
import authRoutes from './auth.js'

const { query } = vi.hoisted(() => ({ query: vi.fn() }))
vi.mock('../db/client.js', () => ({ default: query }))
vi.mock('bcrypt', () => ({
  default: {
    hash:    vi.fn().mockResolvedValue('hashed'),
    compare: vi.fn().mockResolvedValue(true),
  },
}))

/** Парсира Set-Cookie хедър и връща стойностите. */
function parseCookies(headers: Record<string, string | string[]>): Map<string, string> {
  const raw = headers['set-cookie']
  const list: string[] = Array.isArray(raw) ? raw : raw ? [raw] : []
  const map = new Map<string, string>()
  for (const entry of list) {
    const name = entry.split('=')[0]
    map.set(name.trim(), entry)
  }
  return map
}

describe('authentication routes — httpOnly cookies + CSRF', () => {
  let app: ReturnType<typeof Fastify>

  beforeEach(async () => {
    query.mockResolvedValue([])
    app = Fastify()
    await app.register(rateLimit, { global: false })
    await app.register(cookie, { secret: 'test-cookie-secret' })
    await app.register(jwt, { secret: 'test-secret-for-auth-tests' })
    await app.register(authRoutes, { prefix: '/auth' })
    await app.ready()
  })

  afterEach(async () => {
    await app.close()
    vi.clearAllMocks()
  })

  // ── Login ─────────────────────────────────────────────────────────────────

  it('returns 401 for a login with an unknown account', async () => {
    const res = await app.inject({
      method: 'POST', url: '/auth/login',
      payload: { email: 'missing@example.test', password: 'a-long-test-password' },
    })
    expect(res.statusCode).toBe(401)
  })

  it('returns 429 after the login rate limit is reached', async () => {
    let res
    for (let i = 0; i < 11; i++) {
      res = await app.inject({
        method: 'POST', url: '/auth/login',
        payload: { email: 'missing@example.test', password: 'a-long-test-password' },
      })
    }
    expect(res?.statusCode).toBe(429)
  })

  it('sets httpOnly Set-Cookie headers on successful login', async () => {
    query.mockResolvedValueOnce([{
      id: 1, email: 'dispatcher@test.com', password: 'hashed',
      role: 'dispatcher', active: true,
    }])

    const res = await app.inject({
      method: 'POST', url: '/auth/login',
      payload: { email: 'dispatcher@test.com', password: 'correct-pass' },
    })

    expect(res.statusCode).toBe(200)
    const cookies = parseCookies(res.headers as any)

    // access_token трябва да е httpOnly
    const accessCookie = cookies.get('access_token') ?? ''
    expect(accessCookie).toContain('HttpOnly')
    expect(accessCookie.toLowerCase()).toContain('samesite=lax')

    // refresh_token трябва да е httpOnly
    const refreshCookie = cookies.get('refresh_token') ?? ''
    expect(refreshCookie).toContain('HttpOnly')
    expect(refreshCookie.toLowerCase()).toContain('samesite=lax')

    // XSRF-TOKEN НЕ трябва да е httpOnly (JS трябва да го прочете)
    const csrfCookie = cookies.get('XSRF-TOKEN') ?? ''
    expect(csrfCookie).not.toContain('HttpOnly')
    expect(csrfCookie.toLowerCase()).toContain('samesite=strict')
  })

  it('returns mobile tokens as JSON without setting cookies', async () => {
    query.mockResolvedValueOnce([{
      id: 1, email: 'mobile@test.com', password: 'hashed',
      role: 'dispatcher', active: true,
    }])

    const res = await app.inject({
      method: 'POST', url: '/auth/login',
      headers: { 'x-client-type': 'mobile' },
      payload: { email: 'mobile@test.com', password: 'correct-pass' },
    })

    expect(res.statusCode).toBe(200)
    expect(res.headers['set-cookie']).toBeUndefined()
    const body = res.json()
    expect(body.access).toEqual(expect.any(String))
    expect(body.refresh).toEqual(expect.any(String))
    expect(body.role).toBe('dispatcher')
    expect(body.email).toBe('mobile@test.com')
  })

  it('response body contains role and email but NOT a token field', async () => {
    query.mockResolvedValueOnce([{
      id: 1, email: 'admin@test.com', password: 'hashed',
      role: 'admin', active: true,
    }])

    const res = await app.inject({
      method: 'POST', url: '/auth/login',
      payload: { email: 'admin@test.com', password: 'correct-pass' },
    })

    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.role).toBe('admin')
    expect(body.email).toBe('admin@test.com')
    expect(body.token).toBeUndefined()   // токенът НЕ е в тялото
  })

  it('rejects citizen accounts at login', async () => {
    query.mockResolvedValueOnce([{
      id: 2, email: 'citizen@test.com', password: 'hashed',
      role: 'citizen', active: true,
    }])

    const res = await app.inject({
      method: 'POST', url: '/auth/login',
      payload: { email: 'citizen@test.com', password: 'correct-pass' },
    })

    expect(res.statusCode).toBe(401)
  })

  // ── Logout ────────────────────────────────────────────────────────────────

  it('clears all auth cookies on logout', async () => {
    const res = await app.inject({ method: 'POST', url: '/auth/logout' })

    expect(res.statusCode).toBe(200)
    const raw = res.headers['set-cookie']
    const list: string[] = Array.isArray(raw) ? raw : raw ? [raw] : []

    // И трите бисквитки трябва да са изчистени (Max-Age=0 или Expires в миналото)
    const names = ['access_token', 'refresh_token', 'XSRF-TOKEN']
    for (const name of names) {
      const found = list.some(c =>
        c.startsWith(`${name}=`) &&
        (c.includes('Max-Age=0') || c.includes('Expires=Thu, 01 Jan 1970'))
      )
      expect(found, `${name} should be cleared`).toBe(true)
    }
  })

  // ── /me ──────────────────────────────────────────────────────────────────

  it('returns 401 from /me when no cookie is present', async () => {
    const res = await app.inject({ method: 'GET', url: '/auth/me' })
    expect(res.statusCode).toBe(401)
  })

  it('returns user data from /me with a valid access_token cookie', async () => {
    // Издаваме токен директно
    const token = app.jwt.sign({ id: 42, role: 'dispatcher', email: 'disp@test.com' })
    query.mockResolvedValueOnce([{ id: 42, email: 'disp@test.com', role: 'dispatcher', active: true }])

    const res = await app.inject({
      method: 'GET', url: '/auth/me',
      cookies: { access_token: token },
    })

    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.role).toBe('dispatcher')
    expect(body.id).toBe(42)
  })

  // ── Refresh ───────────────────────────────────────────────────────────────

  it('returns 401 from /refresh when no refresh_token cookie is present', async () => {
    const res = await app.inject({ method: 'POST', url: '/auth/refresh' })
    expect(res.statusCode).toBe(401)
  })

  it('issues new cookies from /refresh with a valid refresh_token', async () => {
    const refreshToken = app.jwt.sign({ id: 1, type: 'refresh' }, { expiresIn: '7d' })
    query.mockResolvedValueOnce([{ id: 1, email: 'adm@test.com', role: 'admin', active: true }])

    const res = await app.inject({
      method: 'POST', url: '/auth/refresh',
      cookies: { refresh_token: refreshToken },
    })

    expect(res.statusCode).toBe(200)
    const cookies = parseCookies(res.headers as any)
    expect(cookies.has('access_token')).toBe(true)
    expect(cookies.has('XSRF-TOKEN')).toBe(true)
  })

  it('returns refreshed mobile tokens as JSON without setting cookies', async () => {
    const refreshToken = app.jwt.sign({ id: 1, type: 'refresh' }, { expiresIn: '7d' })
    query.mockResolvedValueOnce([{ id: 1, email: 'mobile@test.com', role: 'admin', active: true }])

    const res = await app.inject({
      method: 'POST', url: '/auth/refresh',
      headers: { 'x-client-type': 'mobile' },
      payload: { refresh: refreshToken },
    })

    expect(res.statusCode).toBe(200)
    expect(res.headers['set-cookie']).toBeUndefined()
    const body = res.json()
    expect(body.access).toEqual(expect.any(String))
    expect(body.refresh).toEqual(expect.any(String))
    expect(body.role).toBe('admin')
    expect(body.email).toBe('mobile@test.com')
  })

  it('rejects /refresh with a non-refresh typed token', async () => {
    // Подаваме access токен (без type: 'refresh') като refresh_token
    const wrongToken = app.jwt.sign({ id: 1, role: 'admin' })

    const res = await app.inject({
      method: 'POST', url: '/auth/refresh',
      cookies: { refresh_token: wrongToken },
    })

    expect(res.statusCode).toBe(401)
  })
})

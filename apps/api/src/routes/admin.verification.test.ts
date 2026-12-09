import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Fastify from 'fastify'
import cookie from '@fastify/cookie'
import jwt from '@fastify/jwt'

const { query, begin, actor, verificationState, txStatements } = vi.hoisted(() => ({
  query: vi.fn(),
  begin: vi.fn(),
  actor: { id: 1, role: 'admin', active: true },
  verificationState: { volunteers: true, operators: true },
  txStatements: [] as string[],
}))
vi.mock('../db/client.js', () => ({
  default: Object.assign(query, { begin, json: (value: unknown) => value }),
}))

import adminRoutes from './admin.js'
import droneRoutes from './drones.js'

describe('admin verification routes', () => {
  let app: ReturnType<typeof Fastify>

  beforeEach(async () => {
    actor.id = 1
    actor.role = 'admin'
    actor.active = true
    verificationState.volunteers = false
    verificationState.operators = false
    txStatements.length = 0
    query.mockImplementation(async (strings: TemplateStringsArray) => {
      const statement = strings.join(' ')
      if (statement.includes('FROM drone_operators'))
        return verificationState.operators ? [{ user_id: 9 }] : []
      return [{
        id: actor.id,
        email: 'admin@example.test',
        role: actor.role,
        active: actor.active,
      }]
    })
    begin.mockImplementation(async (callback: (tx: (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown[]>) => unknown) =>
      callback(async (strings, ...values) => {
        const statement = strings.join(' ')
        txStatements.push(statement)
        if (statement.includes('UPDATE volunteer_profiles')) {
          verificationState.volunteers = values[0] === true
          return [{ user_id: 8, is_verified: verificationState.volunteers }]
        }
        if (statement.includes('UPDATE drone_operators')) {
          verificationState.operators = values[0] === true
          return [{ user_id: 9, is_verified: verificationState.operators }]
        }
        return []
      }),
    )
    app = Fastify()
    await app.register(jwt, { secret: 'test-secret-for-admin-verification' })
    await app.register(cookie, { secret: 'test-cookie-secret' })
    await app.register(adminRoutes, { prefix: '/admin' })
    await app.register(droneRoutes, { prefix: '/drones' })
    await app.ready()
  })

  afterEach(async () => {
    await app.close()
    vi.clearAllMocks()
  })

  function authHeaders() {
    const token = app.jwt.sign({ id: actor.id, role: actor.role, email: 'admin@example.test' })
    return {
      authorization: `Bearer ${token}`,
      'x-csrf-token': 'test-csrf',
      cookie: 'XSRF-TOKEN=test-csrf',
    }
  }

  it.each(['citizen', 'observer', 'dispatcher'])('rejects %s from verification management', async role => {
    actor.role = role
    const response = await app.inject({
      method: 'PATCH',
      url: '/admin/verify/volunteers/8',
      headers: authHeaders(),
      payload: { is_verified: true },
    })
    expect(response.statusCode).toBe(403)
  })

  it('writes volunteer verification and its audit record in one transaction', async () => {
    const response = await app.inject({
      method: 'PATCH',
      url: '/admin/verify/volunteers/8',
      headers: authHeaders(),
      payload: { is_verified: true },
    })

    expect(response.statusCode).toBe(200)
    expect(verificationState.volunteers).toBe(true)
    expect(txStatements.some(statement => statement.includes('UPDATE volunteer_profiles'))).toBe(true)
    expect(txStatements.some(statement => statement.includes('INSERT INTO audit_log'))).toBe(true)
  })

  it('audits drone-operator verification in the same transaction', async () => {
    const response = await app.inject({
      method: 'PATCH',
      url: '/admin/verify/drone-operators/9',
      headers: authHeaders(),
      payload: { is_verified: true },
    })

    expect(response.statusCode).toBe(200)
    expect(verificationState.operators).toBe(true)
    expect(txStatements.some(statement => statement.includes('UPDATE drone_operators'))).toBe(true)
    expect(txStatements.some(statement => statement.includes('INSERT INTO audit_log'))).toBe(true)
  })

  it('revocation removes pilot access to manual drone control', async () => {
    verificationState.operators = true
    const response = await app.inject({
      method: 'PATCH',
      url: '/admin/verify/drone-operators/9',
      headers: authHeaders(),
      payload: { is_verified: false },
    })

    expect(response.statusCode).toBe(200)
    expect(verificationState.operators).toBe(false)
    actor.id = 9
    actor.role = 'pilot'
    const token = app.jwt.sign({ id: actor.id, role: actor.role, email: 'pilot@example.test' })
    const dispatch = await app.inject({
      method: 'POST',
      url: '/drones/dispatch/recon',
      headers: {
        authorization: `Bearer ${token}`,
        'x-csrf-token': 'test-csrf',
        cookie: 'XSRF-TOKEN=test-csrf',
      },
      payload: { tower_alert_id: 1 },
    })
    expect(dispatch.statusCode).toBe(403)
  })
})

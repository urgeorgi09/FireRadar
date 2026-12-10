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

// ── Помощни типове за mock данни ─────────────────────────────────────────────

interface MockVolunteer {
  user_id: number
  email: string
  formation_name: string
  zzb_certificate_no: string
  is_verified: boolean
  verified_at: string | null
}

interface MockOperator {
  user_id: number
  email: string
  gva_operator_id: string
  pilot_license_cat: string
  license_expires_at: string | null
  is_verified: boolean
}

const MOCK_VOLUNTEER: MockVolunteer = {
  user_id: 8,
  email: 'volunteer@example.test',
  formation_name: 'Отряд Витоша',
  zzb_certificate_no: 'ZZB-001',
  is_verified: false,
  verified_at: null,
}

const MOCK_OPERATOR: MockOperator = {
  user_id: 9,
  email: 'pilot@example.test',
  gva_operator_id: 'GVA-001',
  pilot_license_cat: 'A1/A3',
  license_expires_at: null,
  is_verified: false,
}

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

  function authHeaders(overrideRole?: string) {
    const role = overrideRole ?? actor.role
    const token = app.jwt.sign({ id: actor.id, role, email: 'admin@example.test' })
    return {
      authorization: `Bearer ${token}`,
      'x-csrf-token': 'test-csrf',
      cookie: 'XSRF-TOKEN=test-csrf',
    }
  }

  // ── Съществуващи тестове ──────────────────────────────────────────────────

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

  // ── GET /admin/pending-verifications ──────────────────────────────────────

  describe('GET /admin/pending-verifications', () => {
    beforeEach(() => {
      // Мокваме query да връща реалистични данни за pending-verifications и stats
      query.mockImplementation(async (strings: TemplateStringsArray) => {
        const statement = strings.join(' ')
        // Auth hook — търси потребителя по id
        if (statement.includes('FROM users') && !statement.includes('volunteer_profiles') && !statement.includes('drone_operators'))
          return [{ id: actor.id, email: 'admin@example.test', role: actor.role, active: actor.active }]
        // pending-verifications: volunteers
        if (statement.includes('FROM volunteer_profiles'))
          return [MOCK_VOLUNTEER]
        // pending-verifications: operators
        if (statement.includes('FROM drone_operators'))
          return [MOCK_OPERATOR]
        // stats
        if (statement.includes('total_users'))
          return [{ total_users: 5, citizens: 3, dispatchers: 1, total_cells: 1358, total_forecasts: 100, total_alerts: 10, confirmed_alerts: 3, tower_alerts: 2, active_drones: 1, last_forecast_at: null, push_subscribers: 0, pending_volunteers: 1, pending_operators: 1 }]
        return []
      })
    })

    it.each(['citizen', 'dispatcher', 'pilot', 'volunteer'])('rejects %s with 403', async role => {
      actor.role = role
      const res = await app.inject({ method: 'GET', url: '/admin/pending-verifications', headers: authHeaders() })
      expect(res.statusCode).toBe(403)
    })

    it('anonymous request returns 401', async () => {
      const res = await app.inject({ method: 'GET', url: '/admin/pending-verifications' })
      expect(res.statusCode).toBe(401)
    })

    it('admin receives volunteers and operators arrays', async () => {
      const res = await app.inject({ method: 'GET', url: '/admin/pending-verifications', headers: authHeaders() })
      expect(res.statusCode).toBe(200)
      const body = res.json() as { volunteers: MockVolunteer[]; operators: MockOperator[] }
      expect(body).toHaveProperty('volunteers')
      expect(body).toHaveProperty('operators')
    })

    it('response contains zzb_certificate_no and gva_operator_id for admin', async () => {
      const res = await app.inject({ method: 'GET', url: '/admin/pending-verifications', headers: authHeaders() })
      const body = res.json() as { volunteers: MockVolunteer[]; operators: MockOperator[] }
      expect(body.volunteers[0]).toHaveProperty('zzb_certificate_no')
      expect(body.operators[0]).toHaveProperty('gva_operator_id')
    })

    it('default (no ?status) returns same as ?status=pending', async () => {
      const [resDefault, resPending] = await Promise.all([
        app.inject({ method: 'GET', url: '/admin/pending-verifications', headers: authHeaders() }),
        app.inject({ method: 'GET', url: '/admin/pending-verifications?status=pending', headers: authHeaders() }),
      ])
      expect(resDefault.statusCode).toBe(200)
      expect(resPending.statusCode).toBe(200)
      expect(resDefault.json()).toEqual(resPending.json())
    })

    it('?status=verified returns 200', async () => {
      const res = await app.inject({ method: 'GET', url: '/admin/pending-verifications?status=verified', headers: authHeaders() })
      expect(res.statusCode).toBe(200)
      expect(res.json()).toHaveProperty('volunteers')
    })

    it('?status=all returns 200', async () => {
      const res = await app.inject({ method: 'GET', url: '/admin/pending-verifications?status=all', headers: authHeaders() })
      expect(res.statusCode).toBe(200)
    })

    it('invalid ?status returns 400', async () => {
      const res = await app.inject({ method: 'GET', url: '/admin/pending-verifications?status=unknown', headers: authHeaders() })
      expect(res.statusCode).toBe(400)
    })
  })

  // ── GET /admin/stats ──────────────────────────────────────────────────────

  describe('GET /admin/stats', () => {
    beforeEach(() => {
      query.mockImplementation(async (strings: TemplateStringsArray) => {
        const statement = strings.join(' ')
        if (statement.includes('FROM users') && !statement.includes('volunteer_profiles') && !statement.includes('drone_operators'))
          return [{ id: actor.id, email: 'admin@example.test', role: actor.role, active: actor.active }]
        if (statement.includes('total_users'))
          return [{ total_users: 5, citizens: 3, dispatchers: 1, total_cells: 1358, total_forecasts: 100, total_alerts: 10, confirmed_alerts: 3, tower_alerts: 2, active_drones: 1, last_forecast_at: null, push_subscribers: 0, pending_volunteers: 1, pending_operators: 1 }]
        return []
      })
    })

    it.each(['citizen', 'dispatcher', 'pilot', 'volunteer'])('rejects %s with 403', async role => {
      actor.role = role
      const res = await app.inject({ method: 'GET', url: '/admin/stats', headers: authHeaders() })
      expect(res.statusCode).toBe(403)
    })

    it('anonymous request returns 401', async () => {
      const res = await app.inject({ method: 'GET', url: '/admin/stats' })
      expect(res.statusCode).toBe(401)
    })

    it('admin receives all expected stat fields', async () => {
      const res = await app.inject({ method: 'GET', url: '/admin/stats', headers: authHeaders() })
      expect(res.statusCode).toBe(200)
      const body = res.json()
      for (const field of ['total_users', 'citizens', 'dispatchers', 'total_cells', 'total_forecasts', 'total_alerts', 'confirmed_alerts', 'tower_alerts', 'active_drones', 'push_subscribers', 'pending_volunteers', 'pending_operators']) {
        expect(body).toHaveProperty(field)
      }
    })

    it('push_subscribers is present and numeric', async () => {
      const res = await app.inject({ method: 'GET', url: '/admin/stats', headers: authHeaders() })
      const body = res.json()
      expect(typeof body.push_subscribers === 'number' || body.push_subscribers === null).toBe(true)
    })
  })

  // ── DELETE /admin/airspace/:id ────────────────────────────────────────────

  describe('DELETE /admin/airspace/:id', () => {
    // Симулираме съществуваща зона в базата
    let zoneExists = true

    beforeEach(() => {
      zoneExists = true
      txStatements.length = 0
      query.mockImplementation(async (strings: TemplateStringsArray) => {
        const statement = strings.join(' ')
        if (statement.includes('FROM users') && !statement.includes('airspace'))
          return [{ id: actor.id, email: 'admin@example.test', role: actor.role, active: actor.active }]
        return []
      })
      begin.mockImplementation(async (callback: (tx: (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown[]>) => unknown) =>
        callback(async (strings) => {
          const statement = strings.join(' ')
          txStatements.push(statement)
          if (statement.includes('DELETE FROM airspace_zones')) {
            if (!zoneExists) return []
            zoneExists = false
            return [{ id: 42, name: 'E2E-NOTAM-test', zone_type: 'NOTAM_ACTIVE' }]
          }
          if (statement.includes('INSERT INTO audit_log')) return []
          return []
        }),
      )
    })

    it.each(['citizen', 'dispatcher', 'pilot', 'volunteer'])('rejects %s with 403', async role => {
      actor.role = role
      const res = await app.inject({
        method: 'DELETE',
        url: '/admin/airspace/42',
        headers: authHeaders(),
      })
      expect(res.statusCode).toBe(403)
    })

    it('anonymous request returns 401', async () => {
      const res = await app.inject({ method: 'DELETE', url: '/admin/airspace/42' })
      expect(res.statusCode).toBe(401)
    })

    it('non-integer id returns 400', async () => {
      const res = await app.inject({
        method: 'DELETE',
        url: '/admin/airspace/abc',
        headers: authHeaders(),
      })
      expect(res.statusCode).toBe(400)
    })

    it('zero id returns 400', async () => {
      const res = await app.inject({
        method: 'DELETE',
        url: '/admin/airspace/0',
        headers: authHeaders(),
      })
      expect(res.statusCode).toBe(400)
    })

    it('admin deletes existing zone — returns 200 with deleted zone', async () => {
      const res = await app.inject({
        method: 'DELETE',
        url: '/admin/airspace/42',
        headers: authHeaders(),
      })
      expect(res.statusCode).toBe(200)
      const body = res.json() as { id: number; name: string }
      expect(body.id).toBe(42)
      expect(body.name).toBe('E2E-NOTAM-test')
    })

    it('audit record is written in the same transaction', async () => {
      await app.inject({
        method: 'DELETE',
        url: '/admin/airspace/42',
        headers: authHeaders(),
      })
      expect(txStatements.some(s => s.includes('DELETE FROM airspace_zones'))).toBe(true)
      expect(txStatements.some(s => s.includes('INSERT INTO audit_log'))).toBe(true)
    })

    it('deleting non-existent zone returns 404', async () => {
      zoneExists = false
      const res = await app.inject({
        method: 'DELETE',
        url: '/admin/airspace/42',
        headers: authHeaders(),
      })
      expect(res.statusCode).toBe(404)
    })

    it('second delete of same zone returns 404 (idempotency)', async () => {
      await app.inject({ method: 'DELETE', url: '/admin/airspace/42', headers: authHeaders() })
      // zoneExists е вече false след първото изтриване
      const res = await app.inject({
        method: 'DELETE',
        url: '/admin/airspace/42',
        headers: authHeaders(),
      })
      expect(res.statusCode).toBe(404)
    })

    it('deleted zone no longer blocks dispatch (checkDispatchAirspace skips it)', async () => {
      // Изтриваме зоната
      const del = await app.inject({
        method: 'DELETE',
        url: '/admin/airspace/42',
        headers: authHeaders(),
      })
      expect(del.statusCode).toBe(200)

      // Симулираме dispatch — query за airspace_zones вече не връща нищо
      query.mockImplementation(async (strings: TemplateStringsArray) => {
        const statement = strings.join(' ')
        if (statement.includes('FROM users'))
          return [{ id: actor.id, email: 'admin@example.test', role: actor.role, active: actor.active }]
        // airspace_zones — зоната е изтрита, не блокира
        if (statement.includes('FROM airspace_zones')) return []
        // tower_alerts
        if (statement.includes('FROM tower_alerts')) return [{ id: 1, lat: 42.655, lon: 23.285, status: 'pending' }]
        // idle recon drone
        if (statement.includes("type = 'recon'")) return [{ id: 1, name: 'Дрон 1', base_lat: 42.6, base_lon: 23.2 }]
        return []
      })
      begin.mockImplementation(async (callback: (tx: (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown[]>) => unknown) =>
        callback(async (strings) => {
          const statement = strings.join(' ')
          if (statement.includes('FROM airspace_zones')) return []
          if (statement.includes('FROM tower_alerts')) return [{ id: 1, lat: 42.655, lon: 23.285, status: 'pending' }]
          if (statement.includes("type = 'recon'")) return [{ id: 1, name: 'Дрон 1', base_lat: 42.6, base_lon: 23.2 }]
          if (statement.includes('UPDATE drones')) return [{ id: 1, name: 'Дрон 1', status: 'en_route', base_lat: 42.6, base_lon: 23.2, tower_alert_id: 1 }]
          if (statement.includes('INSERT INTO drone_missions')) return [{ id: 10 }]
          if (statement.includes('INSERT INTO audit_log')) return []
          if (statement.includes('UPDATE tower_alerts')) return []
          return []
        }),
      )

      actor.role = 'dispatcher'
      const token = app.jwt.sign({ id: actor.id, role: 'dispatcher', email: 'dispatcher@example.test' })
      const dispatch = await app.inject({
        method: 'POST',
        url: '/drones/dispatch/recon',
        headers: { authorization: `Bearer ${token}`, 'x-csrf-token': 'test-csrf', cookie: 'XSRF-TOKEN=test-csrf' },
        payload: { tower_alert_id: 1 },
      })
      // Без зона → dispatch минава (200) или 409 само ако няма дрон — не 409 заради airspace
      expect([200, 409]).toContain(dispatch.statusCode)
      if (dispatch.statusCode === 409)
        expect(dispatch.json().error).not.toContain('въздушна зона')
    })
  })
})

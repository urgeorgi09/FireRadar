import { afterEach, describe, expect, it, vi } from 'vitest'
import Fastify from 'fastify'
import jwt from '@fastify/jwt'
import cookie from '@fastify/cookie'
import droneRoutes, { startDroneAnimation } from './drones.js'

const { query, begin, json } = vi.hoisted(() => ({
  query: vi.fn(),
  begin: vi.fn(),
  json: vi.fn((value: unknown) => value),
}))
vi.mock('../db/client.js', () => ({
  default: Object.assign(query, { begin, json }),
}))

describe('drone dispatch routes', () => {
  let app: ReturnType<typeof Fastify>

  async function createApp(bridgeClient?: {
    isConfiguredFor: (drone: { is_simulated: boolean }) => boolean
    abortMission: (input: { missionId: number; droneId: number; reason: string }) => Promise<boolean>
    syncMission: (input: { missionId: number; droneId: number; status: string }) => Promise<boolean>
  }) {
    app = Fastify()
    await app.register(jwt, { secret: 'test-secret-for-drone-tests' })
    await app.register(cookie, { secret: 'test' })
    await app.register(droneRoutes, { prefix: '/drones', ...(bridgeClient ? { bridgeClient } : {}) })
    await app.ready()
    return app
  }

  const dispatchCases = [
    { url: '/drones/dispatch/recon', payload: { tower_alert_id: 12 }, targetTable: 'tower_alerts', status: 'pending' },
    { url: '/drones/dispatch/tanker', payload: { tower_alert_id: 12 }, targetTable: 'tower_alerts', status: 'confirmed' },
    { url: '/drones/dispatch/citizen-alert', payload: { alert_id: 12 }, targetTable: 'alerts', status: 'pending' },
    { url: '/drones/dispatch/citizen-alert/tanker', payload: { alert_id: 12 }, targetTable: 'alerts', status: 'confirmed' },
  ]
  const blockingCases = dispatchCases.flatMap(dispatchCase =>
    ['NOTAM_ACTIVE', 'GVA_RESTRICTED'].map(zoneType => ({ ...dispatchCase, zoneType })),
  )

  afterEach(async () => {
    await app.close()
    vi.clearAllMocks()
    vi.restoreAllMocks()
  })

  it('requires authentication to read drone locations', async () => {
    await createApp()
    const response = await app.inject({ method: 'GET', url: '/drones' })
    expect(response.statusCode).toBe(401)
  })

  it.each([{}, { reason: 'short' }])('rejects an abort with an invalid reason before opening a transaction', async payload => {
    query.mockResolvedValue([{ id: 2, email: 'dispatch@example.test', role: 'dispatcher', active: true }])
    await createApp()
    const token = app.jwt.sign({ id: 2, role: 'dispatcher', email: 'dispatch@example.test' })
    const response = await app.inject({
      method: 'POST',
      url: '/drones/missions/15/abort',
      headers: { authorization: `Bearer ${token}`, 'x-csrf-token': 'test-csrf-value' },
      cookies: { 'XSRF-TOKEN': 'test-csrf-value' },
      payload,
    })

    expect(response.statusCode).toBe(400)
    expect(begin).not.toHaveBeenCalled()
  })

  it('audits a pilot abort once and treats a repeated abort as idempotent', async () => {
    query.mockResolvedValue([{ id: 4, email: 'pilot@example.test', role: 'pilot', active: true }])
    const statements: string[] = []
    let missionStatus = 'en_route'
    begin.mockImplementation(async (callback: (tx: (strings: TemplateStringsArray) => Promise<unknown[]>) => unknown) =>
      callback(async strings => {
        const statement = strings.join(' ')
        statements.push(statement)
        if (statement.includes('FROM drone_missions'))
          return [{ id: 15, drone_id: 9, status: missionStatus, override_by: null, override_reason: null }]
        if (statement.includes('FROM drones'))
          return [{
            id: 9,
            status: 'en_route',
            is_simulated: false,
            current_lat: 42.6,
            current_lon: 23.3,
            base_lat: 42.65,
            base_lon: 23.28,
          }]
        if (statement.includes('UPDATE drone_missions')) {
          missionStatus = 'aborted_override'
          return [{ id: 15 }]
        }
        if (statement.includes('UPDATE drones'))
          return [{ id: 9, status: 'returning', current_lat: 42.6, current_lon: 23.3 }]
        return []
      }),
    )
    const bridgeClient = {
      isConfiguredFor: vi.fn(() => true),
      abortMission: vi.fn(async () => true),
      syncMission: vi.fn(async () => true),
    }

    await createApp(bridgeClient)
    const token = app.jwt.sign({ id: 4, role: 'pilot', email: 'pilot@example.test' })
    const request = () => app.inject({
      method: 'POST',
      url: '/drones/missions/15/abort',
      headers: { authorization: `Bearer ${token}`, 'x-csrf-token': 'test-csrf-value' },
      cookies: { 'XSRF-TOKEN': 'test-csrf-value' },
      payload: { reason: 'Safety override requested' },
    })
    const first = await request()
    const second = await request()

    expect(first.statusCode).toBe(200)
    expect(second.statusCode).toBe(200)
    expect(bridgeClient.abortMission).toHaveBeenCalledOnce()
    expect(statements.filter(statement => statement.includes('INSERT INTO audit_log'))).toHaveLength(1)
    expect(statements.some(statement => statement.includes("status = 'aborted_override'"))).toBe(true)
    expect(statements.some(statement => statement.includes("status = 'returning'"))).toBe(true)
  })

  it('returns 202 and preserves resync state when a real bridge does not acknowledge abort', async () => {
    query.mockResolvedValue([{ id: 2, email: 'dispatch@example.test', role: 'dispatcher', active: true }])
    const statements: string[] = []
    begin.mockImplementation(async (callback: (tx: (strings: TemplateStringsArray) => Promise<unknown[]>) => unknown) =>
      callback(async strings => {
        const statement = strings.join(' ')
        statements.push(statement)
        if (statement.includes('FROM drone_missions'))
          return [{ id: 15, drone_id: 9, status: 'on_station', override_by: null, override_reason: null }]
        if (statement.includes('FROM drones'))
          return [{ id: 9, status: 'firefighting', is_simulated: false, current_lat: 42.6, current_lon: 23.3 }]
        if (statement.includes('UPDATE drone_missions'))
          return [{ id: 15, drone_id: 9, status: 'aborted_override', bridge_sync_required: true }]
        if (statement.includes('UPDATE drones'))
          return [{ id: 9, status: 'returning', current_lat: 42.6, current_lon: 23.3 }]
        return []
      }),
    )
    const bridgeClient = {
      isConfiguredFor: vi.fn(() => true),
      abortMission: vi.fn(async () => false),
      syncMission: vi.fn(async () => false),
    }

    await createApp(bridgeClient)
    const token = app.jwt.sign({ id: 2, role: 'dispatcher', email: 'dispatch@example.test' })
    const response = await app.inject({
      method: 'POST',
      url: '/drones/missions/15/abort',
      headers: { authorization: `Bearer ${token}`, 'x-csrf-token': 'test-csrf-value' },
      cookies: { 'XSRF-TOKEN': 'test-csrf-value' },
      payload: { reason: 'Unsafe weather conditions' },
    })

    expect(response.statusCode).toBe(202)
    expect(response.json()).toMatchObject({ mission: { status: 'aborted_override' }, bridge_sync_required: true })
    expect(statements.some(statement => statement.includes('bridge_sync_required'))).toBe(true)
  })

  it('cancels the existing animation interval when its mission is aborted', async () => {
    query.mockResolvedValue([{ id: 2, email: 'dispatch@example.test', role: 'dispatcher', active: true }])
    begin.mockImplementation(async (callback: (tx: (strings: TemplateStringsArray) => Promise<unknown[]>) => unknown) =>
      callback(async strings => {
        const statement = strings.join(' ')
        if (statement.includes('FROM drone_missions'))
          return [{ id: 15, drone_id: 9, status: 'en_route', override_by: null, override_reason: null }]
        if (statement.includes('FROM drones'))
          return [{ id: 9, status: 'en_route', is_simulated: true, current_lat: 42.6, current_lon: 23.3, base_lat: 42.65, base_lon: 23.28 }]
        if (statement.includes('UPDATE drone_missions')) return [{ id: 15 }]
        if (statement.includes('UPDATE drones')) return [{ id: 9, status: 'returning', current_lat: 42.6, current_lon: 23.3 }]
        return []
      }),
    )
    const interval = { fake: 'mission-interval' } as unknown as ReturnType<typeof setInterval>
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval')
      .mockReturnValueOnce(interval)
      .mockReturnValue({ fake: 'return-interval' } as unknown as ReturnType<typeof setInterval>)
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval').mockImplementation(() => {})

    await createApp()
    startDroneAnimation(9, 42.65, 23.28, 42.6, 23.3, 'recon', app, 15)
    const token = app.jwt.sign({ id: 2, role: 'dispatcher', email: 'dispatch@example.test' })
    const response = await app.inject({
      method: 'POST',
      url: '/drones/missions/15/abort',
      headers: { authorization: `Bearer ${token}`, 'x-csrf-token': 'test-csrf-value' },
      cookies: { 'XSRF-TOKEN': 'test-csrf-value' },
      payload: { reason: 'Mission no longer safe' },
    })

    expect(response.statusCode).toBe(200)
    expect(setIntervalSpy).toHaveBeenCalledTimes(2)
    expect(clearIntervalSpy).toHaveBeenCalledWith(interval)
  })

  it('returns a locally simulated aborted drone to idle without completing its mission', async () => {
    let missionStatus = 'en_route'
    let droneStatus = 'en_route'
    const statements: string[] = []
    query.mockImplementation(async (strings: TemplateStringsArray) => {
      const statement = strings.join(' ')
      if (statement.includes('UPDATE drones')) return [{ id: 9 }]
      return [{ id: 2, email: 'dispatch@example.test', role: 'dispatcher', active: true }]
    })
    begin.mockImplementation(async (callback: (tx: (strings: TemplateStringsArray) => Promise<unknown[]>) => unknown) =>
      callback(async strings => {
        const statement = strings.join(' ')
        statements.push(statement)
        if (statement.includes('FROM drone_missions'))
          return [{ id: 15, drone_id: 9, status: missionStatus, bridge_sync_required: false }]
        if (statement.includes('FROM drones') && statement.includes('is_simulated'))
          return [{
            id: 9,
            status: droneStatus,
            is_simulated: true,
            current_lat: 42.6,
            current_lon: 23.3,
            base_lat: 42.65,
            base_lon: 23.28,
          }]
        if (statement.includes('FROM drones') && statement.includes('FOR UPDATE'))
          return [{ status: droneStatus }]
        if (statement.includes('UPDATE drone_missions')) {
          if (statement.includes("status = 'aborted_override'")) missionStatus = 'aborted_override'
          return [{ id: 15 }]
        }
        if (statement.includes('UPDATE drones')) {
          droneStatus = statement.includes("status = 'idle'") ? 'idle' : 'returning'
          return [{
            id: 9,
            status: droneStatus,
            current_lat: 42.6,
            current_lon: 23.3,
            base_lat: 42.65,
            base_lon: 23.28,
          }]
        }
        return []
      }),
    )
    const intervalHandlers: (() => Promise<void>)[] = []
    vi.spyOn(globalThis, 'setInterval').mockImplementation(((handler: (...args: unknown[]) => void) => {
      intervalHandlers.push(handler as () => Promise<void>)
      return intervalHandlers.length as unknown as ReturnType<typeof setInterval>
    }) as typeof setInterval)

    await createApp()
    startDroneAnimation(9, 42.65, 23.28, 42.6, 23.3, 'recon', app, 15)
    const token = app.jwt.sign({ id: 2, role: 'dispatcher', email: 'dispatch@example.test' })
    const response = await app.inject({
      method: 'POST',
      url: '/drones/missions/15/abort',
      headers: { authorization: `Bearer ${token}`, 'x-csrf-token': 'test-csrf-value' },
      cookies: { 'XSRF-TOKEN': 'test-csrf-value' },
      payload: { reason: 'Safety override requested' },
    })
    const returnTick = intervalHandlers[1]
    if (!returnTick) throw new Error('Abort return timer was not registered')
    for (let step = 0; step < 30; step++) await returnTick()

    expect(response.statusCode).toBe(200)
    expect(droneStatus).toBe('idle')
    expect(missionStatus).toBe('aborted_override')
    expect(statements.some(statement => statement.includes('mission_polygon = NULL'))).toBe(true)
    expect(statements.some(statement => statement.includes("status = 'completed'"))).toBe(false)
  })

  it('denies a non-staff user access to drone locations', async () => {
    query.mockResolvedValue([{ id: 2, email: 'citizen@example.test', role: 'citizen', active: true }])
    await createApp()
    const token = app.jwt.sign({ id: 2, role: 'citizen', email: 'citizen@example.test' })
    const response = await app.inject({
      method: 'GET',
      url: '/drones',
      headers: { authorization: `Bearer ${token}` },
    })
    expect(response.statusCode).toBe(403)
  })

  it('audits manual drone status changes in the same transaction', async () => {
    query.mockResolvedValue([{ id: 2, email: 'dispatch@example.test', role: 'dispatcher', active: true }])
    const statements: string[] = []
    begin.mockImplementation(async (callback: (tx: (strings: TemplateStringsArray) => Promise<unknown[]>) => unknown) =>
      callback(async strings => {
        const statement = strings.join('')
        statements.push(statement)
        if (statement.includes('SELECT') && statement.includes('FROM drones'))
          return [{ id: 7, status: 'en_route' }]
        if (statement.includes('UPDATE drones'))
          return [{ id: 7, name: 'Drone 7', status: 'idle', current_lat: 42, current_lon: 23 }]
        return []
      }),
    )
    await createApp()
    const token = app.jwt.sign({ id: 2, role: 'dispatcher', email: 'dispatch@example.test' })
    const response = await app.inject({
      method: 'PATCH',
      url: '/drones/7/status',
      headers: { authorization: `Bearer ${token}`, 'x-csrf-token': 'test-csrf-value' },
      cookies: { 'XSRF-TOKEN': 'test-csrf-value' },
      payload: { status: 'idle' },
    })

    expect(response.statusCode).toBe(200)
    expect(statements.some(statement => statement.includes('INSERT INTO audit_log'))).toBe(true)
  })

  it('returns 409 when a tanker is requested for an unconfirmed alert', async () => {
    query.mockResolvedValue([{ id: 2, email: 'dispatch@example.test', role: 'dispatcher', active: true }])
    begin.mockImplementation(async (callback: (tx: (strings: TemplateStringsArray) => Promise<unknown[]>) => unknown) =>
      callback(async strings => {
        expect(strings.join('')).toContain('FROM tower_alerts')
        return [{ id: 12, lat: 42.6, lon: 23.3, status: 'pending' }]
      }),
    )

    await createApp()
    const token = app.jwt.sign({ id: 2, role: 'dispatcher', email: 'dispatch@example.test' })
    const response = await app.inject({
      method: 'POST',
      url: '/drones/dispatch/tanker',
      headers: { authorization: `Bearer ${token}`, 'x-csrf-token': 'test-csrf-value' },
      cookies: { 'XSRF-TOKEN': 'test-csrf-value' },
      payload: { tower_alert_id: 12 },
    })

    expect(response.statusCode).toBe(409)
    expect(response.json()).toMatchObject({ error: expect.stringContaining('потвърден пожар') })
  })

  it('rejects a tanker for an unconfirmed citizen alert', async () => {
    query.mockResolvedValue([{ id: 2, email: 'dispatch@example.test', role: 'dispatcher', active: true }])
    begin.mockImplementation(async (callback: (tx: (strings: TemplateStringsArray) => Promise<unknown[]>) => unknown) =>
      callback(async strings => {
        expect(strings.join('')).toContain('FROM alerts')
        return [{ id: 12, lat: 42.6, lon: 23.3, status: 'pending', drone_tanker_id: null }]
      }),
    )

    await createApp()
    const token = app.jwt.sign({ id: 2, role: 'dispatcher', email: 'dispatch@example.test' })
    const response = await app.inject({
      method: 'POST',
      url: '/drones/dispatch/citizen-alert/tanker',
      headers: { authorization: ['Bearer', token].join(' '), 'x-csrf-token': 'test-csrf-value' },
      cookies: { 'XSRF-TOKEN': 'test-csrf-value' },
      payload: { alert_id: 12 },
    })

    expect(response.statusCode).toBe(409)
    expect(response.json()).toMatchObject({ error: expect.stringContaining('потвърден граждански сигнал') })
  })

  it('dispatches and audits a tanker for a confirmed citizen alert', async () => {
    query.mockResolvedValue([{ id: 2, email: 'dispatch@example.test', role: 'dispatcher', active: true }])
    const statements: string[] = []
    begin.mockImplementation(async (callback: (tx: (strings: TemplateStringsArray) => Promise<unknown[]>) => unknown) =>
      callback(async strings => {
        const statement = strings.join('')
        statements.push(statement)
        if (statement.includes('FROM alerts'))
          return [{ id: 12, lat: 42.6, lon: 23.3, status: 'confirmed', drone_tanker_id: null }]
        if (statement.includes('FROM drones'))
          return [{ id: 9, name: 'Водоноска-1', base_lat: 42.65, base_lon: 23.28 }]
        if (statement.includes('INSERT INTO drone_missions')) return [{ id: 33 }]
        return []
      }),
    )

    await createApp()
    vi.spyOn(globalThis, 'setInterval').mockReturnValue(0 as unknown as ReturnType<typeof setInterval>)
    const token = app.jwt.sign({ id: 2, role: 'dispatcher', email: 'dispatch@example.test' })
    const response = await app.inject({
      method: 'POST',
      url: '/drones/dispatch/citizen-alert/tanker',
      headers: { authorization: ['Bearer', token].join(' '), 'x-csrf-token': 'test-csrf-value' },
      cookies: { 'XSRF-TOKEN': 'test-csrf-value' },
      payload: { alert_id: 12 },
    })

    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({ drone: { id: 9, name: 'Водоноска-1' } })
    expect(statements.some(statement => statement.includes('UPDATE alerts SET drone_tanker_id'))).toBe(true)
    expect(statements.some(statement => statement.includes('INSERT INTO audit_log'))).toBe(true)
  })

  it.each(blockingCases)('blocks $url when the target intersects $zoneType', async ({ url, payload, targetTable, status, zoneType }) => {
    query.mockResolvedValue([{ id: 2, email: 'dispatch@example.test', role: 'dispatcher', active: true }])
    const calls: { statement: string; values: unknown[] }[] = []
    begin.mockImplementation(async (callback: (tx: (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown[]>) => unknown) =>
      callback(async (strings, ...values) => {
        const statement = strings.join(' ')
        calls.push({ statement, values })
        if (statement.includes(`FROM ${targetTable}`)) {
          return targetTable === 'alerts'
            ? [{ id: 12, lat: 42.6, lon: 23.3, status, drone_recon_id: null, drone_tanker_id: null }]
            : [{ id: 12, lat: 42.6, lon: 23.3, status }]
        }
        if (statement.includes('FROM airspace_zones'))
          return [{ id: 41, name: `Active ${zoneType}`, zone_type: zoneType }]
        return []
      }),
    )

    await createApp()
    const token = app.jwt.sign({ id: 2, role: 'dispatcher', email: 'dispatch@example.test' })
    const response = await app.inject({
      method: 'POST',
      url,
      headers: { authorization: `Bearer ${token}`, 'x-csrf-token': 'test-csrf-value' },
      cookies: { 'XSRF-TOKEN': 'test-csrf-value' },
      payload,
    })

    expect(response.statusCode).toBe(409)
    expect(response.json()).toMatchObject({
      error: expect.any(String),
      zone: { id: 41, name: `Active ${zoneType}`, zone_type: zoneType },
    })
    expect(calls.some(({ statement }) => statement.includes('ST_Intersects'))).toBe(true)
    expect(calls.some(({ statement }) => statement.includes('INSERT INTO audit_log'))).toBe(true)
    expect(calls.some(({ statement }) => /UPDATE\s+drones/i.test(statement))).toBe(false)
    expect(calls.some(({ statement }) => /UPDATE\s+(alerts|tower_alerts)/i.test(statement))).toBe(false)
    expect(calls.some(({ statement }) => statement.includes('INSERT INTO drone_missions'))).toBe(false)
    const auditCall = calls.find(({ statement }) => statement.includes('INSERT INTO audit_log'))
    expect(auditCall?.values).toEqual(expect.arrayContaining([
      2,
      'dispatch@example.test',
      expect.objectContaining({
        lat: 42.6,
        lon: 23.3,
        zone: { id: 41, name: `Active ${zoneType}`, zone_type: zoneType },
      }),
    ]))
    const zoneQuery = calls.find(({ statement }) => statement.includes('FROM airspace_zones'))?.statement
    expect(zoneQuery).toContain('is_active')
    expect(zoneQuery).toContain('valid_from')
    expect(zoneQuery).toContain('valid_until')
    expect(zoneQuery).toContain('NOTAM_ACTIVE')
    expect(zoneQuery).toContain('GVA_RESTRICTED')
  })

  it.each(dispatchCases)('records a mission and preserves the dispatch response for $url', async ({ url, payload, targetTable, status }) => {
    query.mockResolvedValue([{ id: 2, email: 'dispatch@example.test', role: 'dispatcher', active: true }])
    const statements: string[] = []
    begin.mockImplementation(async (callback: (tx: (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown[]>) => unknown) =>
      callback(async strings => {
        const statement = strings.join(' ')
        statements.push(statement)
        if (statement.includes(`FROM ${targetTable}`)) {
          return targetTable === 'alerts'
            ? [{ id: 12, lat: 42.6, lon: 23.3, status, drone_recon_id: null, drone_tanker_id: null }]
            : [{ id: 12, lat: 42.6, lon: 23.3, status }]
        }
        if (statement.includes('FROM airspace_zones')) return []
        if (statement.includes('FROM drones'))
          return [{ id: 9, name: 'Demo drone', base_lat: 42.65, base_lon: 23.28 }]
        if (statement.includes('INSERT INTO drone_missions')) return [{ id: 77 }]
        if (statement.includes('UPDATE drones'))
          return [{ id: 9, name: 'Demo drone', status: 'en_route', base_lat: 42.65, base_lon: 23.28, tower_alert_id: 12 }]
        return []
      }),
    )
    vi.spyOn(globalThis, 'setInterval').mockReturnValue(0 as unknown as ReturnType<typeof setInterval>)

    await createApp()
    const token = app.jwt.sign({ id: 2, role: 'dispatcher', email: 'dispatch@example.test' })
    const response = await app.inject({
      method: 'POST',
      url,
      headers: { authorization: `Bearer ${token}`, 'x-csrf-token': 'test-csrf-value' },
      cookies: { 'XSRF-TOKEN': 'test-csrf-value' },
      payload,
    })

    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({ drone: { id: 9, name: 'Demo drone' }, message: expect.any(String) })
    const missionInsert = statements.find(statement => statement.includes('INSERT INTO drone_missions'))
    expect(missionInsert).toContain("'dispatched'")
    expect(missionInsert).toContain(targetTable === 'tower_alerts' ? 'tower_alert_id' : 'alert_id')
    const zoneQuery = statements.find(statement => statement.includes('FROM airspace_zones'))
    expect(zoneQuery).toContain('valid_from')
    expect(zoneQuery).toContain('valid_until')
  })

  it('returns NATURA2000 intersections as a warning without blocking dispatch', async () => {
    query.mockResolvedValue([{ id: 2, email: 'dispatch@example.test', role: 'dispatcher', active: true }])
    begin.mockImplementation(async (callback: (tx: (strings: TemplateStringsArray) => Promise<unknown[]>) => unknown) =>
      callback(async strings => {
        const statement = strings.join(' ')
        if (statement.includes('FROM tower_alerts'))
          return [{ id: 12, lat: 42.6, lon: 23.3, status: 'pending' }]
        if (statement.includes('FROM airspace_zones'))
          return [{ id: 43, name: 'Protected habitat', zone_type: 'NATURA2000' }]
        if (statement.includes('FROM drones'))
          return [{ id: 9, name: 'Demo drone', base_lat: 42.65, base_lon: 23.28 }]
        if (statement.includes('INSERT INTO drone_missions')) return [{ id: 74 }]
        if (statement.includes('UPDATE drones'))
          return [{ id: 9, name: 'Demo drone', status: 'en_route', base_lat: 42.65, base_lon: 23.28, tower_alert_id: 12 }]
        return []
      }),
    )
    vi.spyOn(globalThis, 'setInterval').mockReturnValue(0 as unknown as ReturnType<typeof setInterval>)

    await createApp()
    const token = app.jwt.sign({ id: 2, role: 'dispatcher', email: 'dispatch@example.test' })
    const response = await app.inject({
      method: 'POST',
      url: '/drones/dispatch/recon',
      headers: { authorization: `Bearer ${token}`, 'x-csrf-token': 'test-csrf-value' },
      cookies: { 'XSRF-TOKEN': 'test-csrf-value' },
      payload: { tower_alert_id: 12 },
    })

    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({
      drone: { id: 9, status: 'en_route' },
      message: expect.any(String),
      warnings: [expect.objectContaining({ id: 43, zone_type: 'NATURA2000' })],
    })
  })

  it('does not block a target when the NOTAM validity period has expired', async () => {
    query.mockResolvedValue([{ id: 2, email: 'dispatch@example.test', role: 'dispatcher', active: true }])
    const statements: string[] = []
    begin.mockImplementation(async (callback: (tx: (strings: TemplateStringsArray) => Promise<unknown[]>) => unknown) =>
      callback(async strings => {
        const statement = strings.join(' ')
        statements.push(statement)
        if (statement.includes('FROM tower_alerts'))
          return [{ id: 12, lat: 42.6, lon: 23.3, status: 'pending' }]
        if (statement.includes('FROM airspace_zones')) return []
        if (statement.includes('FROM drones'))
          return [{ id: 9, name: 'Demo drone', base_lat: 42.65, base_lon: 23.28 }]
        if (statement.includes('INSERT INTO drone_missions')) return [{ id: 75 }]
        if (statement.includes('UPDATE drones'))
          return [{ id: 9, name: 'Demo drone', status: 'en_route', base_lat: 42.65, base_lon: 23.28, tower_alert_id: 12 }]
        return []
      }),
    )
    vi.spyOn(globalThis, 'setInterval').mockReturnValue(0 as unknown as ReturnType<typeof setInterval>)

    await createApp()
    const token = app.jwt.sign({ id: 2, role: 'dispatcher', email: 'dispatch@example.test' })
    const response = await app.inject({
      method: 'POST',
      url: '/drones/dispatch/recon',
      headers: { authorization: `Bearer ${token}`, 'x-csrf-token': 'test-csrf-value' },
      cookies: { 'XSRF-TOKEN': 'test-csrf-value' },
      payload: { tower_alert_id: 12 },
    })

    expect(response.statusCode).toBe(200)
    const zoneQuery = statements.find(statement => statement.includes('FROM airspace_zones'))
    expect(zoneQuery).toContain('valid_until')
    expect(zoneQuery).toContain('NOW()')
  })
})

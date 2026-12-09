import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import Fastify from 'fastify'
import jwt from '@fastify/jwt'
import cookie from '@fastify/cookie'
import postgres, { type Sql, type TransactionSql } from 'postgres'

const { query, begin, json, auth } = vi.hoisted(() => ({
  query: vi.fn(),
  begin: vi.fn(),
  json: vi.fn(),
  auth: {
    id: 1,
    email: 'dispatch@example.test',
    role: 'dispatcher',
    active: true,
    operator: null as { is_verified: boolean; license_expires_at: Date | null } | null,
  },
}))
vi.mock('../db/client.js', () => ({
  default: Object.assign(query, { begin, json }),
}))

import droneRoutes from './drones.js'

const databaseUrl = process.env.MIGRATION_TEST_DATABASE_URL
const admin = databaseUrl ? postgres(databaseUrl, { max: 1 }) : null
const schema = `drone_dispatch_test_${process.pid}_${Date.now()}`
let database: Sql | null = null
let app: ReturnType<typeof Fastify> | null = null
const bridgeState = { abortAcknowledged: true, abortCalls: 0 }
const bridgeClient = {
  isConfiguredFor: () => true,
  abortMission: async () => {
    bridgeState.abortCalls++
    return bridgeState.abortAcknowledged
  },
  syncMission: async () => false,
}

const dispatchTest = databaseUrl ? it : it.skip

beforeAll(async () => {
  if (!admin) return

  await admin.unsafe('CREATE EXTENSION IF NOT EXISTS postgis WITH SCHEMA public')
  await admin.unsafe(`CREATE SCHEMA "${schema}"`)
  await admin.unsafe(`SET search_path TO "${schema}", public`)
  const tableStatements = [
    `CREATE TABLE users (
      id SERIAL PRIMARY KEY,
      email TEXT NOT NULL,
      password TEXT NOT NULL,
      role TEXT NOT NULL,
      active BOOLEAN NOT NULL DEFAULT true
    )`,
    `CREATE TABLE alerts (
      id SERIAL PRIMARY KEY,
      lat DOUBLE PRECISION NOT NULL,
      lon DOUBLE PRECISION NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      drone_recon_id INT,
      drone_tanker_id INT
    )`,
    `CREATE TABLE tower_alerts (
      id SERIAL PRIMARY KEY,
      lat DOUBLE PRECISION NOT NULL,
      lon DOUBLE PRECISION NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      drone_recon_id INT,
      drone_tanker_id INT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    `CREATE TABLE drones (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      type TEXT NOT NULL,
      base_lat DOUBLE PRECISION NOT NULL,
      base_lon DOUBLE PRECISION NOT NULL,
      base_geom geometry(Point, 4326) NOT NULL,
      status TEXT NOT NULL DEFAULT 'idle',
      current_lat DOUBLE PRECISION,
      current_lon DOUBLE PRECISION,
      current_geom geometry(Point, 4326),
      mission_polygon geometry(Polygon, 4326),
      tower_alert_id INT,
      citizen_alert_id INT,
      is_simulated BOOLEAN NOT NULL DEFAULT true,
      sysid INTEGER,
      gva_registration_no TEXT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    `CREATE TABLE airspace_zones (
      id SERIAL PRIMARY KEY,
      zone_type TEXT NOT NULL,
      name TEXT NOT NULL,
      geom geometry(MultiPolygon, 4326) NOT NULL,
      valid_from TIMESTAMPTZ,
      valid_until TIMESTAMPTZ,
      is_active BOOLEAN NOT NULL DEFAULT true
    )`,
    `CREATE TABLE drone_missions (
      id SERIAL PRIMARY KEY,
      drone_id INT NOT NULL REFERENCES drones(id),
      alert_id INT REFERENCES alerts(id),
      tower_alert_id INT REFERENCES tower_alerts(id),
      status TEXT NOT NULL DEFAULT 'queued',
      override_by INT,
      override_reason TEXT,
      bridge_sync_required BOOLEAN NOT NULL DEFAULT false,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    `CREATE TABLE audit_log (
      id SERIAL PRIMARY KEY,
      actor_id INT,
      actor_email TEXT NOT NULL,
      action TEXT NOT NULL,
      target_id TEXT,
      details JSONB,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
  ]
  for (const statement of tableStatements)
    await admin.unsafe(statement)
  database = postgres(databaseUrl!, { max: 10 })
  query.mockImplementation(async (strings: TemplateStringsArray) => {
    const statement = strings.join(' ')
    if (statement.includes('FROM drone_operators')) {
      const licenseValid = auth.operator?.license_expires_at !== null
        && auth.operator?.license_expires_at !== undefined
        && auth.operator.license_expires_at.getTime() > Date.now()
      return auth.operator?.is_verified && licenseValid ? [auth.operator] : []
    }
    return [{ id: auth.id, email: auth.email, role: auth.role, active: auth.active }]
  })
  begin.mockImplementation(async (callback: (tx: TransactionSql) => Promise<unknown>) =>
    database!.begin(async tx => {
      await tx.unsafe(`SET LOCAL search_path TO "${schema}", public`)
      return callback(tx)
    }),
  )
  json.mockImplementation((value: Parameters<Sql['json']>[0]) => database!.json(value))

  app = Fastify()
  await app.register(jwt, { secret: 'test-secret-for-drone-integration-tests' })
  await app.register(cookie, { secret: 'test' })
  await app.register(droneRoutes, { prefix: '/drones', bridgeClient })
  await app.ready()
})

beforeEach(async () => {
  if (!database || !admin || !app) return
  auth.id = 1
  auth.email = 'dispatch@example.test'
  auth.role = 'dispatcher'
  auth.active = true
  auth.operator = null
  await admin.unsafe('TRUNCATE drone_missions, audit_log, drones, alerts, tower_alerts, airspace_zones RESTART IDENTITY CASCADE')
  bridgeState.abortAcknowledged = true
  bridgeState.abortCalls = 0
  await admin.unsafe(`INSERT INTO tower_alerts (lat, lon, status) VALUES (42.6, 23.3, 'pending')`)
  await admin.unsafe(`
    INSERT INTO drones (name, type, base_lat, base_lon, base_geom)
    VALUES
      ('Recon 1', 'recon', 42.65, 23.28, ST_SetSRID(ST_MakePoint(23.28, 42.65), 4326)),
      ('Recon 2', 'recon', 42.66, 23.29, ST_SetSRID(ST_MakePoint(23.29, 42.66), 4326))
  `)
  vi.spyOn(globalThis, 'setInterval').mockReturnValue(0 as unknown as ReturnType<typeof setInterval>)
})

afterEach(() => {
  vi.restoreAllMocks()
})

afterAll(async () => {
  if (app) await app.close()
  if (database) await database.end()
  if (admin) {
    try {
      await admin.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
    } finally {
      await admin.end()
    }
  }
})

describe('drone dispatch with PostgreSQL', () => {
  dispatchTest('parallel dispatches create exactly one mission per available drone', async () => {
    if (!database || !app) throw new Error('PostgreSQL test connection is unavailable')
    const token = app.jwt.sign({ id: 1, role: 'dispatcher', email: 'dispatch@example.test' })
    const responses = await Promise.all(
      Array.from({ length: 5 }, () => app!.inject({
        method: 'POST',
        url: '/drones/dispatch/recon',
        headers: { authorization: `Bearer ${token}`, 'x-csrf-token': 'test-csrf-value' },
        cookies: { 'XSRF-TOKEN': 'test-csrf-value' },
        payload: { tower_alert_id: 1 },
      })),
    )
    const [counts] = await admin!<{ missions: number; active_drones: number }[]>`
      SELECT
        (SELECT COUNT(*)::int FROM drone_missions) AS missions,
        (SELECT COUNT(*)::int FROM drones WHERE status = 'en_route') AS active_drones
    `

    expect(responses.filter(response => response.statusCode === 200)).toHaveLength(2)
    expect(responses.filter(response => response.statusCode === 409)).toHaveLength(3)
    expect(counts).toEqual({ missions: 2, active_drones: 2 })
  })

  dispatchTest('allows dispatcher dispatch without a drone_operators record', async () => {
    if (!database || !app) throw new Error('PostgreSQL test connection is unavailable')
    auth.operator = null
    const token = app.jwt.sign({ id: 1, role: 'dispatcher', email: 'dispatch@example.test' })
    const response = await app.inject({
      method: 'POST',
      url: '/drones/dispatch/recon',
      headers: { authorization: `Bearer ${token}`, 'x-csrf-token': 'test-csrf-value' },
      cookies: { 'XSRF-TOKEN': 'test-csrf-value' },
      payload: { tower_alert_id: 1 },
    })

    expect(response.statusCode).toBe(200)
  })

  dispatchTest('rejects a pilot without a drone_operators record', async () => {
    if (!app) throw new Error('Fastify test app is unavailable')
    auth.role = 'pilot'
    auth.operator = null
    const token = app.jwt.sign({ id: 1, role: 'pilot', email: 'dispatch@example.test' })
    const response = await app.inject({
      method: 'POST',
      url: '/drones/dispatch/recon',
      headers: { authorization: `Bearer ${token}`, 'x-csrf-token': 'test-csrf-value' },
      cookies: { 'XSRF-TOKEN': 'test-csrf-value' },
      payload: { tower_alert_id: 1 },
    })

    expect(response.statusCode).toBe(403)
  })

  dispatchTest('rejects a pilot with an expired drone license', async () => {
    if (!app) throw new Error('Fastify test app is unavailable')
    auth.role = 'pilot'
    auth.operator = { is_verified: true, license_expires_at: new Date(Date.now() - 60_000) }
    const token = app.jwt.sign({ id: 1, role: 'pilot', email: 'dispatch@example.test' })
    const response = await app.inject({
      method: 'POST',
      url: '/drones/dispatch/recon',
      headers: { authorization: `Bearer ${token}`, 'x-csrf-token': 'test-csrf-value' },
      cookies: { 'XSRF-TOKEN': 'test-csrf-value' },
      payload: { tower_alert_id: 1 },
    })

    expect(response.statusCode).toBe(403)
  })

  dispatchTest('allows a verified pilot with a current license to dispatch', async () => {
    if (!app) throw new Error('Fastify test app is unavailable')
    auth.role = 'pilot'
    auth.operator = { is_verified: true, license_expires_at: new Date(Date.now() + 60_000) }
    const token = app.jwt.sign({ id: 1, role: 'pilot', email: 'dispatch@example.test' })
    const response = await app.inject({
      method: 'POST',
      url: '/drones/dispatch/recon',
      headers: { authorization: `Bearer ${token}`, 'x-csrf-token': 'test-csrf-value' },
      cookies: { 'XSRF-TOKEN': 'test-csrf-value' },
      payload: { tower_alert_id: 1 },
    })

    expect(response.statusCode).toBe(200)
  })

  dispatchTest('allows a pilot abort without a verified drone license', async () => {
    if (!database || !admin || !app) throw new Error('PostgreSQL test connection is unavailable')
    auth.role = 'pilot'
    auth.operator = null
    await admin`
      UPDATE drones SET status = 'en_route', is_simulated = true, tower_alert_id = 1
      WHERE id = 1
    `
    const [mission] = await admin<{ id: number }[]>`
      INSERT INTO drone_missions (drone_id, tower_alert_id, status)
      VALUES (1, 1, 'en_route')
      RETURNING id
    `
    const token = app.jwt.sign({ id: 1, role: 'pilot', email: 'dispatch@example.test' })
    const response = await app.inject({
      method: 'POST',
      url: `/drones/missions/${mission.id}/abort`,
      headers: { authorization: `Bearer ${token}`, 'x-csrf-token': 'test-csrf-value' },
      cookies: { 'XSRF-TOKEN': 'test-csrf-value' },
      payload: { reason: 'Safety override requested' },
    })

    expect(response.statusCode).toBe(200)
  })

  dispatchTest('an expired NOTAM does not prevent dispatch', async () => {
    if (!database || !app) throw new Error('PostgreSQL test connection is unavailable')
    await admin!`
      INSERT INTO airspace_zones (zone_type, name, geom, valid_until)
      VALUES (
        'NOTAM_ACTIVE',
        'Expired NOTAM',
        ST_Multi(ST_GeomFromText('POLYGON((23.29 42.59, 23.31 42.59, 23.31 42.61, 23.29 42.61, 23.29 42.59))', 4326)),
        NOW() - INTERVAL '1 hour'
      )
    `
    const token = app.jwt.sign({ id: 1, role: 'dispatcher', email: 'dispatch@example.test' })
    const response = await app.inject({
      method: 'POST',
      url: '/drones/dispatch/recon',
      headers: { authorization: `Bearer ${token}`, 'x-csrf-token': 'test-csrf-value' },
      cookies: { 'XSRF-TOKEN': 'test-csrf-value' },
      payload: { tower_alert_id: 1 },
    })
    const [counts] = await admin!<{ missions: number }[]>`
      SELECT COUNT(*)::int AS missions FROM drone_missions
    `

    expect(response.statusCode).toBe(200)
    expect(counts.missions).toBe(1)
  })

  dispatchTest('parallel aborts persist one audit and send one bridge command', async () => {
    if (!database || !admin || !app) throw new Error('PostgreSQL test connection is unavailable')
    await admin`
      UPDATE drones SET status = 'en_route', is_simulated = false, tower_alert_id = 1
      WHERE id = 1
    `
    const [mission] = await admin<{ id: number }[]>`
      INSERT INTO drone_missions (drone_id, tower_alert_id, status)
      VALUES (1, 1, 'en_route')
      RETURNING id
    `
    const token = app.jwt.sign({ id: 1, role: 'dispatcher', email: 'dispatch@example.test' })
    const sendAbort = () => app!.inject({
      method: 'POST',
      url: `/drones/missions/${mission.id}/abort`,
      headers: { authorization: `Bearer ${token}`, 'x-csrf-token': 'test-csrf-value' },
      cookies: { 'XSRF-TOKEN': 'test-csrf-value' },
      payload: { reason: 'Safety override requested' },
    })

    const responses = await Promise.all([sendAbort(), sendAbort()])
    const [counts] = await admin<{ audit_entries: number; mission_status: string; drone_status: string }[]>`
      SELECT
        (SELECT COUNT(*)::int FROM audit_log WHERE action = 'drone_mission_aborted') AS audit_entries,
        (SELECT status FROM drone_missions WHERE id = ${mission.id}) AS mission_status,
        (SELECT status FROM drones WHERE id = 1) AS drone_status
    `

    expect(responses.map(response => response.statusCode)).toEqual([200, 200])
    expect(bridgeState.abortCalls).toBe(1)
    expect(counts).toEqual({ audit_entries: 1, mission_status: 'aborted_override', drone_status: 'returning' })
  })

  dispatchTest('an in-flight animation tick cannot overwrite an abort', async () => {
    if (!database || !admin || !app) throw new Error('PostgreSQL test connection is unavailable')
    const intervalSpy = vi.spyOn(globalThis, 'setInterval')
    const token = app.jwt.sign({ id: 1, role: 'dispatcher', email: 'dispatch@example.test' })
    const dispatch = await app.inject({
      method: 'POST',
      url: '/drones/dispatch/recon',
      headers: { authorization: `Bearer ${token}`, 'x-csrf-token': 'test-csrf-value' },
      cookies: { 'XSRF-TOKEN': 'test-csrf-value' },
      payload: { tower_alert_id: 1 },
    })
    expect(dispatch.statusCode).toBe(200)
    const [mission] = await admin<{ id: number }[]>`
      SELECT id FROM drone_missions ORDER BY id DESC LIMIT 1
    `
    const tickHandler = intervalSpy.mock.calls[0]?.[0]
    if (typeof tickHandler !== 'function') throw new Error('Mission animation interval was not registered')

    const tickPromise = (tickHandler as () => Promise<void>)()
    const abortPromise = app.inject({
      method: 'POST',
      url: `/drones/missions/${mission.id}/abort`,
      headers: { authorization: `Bearer ${token}`, 'x-csrf-token': 'test-csrf-value' },
      cookies: { 'XSRF-TOKEN': 'test-csrf-value' },
      payload: { reason: 'Safety override requested' },
    })
    const [abort] = await Promise.all([abortPromise, tickPromise])
    const [positionAfterAbort] = await admin<{ current_lat: number; current_lon: number }[]>`
      SELECT current_lat, current_lon FROM drones WHERE id = 1
    `
    await (tickHandler as () => Promise<void>)()
    const [finalState] = await admin<{ status: string; current_lat: number; current_lon: number }[]>`
      SELECT status, current_lat, current_lon FROM drones WHERE id = 1
    `

    expect(abort.statusCode).toBe(200)
    expect(finalState.status).toBe('returning')
    expect(finalState.current_lat).toBe(positionAfterAbort.current_lat)
    expect(finalState.current_lon).toBe(positionAfterAbort.current_lon)
  })

  dispatchTest('a missing bridge acknowledgement leaves an aborted mission pending for recovery', async () => {
    if (!database || !admin || !app) throw new Error('PostgreSQL test connection is unavailable')
    bridgeState.abortAcknowledged = false
    await admin`
      UPDATE drones SET status = 'en_route', is_simulated = false, tower_alert_id = 1
      WHERE id = 1
    `
    const [mission] = await admin<{ id: number }[]>`
      INSERT INTO drone_missions (drone_id, tower_alert_id, status)
      VALUES (1, 1, 'en_route')
      RETURNING id
    `
    const token = app.jwt.sign({ id: 1, role: 'dispatcher', email: 'dispatch@example.test' })
    const response = await app.inject({
      method: 'POST',
      url: `/drones/missions/${mission.id}/abort`,
      headers: { authorization: `Bearer ${token}`, 'x-csrf-token': 'test-csrf-value' },
      cookies: { 'XSRF-TOKEN': 'test-csrf-value' },
      payload: { reason: 'Unsafe weather conditions' },
    })
    const [state] = await admin<{ status: string; bridge_sync_required: boolean }[]>`
      SELECT status, bridge_sync_required FROM drone_missions WHERE id = ${mission.id}
    `

    expect(response.statusCode).toBe(202)
    expect(state).toEqual({ status: 'aborted_override', bridge_sync_required: true })
  })
})

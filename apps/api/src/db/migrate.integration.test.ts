import { createHash } from 'node:crypto'
import { afterAll, describe, expect, it } from 'vitest'
import postgres, { type Sql } from 'postgres'
import { runMigrations } from './migrate.js'

const databaseUrl = process.env.MIGRATION_TEST_DATABASE_URL
const admin = databaseUrl ? postgres(databaseUrl, { max: 1 }) : null
const schema = `migration_test_${process.pid}_${Date.now()}`
let isolatedDatabase: Sql | null = null

afterAll(async () => {
  if (isolatedDatabase) await isolatedDatabase.end()
  if (admin) {
    try {
      await admin.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
    } finally {
      await admin.end()
    }
  }
})

describe('database migrations with PostgreSQL', () => {
  const migrationTest = databaseUrl ? it : it.skip

  migrationTest('is idempotent and rolls back failed dispatch and bridge migrations', async () => {
    if (!admin) throw new Error('PostgreSQL test connection is unavailable')

    await admin.unsafe('CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA public')
    await admin.unsafe('CREATE EXTENSION IF NOT EXISTS postgis WITH SCHEMA public')
    await admin.unsafe(`CREATE SCHEMA "${schema}"`)
    isolatedDatabase = postgres(databaseUrl!, { max: 1 })
    await isolatedDatabase.unsafe(`SET search_path TO "${schema}", public`)
    await isolatedDatabase`
      CREATE TABLE schema_migrations (
        version TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CONSTRAINT reject_dispatch_migration
          CHECK (version <> '011_dispatch_airspace_mission_links'),
        CONSTRAINT reject_bridge_sync_migration
          CHECK (version <> '012_drone_mission_bridge_sync')
      )
    `
    await isolatedDatabase`
      CREATE TABLE users (
        id SERIAL PRIMARY KEY,
        email TEXT UNIQUE NOT NULL,
        password TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('citizen', 'dispatcher', 'admin'))
      )
    `
    const [user] = await isolatedDatabase<{ id: number }[]>`
      INSERT INTO users (email, password, role)
      VALUES ('migration-test@example.invalid', 'not-a-real-password', 'citizen')
      RETURNING id
    `
    await isolatedDatabase`
      CREATE TABLE sensor_api_keys (
        id SERIAL PRIMARY KEY,
        api_key TEXT NOT NULL
      )
    `
    await isolatedDatabase`
      CREATE TABLE alerts (
        id SERIAL PRIMARY KEY,
        user_id INT REFERENCES users(id),
        lat FLOAT NOT NULL DEFAULT 0,
        lon FLOAT NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'pending'
          CONSTRAINT alerts_status_check CHECK (status IN ('pending','confirmed','dismissed')),
        drone_recon_id INT
      )
    `
    await isolatedDatabase`
      CREATE TABLE drones (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        type TEXT NOT NULL,
        base_lat FLOAT NOT NULL,
        base_lon FLOAT NOT NULL,
        base_geom geometry(Point, 4326) NOT NULL
      )
    `
    // watch_towers и tower_alerts трябва да съществуват ПРЕДИ миграциите,
    // защото миграция 005 добавя колони към tower_alerts.
    await isolatedDatabase`
      CREATE TABLE watch_towers (
        id SERIAL PRIMARY KEY,
        name TEXT, lat FLOAT, lon FLOAT,
        geom geometry, cover_zone geometry,
        radius_km FLOAT, status TEXT DEFAULT 'active'
      )
    `
    await isolatedDatabase`
      INSERT INTO watch_towers (name, lat, lon, geom)
      SELECT 'Demo tower ' || n, 42 + n / 100.0, 23 + n / 100.0,
        ST_SetSRID(ST_MakePoint(23 + n / 100.0, 42 + n / 100.0), 4326)
      FROM generate_series(1, 8) AS n
    `
    await isolatedDatabase`
      CREATE TABLE tower_alerts (
        id SERIAL PRIMARY KEY,
        tower_id INT REFERENCES watch_towers(id),
        lat FLOAT, lon FLOAT,
        geom geometry,
        confidence FLOAT DEFAULT 0.8,
        status TEXT DEFAULT 'pending'
      )
    `
    await isolatedDatabase`
      INSERT INTO drones (name, type, base_lat, base_lon, base_geom)
      SELECT 'Demo drone ' || n, 'recon', 42 + n / 100.0, 23 + n / 100.0,
        ST_SetSRID(ST_MakePoint(23 + n / 100.0, 42 + n / 100.0), 4326)
      FROM generate_series(1, 8) AS n
    `
    const [alert] = await isolatedDatabase<{ id: number }[]>`
      INSERT INTO alerts (user_id, lat, lon) VALUES (${user.id}, 42, 23)
      RETURNING id
    `
    const [towerAlert] = await isolatedDatabase<{ id: number }[]>`
      INSERT INTO tower_alerts (tower_id, lat, lon, geom, status)
      VALUES (1, 42, 23, ST_SetSRID(ST_MakePoint(23, 42), 4326), 'pending')
      RETURNING id
    `
    const key = 'migration-test-key'
    await isolatedDatabase`INSERT INTO sensor_api_keys (api_key) VALUES (${key})`

    await expect(runMigrations(isolatedDatabase)).rejects.toThrow()
    const [failedVersion] = await isolatedDatabase<{ count: number }[]>`
      SELECT COUNT(*)::int AS count
      FROM schema_migrations
      WHERE version = '011_dispatch_airspace_mission_links'
    `
    const [rolledBackColumn] = await isolatedDatabase<{ exists: boolean }[]>`
      SELECT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = ${schema}
          AND table_name = 'drone_missions'
          AND column_name = 'tower_alert_id'
      ) AS exists
    `
    const [rolledBackConstraint] = await isolatedDatabase<{ definition: string }[]>`
      SELECT pg_get_constraintdef(oid) AS definition
      FROM pg_constraint
      WHERE conrelid = 'airspace_zones'::regclass
        AND conname = 'airspace_zones_zone_type_check'
    `
    expect(failedVersion.count).toBe(0)
    expect(rolledBackColumn.exists).toBe(false)
    expect(rolledBackConstraint.definition).toContain('restricted')
    expect(rolledBackConstraint.definition).not.toContain('NOTAM_ACTIVE')
    await isolatedDatabase`ALTER TABLE schema_migrations DROP CONSTRAINT reject_dispatch_migration`
    await expect(runMigrations(isolatedDatabase)).rejects.toThrow()
    const [failedBridgeVersion] = await isolatedDatabase<{ count: number }[]>`
      SELECT COUNT(*)::int AS count
      FROM schema_migrations
      WHERE version = '012_drone_mission_bridge_sync'
    `
    const [rolledBackBridgeColumn] = await isolatedDatabase<{ exists: boolean }[]>`
      SELECT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = ${schema}
          AND table_name = 'drone_missions'
          AND column_name = 'bridge_sync_required'
      ) AS exists
    `
    const [rolledBackBridgeIndex] = await isolatedDatabase<{ exists: boolean }[]>`
      SELECT EXISTS (
        SELECT 1 FROM pg_indexes
        WHERE schemaname = ${schema}
          AND indexname = 'drone_missions_bridge_sync_idx'
      ) AS exists
    `
    const [dispatchMigrationCount] = await isolatedDatabase<{ count: number }[]>`
      SELECT COUNT(*)::int AS count
      FROM schema_migrations
      WHERE version = '011_dispatch_airspace_mission_links'
    `
    expect(failedBridgeVersion.count).toBe(0)
    expect(rolledBackBridgeColumn.exists).toBe(false)
    expect(rolledBackBridgeIndex.exists).toBe(false)
    expect(dispatchMigrationCount.count).toBe(1)
    await isolatedDatabase`ALTER TABLE schema_migrations DROP CONSTRAINT reject_bridge_sync_migration`
    await runMigrations(isolatedDatabase)
    await runMigrations(isolatedDatabase)

    await isolatedDatabase`
      INSERT INTO users (email, password, role) VALUES
        ('dispatcher@example.invalid', 'not-a-real-password', 'dispatcher'),
        ('admin@example.invalid', 'not-a-real-password', 'admin'),
        ('observer@example.invalid', 'not-a-real-password', 'observer'),
        ('volunteer@example.invalid', 'not-a-real-password', 'volunteer'),
        ('pilot@example.invalid', 'not-a-real-password', 'pilot')
    `

    const [result] = await isolatedDatabase<{ api_key_hash: string }[]>`
      SELECT api_key_hash FROM sensor_api_keys
    `
    const [migrationCount] = await isolatedDatabase<{ count: number }[]>`
      SELECT COUNT(*)::int AS count
      FROM schema_migrations
      WHERE version = '001_sensor_api_key_hash'
    `
    const [citizenAlertDroneMigrationCount] = await isolatedDatabase<{ count: number }[]>`
      SELECT COUNT(*)::int AS count
      FROM schema_migrations
      WHERE version = '002_citizen_alert_drone'
    `
    const [droneColumn] = await isolatedDatabase<{ exists: boolean }[]>`
      SELECT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = ${schema}
          AND table_name = 'drones'
          AND column_name = 'citizen_alert_id'
      ) AS exists
    `
    const [tankerColumn] = await isolatedDatabase<{ exists: boolean }[]>`
      SELECT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = ${schema}
          AND table_name = 'alerts'
          AND column_name = 'drone_tanker_id'
      ) AS exists
    `
    const [statusConstraint] = await isolatedDatabase<{ definition: string }[]>`
      SELECT pg_get_constraintdef(oid) AS definition
      FROM pg_constraint
      WHERE conrelid = 'alerts'::regclass
        AND conname = 'alerts_status_check'
    `
    expect(result.api_key_hash).toBe(createHash('sha256').update(key).digest('hex'))
    expect(migrationCount.count).toBe(1)
    expect(citizenAlertDroneMigrationCount.count).toBe(1)
    expect(droneColumn.exists).toBe(true)
    expect(tankerColumn.exists).toBe(true)
    expect(statusConstraint.definition).toContain('extinguished')

    // Миграция 005: tower_alerts трябва да има smoke_density и temperature
    // (таблицата е създадена преди runMigrations — миграцията я е намерила)
    const [smokeDensityCol] = await isolatedDatabase<{ exists: boolean }[]>`
      SELECT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = ${schema}
          AND table_name = 'tower_alerts'
          AND column_name = 'smoke_density'
      ) AS exists
    `
    const [temperatureCol] = await isolatedDatabase<{ exists: boolean }[]>`
      SELECT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = ${schema}
          AND table_name = 'tower_alerts'
          AND column_name = 'temperature'
      ) AS exists
    `
    expect(smokeDensityCol.exists).toBe(true)
    expect(temperatureCol.exists).toBe(true)

    const [existingData] = await isolatedDatabase<{
      towers: number
      drones: number
      simulated_drones: number
    }[]>`
      SELECT
        (SELECT COUNT(*)::int FROM watch_towers) AS towers,
        (SELECT COUNT(*)::int FROM drones) AS drones,
        (SELECT COUNT(*)::int FROM drones WHERE is_simulated) AS simulated_drones
    `
    expect(existingData).toEqual({ towers: 8, drones: 8, simulated_drones: 8 })

    await isolatedDatabase`
      INSERT INTO volunteer_profiles (user_id, formation_name)
      VALUES (${user.id}, 'Test formation')
    `
    await isolatedDatabase`INSERT INTO drone_operators (user_id) VALUES (${user.id})`
    await isolatedDatabase`
      INSERT INTO push_subscriptions (expo_push_token, user_id, device_platform, radius_km)
      VALUES ('test-expo-token', ${user.id}, 'ios', 10)
    `
    await isolatedDatabase`
      INSERT INTO volunteer_locations (user_id, geom)
      VALUES (${user.id}, ST_SetSRID(ST_MakePoint(23, 42), 4326))
    `
    await isolatedDatabase`
      INSERT INTO volunteer_missions (alert_id, assigned_to)
      VALUES (${alert.id}, ${user.id})
    `
    await isolatedDatabase`
      INSERT INTO airspace_zones (zone_type, name, geom)
      VALUES (
        'restricted',
        'Test zone',
        ST_Multi(ST_GeomFromText('POLYGON((23 42, 24 42, 24 43, 23 43, 23 42))', 4326))
      )
    `
    await isolatedDatabase`INSERT INTO drone_missions (drone_id, alert_id) VALUES (1, ${alert.id})`
    await isolatedDatabase`
      INSERT INTO drone_missions (drone_id, tower_alert_id)
      VALUES (1, ${towerAlert.id})
    `
    await isolatedDatabase`
      INSERT INTO airspace_zones (zone_type, name, geom)
      VALUES
        ('NOTAM_ACTIVE', 'Test NOTAM', ST_Multi(ST_GeomFromText('POLYGON((23 42, 24 42, 24 43, 23 43, 23 42))', 4326))),
        ('GVA_RESTRICTED', 'Test GVA zone', ST_Multi(ST_GeomFromText('POLYGON((23 42, 24 42, 24 43, 23 43, 23 42))', 4326))),
        ('NATURA2000', 'Test Natura zone', ST_Multi(ST_GeomFromText('POLYGON((23 42, 24 42, 24 43, 23 43, 23 42))', 4326)))
    `
    await isolatedDatabase`INSERT INTO tower_telemetry (tower_id) VALUES (1)`

    const [countsBeforeRerun] = await isolatedDatabase<{
      profiles: number
      operators: number
      subscriptions: number
      locations: number
      volunteer_missions: number
      zones: number
      drone_missions: number
      telemetry: number
    }[]>`
      SELECT
        (SELECT COUNT(*)::int FROM volunteer_profiles) AS profiles,
        (SELECT COUNT(*)::int FROM drone_operators) AS operators,
        (SELECT COUNT(*)::int FROM push_subscriptions) AS subscriptions,
        (SELECT COUNT(*)::int FROM volunteer_locations) AS locations,
        (SELECT COUNT(*)::int FROM volunteer_missions) AS volunteer_missions,
        (SELECT COUNT(*)::int FROM airspace_zones) AS zones,
        (SELECT COUNT(*)::int FROM drone_missions) AS drone_missions,
        (SELECT COUNT(*)::int FROM tower_telemetry) AS telemetry
    `
    await runMigrations(isolatedDatabase)
    const [countsAfterRerun] = await isolatedDatabase<typeof countsBeforeRerun[]>`
      SELECT
        (SELECT COUNT(*)::int FROM volunteer_profiles) AS profiles,
        (SELECT COUNT(*)::int FROM drone_operators) AS operators,
        (SELECT COUNT(*)::int FROM push_subscriptions) AS subscriptions,
        (SELECT COUNT(*)::int FROM volunteer_locations) AS locations,
        (SELECT COUNT(*)::int FROM volunteer_missions) AS volunteer_missions,
        (SELECT COUNT(*)::int FROM airspace_zones) AS zones,
        (SELECT COUNT(*)::int FROM drone_missions) AS drone_missions,
        (SELECT COUNT(*)::int FROM tower_telemetry) AS telemetry
    `
    expect(countsAfterRerun).toEqual(countsBeforeRerun)

    await expect(isolatedDatabase`
      INSERT INTO alerts (lat, lon, camera_heading_deg) VALUES (42, 23, 361)
    `).rejects.toThrow()
    await expect(isolatedDatabase`
      INSERT INTO push_subscriptions (expo_push_token, device_platform, radius_km)
      VALUES ('invalid-radius-token', 'ios', 300)
    `).rejects.toThrow()
    await expect(isolatedDatabase`
      INSERT INTO volunteer_missions (alert_id, assigned_to, status)
      VALUES (${alert.id}, ${user.id}, 'unknown')
    `).rejects.toThrow()
    await expect(isolatedDatabase`
      INSERT INTO drone_missions (drone_id, status) VALUES (1, 'unknown')
    `).rejects.toThrow()

    const [newMigrationCount] = await isolatedDatabase<{ count: number }[]>`
      SELECT COUNT(*)::int AS count
      FROM schema_migrations
      WHERE version IN (
        '006_volunteer_profiles',
        '007_push_subscriptions',
        '008_volunteer_missions',
        '009_airspace_drone_missions',
        '010_tower_telemetry',
        '011_dispatch_airspace_mission_links',
        '012_drone_mission_bridge_sync'
      )
    `
    expect(newMigrationCount.count).toBe(7)
    const [bridgeColumn] = await isolatedDatabase<{ exists: boolean }[]>`
      SELECT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = ${schema}
          AND table_name = 'drone_missions'
          AND column_name = 'bridge_sync_required'
      ) AS exists
    `
    const [bridgeIndex] = await isolatedDatabase<{ exists: boolean }[]>`
      SELECT EXISTS (
        SELECT 1 FROM pg_indexes
        WHERE schemaname = ${schema}
          AND indexname = 'drone_missions_bridge_sync_idx'
      ) AS exists
    `
    expect(bridgeColumn.exists).toBe(true)
    expect(bridgeIndex.exists).toBe(true)
  })
})

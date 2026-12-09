import 'dotenv/config'
import type { Sql } from 'postgres'
import sql from './client.js'

const SENSOR_KEY_HASH_MIGRATION = '001_sensor_api_key_hash'
const CITIZEN_ALERT_DRONE_MIGRATION = '002_citizen_alert_drone'
const CITIZEN_ALERT_TANKER_MIGRATION = '003_citizen_alert_tanker'
const CITIZEN_ALERT_EXTINGUISHED_MIGRATION = '004_citizen_alert_extinguished'
const TOWER_ALERT_SENSOR_DATA_MIGRATION = '005_tower_alert_sensor_data'
const VOLUNTEER_PROFILES_MIGRATION = '006_volunteer_profiles'
const PUSH_SUBSCRIPTIONS_MIGRATION = '007_push_subscriptions'
const VOLUNTEER_MISSIONS_MIGRATION = '008_volunteer_missions'
const AIRSPACE_DRONE_MISSIONS_MIGRATION = '009_airspace_drone_missions'
const TOWER_TELEMETRY_MIGRATION = '010_tower_telemetry'
const DISPATCH_AIRSPACE_MISSION_LINKS_MIGRATION = '011_dispatch_airspace_mission_links'
const DRONE_MISSION_BRIDGE_SYNC_MIGRATION = '012_drone_mission_bridge_sync'

export async function runMigrations(database: Sql = sql) {
  await database.begin(async tx => {
    await tx`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `
    const [sensorMigration] = await tx<{ version: string }[]>`
      SELECT version FROM schema_migrations WHERE version = ${SENSOR_KEY_HASH_MIGRATION}
    `
    if (!sensorMigration) {
      await tx`CREATE EXTENSION IF NOT EXISTS pgcrypto`
      await tx`ALTER TABLE sensor_api_keys ADD COLUMN IF NOT EXISTS api_key_hash TEXT`
      await tx`
        DO $migration$
        DECLARE
          crypto_schema TEXT;
        BEGIN
          IF EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_schema = current_schema()
              AND table_name = 'sensor_api_keys'
              AND column_name = 'api_key'
          ) THEN
            SELECT n.nspname INTO crypto_schema
            FROM pg_extension e
            JOIN pg_namespace n ON n.oid = e.extnamespace
            WHERE e.extname = 'pgcrypto';
            IF crypto_schema IS NULL THEN
              RAISE EXCEPTION 'pgcrypto extension is not installed';
            END IF;
            EXECUTE format(
              'UPDATE sensor_api_keys SET api_key_hash = encode(%I.digest(api_key, %L), %L) WHERE api_key_hash IS NULL',
              crypto_schema, 'sha256', 'hex'
            );
            ALTER TABLE sensor_api_keys DROP COLUMN api_key;
          END IF;
        END
        $migration$;
      `
      await tx`CREATE UNIQUE INDEX IF NOT EXISTS sensor_api_keys_hash_idx ON sensor_api_keys(api_key_hash)`
      await tx`ALTER TABLE sensor_api_keys ALTER COLUMN api_key_hash SET NOT NULL`
      await tx`INSERT INTO schema_migrations (version) VALUES (${SENSOR_KEY_HASH_MIGRATION})`
    }

    const [citizenAlertDroneMigration] = await tx<{ version: string }[]>`
      SELECT version FROM schema_migrations WHERE version = ${CITIZEN_ALERT_DRONE_MIGRATION}
    `
    if (!citizenAlertDroneMigration) {
      await tx`ALTER TABLE alerts ADD COLUMN IF NOT EXISTS drone_recon_id INT`
      await tx`ALTER TABLE drones ADD COLUMN IF NOT EXISTS citizen_alert_id INT REFERENCES alerts(id)`
      await tx`
        DO $migration$
        BEGIN
          IF NOT EXISTS (
            SELECT 1 FROM pg_constraint
            WHERE conname = 'fk_alert_drone_recon'
              AND conrelid = 'alerts'::regclass
          ) THEN
            ALTER TABLE alerts ADD CONSTRAINT fk_alert_drone_recon
              FOREIGN KEY (drone_recon_id) REFERENCES drones(id);
          END IF;
        END
        $migration$;
      `
      await tx`INSERT INTO schema_migrations (version) VALUES (${CITIZEN_ALERT_DRONE_MIGRATION})`
    }

    const [citizenAlertTankerMigration] = await tx<{ version: string }[]>`
      SELECT version FROM schema_migrations WHERE version = ${CITIZEN_ALERT_TANKER_MIGRATION}
    `
    if (!citizenAlertTankerMigration) {
      await tx`ALTER TABLE alerts ADD COLUMN IF NOT EXISTS drone_tanker_id INT`
      await tx`
        DO $migration$
        BEGIN
          IF NOT EXISTS (
            SELECT 1 FROM pg_constraint
            WHERE conname = 'fk_alert_drone_tanker'
              AND conrelid = 'alerts'::regclass
          ) THEN
            ALTER TABLE alerts ADD CONSTRAINT fk_alert_drone_tanker
              FOREIGN KEY (drone_tanker_id) REFERENCES drones(id);
          END IF;
        END
        $migration$;
      `
      await tx`INSERT INTO schema_migrations (version) VALUES (${CITIZEN_ALERT_TANKER_MIGRATION})`
    }

    const [citizenAlertExtinguishedMigration] = await tx<{ version: string }[]>`
      SELECT version FROM schema_migrations WHERE version = ${CITIZEN_ALERT_EXTINGUISHED_MIGRATION}
    `
    if (!citizenAlertExtinguishedMigration) {
      await tx`ALTER TABLE alerts DROP CONSTRAINT IF EXISTS alerts_status_check`
      await tx`
        ALTER TABLE alerts
        ADD CONSTRAINT alerts_status_check
        CHECK (status IN ('pending','confirmed','dismissed','extinguished'))
      `
      await tx`INSERT INTO schema_migrations (version) VALUES (${CITIZEN_ALERT_EXTINGUISHED_MIGRATION})`
    }

    // Миграция 005: колони за сензорни данни в tower_alerts
    // smoke_density (0–1 от дим сензор) и temperature (°C от термален сензор)
    const [sensorDataMigration] = await tx<{ version: string }[]>`
      SELECT version FROM schema_migrations WHERE version = ${TOWER_ALERT_SENSOR_DATA_MIGRATION}
    `
    if (!sensorDataMigration) {
      await tx`ALTER TABLE tower_alerts ADD COLUMN IF NOT EXISTS smoke_density FLOAT`
      await tx`ALTER TABLE tower_alerts ADD COLUMN IF NOT EXISTS temperature FLOAT`
      await tx`INSERT INTO schema_migrations (version) VALUES (${TOWER_ALERT_SENSOR_DATA_MIGRATION})`
    }
  })

  await database.begin(async tx => {
    const [migration] = await tx<{ version: string }[]>`
      SELECT version FROM schema_migrations WHERE version = ${VOLUNTEER_PROFILES_MIGRATION}
    `
    if (migration) return

    await tx`
      DO $migration$
      DECLARE
        role_attnum SMALLINT;
        role_check RECORD;
      BEGIN
        SELECT attnum INTO role_attnum
        FROM pg_attribute
        WHERE attrelid = 'users'::regclass
          AND attname = 'role'
          AND NOT attisdropped;

        FOR role_check IN
          SELECT conname
          FROM pg_constraint
          WHERE conrelid = 'users'::regclass
            AND contype = 'c'
            AND role_attnum = ANY(conkey)
        LOOP
          EXECUTE format('ALTER TABLE users DROP CONSTRAINT %I', role_check.conname);
        END LOOP;

        ALTER TABLE users
          ADD CONSTRAINT users_role_check
          CHECK (role IN ('admin', 'dispatcher', 'observer', 'volunteer', 'pilot', 'citizen'));
      END
      $migration$;
    `
    await tx`
      CREATE TABLE IF NOT EXISTS volunteer_profiles (
        user_id INT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        formation_name TEXT,
        zzb_certificate_no TEXT,
        equipment_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        is_verified BOOLEAN NOT NULL DEFAULT false,
        verified_by INT REFERENCES users(id),
        verified_at TIMESTAMPTZ
      )
    `
    await tx`
      CREATE TABLE IF NOT EXISTS drone_operators (
        user_id INT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        gva_operator_id TEXT,
        pilot_license_cat TEXT,
        license_expires_at TIMESTAMPTZ,
        is_verified BOOLEAN NOT NULL DEFAULT false
      )
    `
    await tx`INSERT INTO schema_migrations (version) VALUES (${VOLUNTEER_PROFILES_MIGRATION})`
  })

  await database.begin(async tx => {
    const [migration] = await tx<{ version: string }[]>`
      SELECT version FROM schema_migrations WHERE version = ${PUSH_SUBSCRIPTIONS_MIGRATION}
    `
    if (migration) return

    await tx`
      CREATE TABLE IF NOT EXISTS push_subscriptions (
        id SERIAL PRIMARY KEY,
        expo_push_token TEXT NOT NULL UNIQUE,
        user_id INT REFERENCES users(id) ON DELETE SET NULL,
        device_platform TEXT NOT NULL CHECK (device_platform IN ('ios', 'android')),
        home_geom geometry(Point, 4326),
        radius_km DOUBLE PRECISION NOT NULL CHECK (radius_km > 0 AND radius_km <= 250),
        min_risk_class TEXT,
        is_active BOOLEAN NOT NULL DEFAULT true,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `
    await tx`CREATE INDEX IF NOT EXISTS push_subscriptions_home_geom_idx ON push_subscriptions USING GIST(home_geom)`
    await tx`ALTER TABLE alerts ADD COLUMN IF NOT EXISTS photo_url TEXT`
    await tx`
      ALTER TABLE alerts
      ADD COLUMN IF NOT EXISTS camera_heading_deg DOUBLE PRECISION
        CHECK (camera_heading_deg >= 0 AND camera_heading_deg <= 360)
    `
    await tx`ALTER TABLE alerts ADD COLUMN IF NOT EXISTS client_idempotency_key UUID UNIQUE`
    await tx`INSERT INTO schema_migrations (version) VALUES (${PUSH_SUBSCRIPTIONS_MIGRATION})`
  })

  await database.begin(async tx => {
    const [migration] = await tx<{ version: string }[]>`
      SELECT version FROM schema_migrations WHERE version = ${VOLUNTEER_MISSIONS_MIGRATION}
    `
    if (migration) return

    await tx`
      CREATE TABLE IF NOT EXISTS volunteer_locations (
        user_id INT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        geom geometry(Point, 4326) NOT NULL,
        accuracy_m DOUBLE PRECISION,
        battery_pct DOUBLE PRECISION,
        is_on_duty BOOLEAN NOT NULL DEFAULT false,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `
    await tx`CREATE INDEX IF NOT EXISTS volunteer_locations_geom_idx ON volunteer_locations USING GIST(geom)`
    await tx`
      CREATE TABLE IF NOT EXISTS volunteer_missions (
        id SERIAL PRIMARY KEY,
        alert_id INT NOT NULL REFERENCES alerts(id),
        assigned_to INT NOT NULL REFERENCES users(id),
        status TEXT NOT NULL DEFAULT 'assigned'
          CHECK (status IN ('assigned', 'en_route', 'on_scene', 'completed', 'aborted')),
        accepted_at TIMESTAMPTZ,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `
    await tx`INSERT INTO schema_migrations (version) VALUES (${VOLUNTEER_MISSIONS_MIGRATION})`
  })

  await database.begin(async tx => {
    const [migration] = await tx<{ version: string }[]>`
      SELECT version FROM schema_migrations WHERE version = ${AIRSPACE_DRONE_MISSIONS_MIGRATION}
    `
    if (migration) return

    await tx`
      CREATE TABLE IF NOT EXISTS airspace_zones (
        id SERIAL PRIMARY KEY,
        zone_type TEXT NOT NULL CHECK (zone_type IN ('restricted', 'prohibited', 'danger', 'no_fly')),
        name TEXT NOT NULL,
        geom geometry(MultiPolygon, 4326) NOT NULL,
        valid_from TIMESTAMPTZ,
        valid_until TIMESTAMPTZ,
        is_active BOOLEAN NOT NULL DEFAULT true
      )
    `
    await tx`CREATE INDEX IF NOT EXISTS airspace_zones_geom_idx ON airspace_zones USING GIST(geom)`
    await tx`ALTER TABLE drones ADD COLUMN IF NOT EXISTS gva_registration_no TEXT`
    await tx`ALTER TABLE drones ADD COLUMN IF NOT EXISTS sysid INTEGER`
    await tx`ALTER TABLE drones ADD COLUMN IF NOT EXISTS is_simulated BOOLEAN NOT NULL DEFAULT true`
    await tx`ALTER TABLE drones ADD COLUMN IF NOT EXISTS tank_capacity_ml INTEGER`
    await tx`ALTER TABLE drones ADD COLUMN IF NOT EXISTS battery_pct DOUBLE PRECISION`
    await tx`ALTER TABLE drones ADD COLUMN IF NOT EXISTS last_heartbeat_at TIMESTAMPTZ`
    await tx`
      CREATE TABLE IF NOT EXISTS drone_missions (
        id SERIAL PRIMARY KEY,
        drone_id INT NOT NULL REFERENCES drones(id),
        alert_id INT REFERENCES alerts(id),
        status TEXT NOT NULL DEFAULT 'queued'
          CHECK (status IN (
            'queued', 'dispatched', 'en_route', 'on_station', 'returning',
            'completed', 'aborted_override', 'failed'
          )),
        override_by INT REFERENCES users(id),
        override_reason TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `
    await tx`
      CREATE INDEX IF NOT EXISTS drone_missions_active_idx
      ON drone_missions (drone_id, updated_at DESC)
      WHERE status IN ('queued', 'dispatched', 'en_route', 'on_station', 'returning')
    `
    await tx`INSERT INTO schema_migrations (version) VALUES (${AIRSPACE_DRONE_MISSIONS_MIGRATION})`
  })

  await database.begin(async tx => {
    const [migration] = await tx<{ version: string }[]>`
      SELECT version FROM schema_migrations WHERE version = ${TOWER_TELEMETRY_MIGRATION}
    `
    if (migration) return

    await tx`
      CREATE TABLE IF NOT EXISTS tower_telemetry (
        id SERIAL PRIMARY KEY,
        tower_id INT NOT NULL REFERENCES watch_towers(id) ON DELETE CASCADE,
        recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        payload JSONB NOT NULL DEFAULT '{}'::jsonb
      )
    `
    await tx`
      CREATE INDEX IF NOT EXISTS tower_telemetry_tower_recorded_idx
      ON tower_telemetry (tower_id, recorded_at DESC)
    `
    await tx`ALTER TABLE watch_towers ADD COLUMN IF NOT EXISTS hardware_eui TEXT`
    await tx`ALTER TABLE watch_towers ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ`
    await tx`INSERT INTO schema_migrations (version) VALUES (${TOWER_TELEMETRY_MIGRATION})`
  })

  await database.begin(async tx => {
    const [migration] = await tx<{ version: string }[]>`
      SELECT version FROM schema_migrations WHERE version = ${DISPATCH_AIRSPACE_MISSION_LINKS_MIGRATION}
    `
    if (migration) return

    await tx`ALTER TABLE airspace_zones DROP CONSTRAINT IF EXISTS airspace_zones_zone_type_check`
    await tx`
      ALTER TABLE airspace_zones
      ADD CONSTRAINT airspace_zones_zone_type_check
      CHECK (zone_type IN (
        'restricted', 'prohibited', 'danger', 'no_fly',
        'NOTAM_ACTIVE', 'GVA_RESTRICTED', 'NATURA2000'
      ))
    `
    await tx`
      ALTER TABLE drone_missions
      ADD COLUMN IF NOT EXISTS tower_alert_id INT REFERENCES tower_alerts(id)
    `
    await tx`
      CREATE INDEX IF NOT EXISTS drone_missions_tower_alert_idx
      ON drone_missions (tower_alert_id)
      WHERE tower_alert_id IS NOT NULL
    `
    await tx`INSERT INTO schema_migrations (version) VALUES (${DISPATCH_AIRSPACE_MISSION_LINKS_MIGRATION})`
  })

  await database.begin(async tx => {
    const [migration] = await tx<{ version: string }[]>`
      SELECT version FROM schema_migrations WHERE version = ${DRONE_MISSION_BRIDGE_SYNC_MIGRATION}
    `
    if (migration) return

    await tx`
      ALTER TABLE drone_missions
      ADD COLUMN IF NOT EXISTS bridge_sync_required BOOLEAN NOT NULL DEFAULT false
    `
    await tx`
      CREATE INDEX IF NOT EXISTS drone_missions_bridge_sync_idx
      ON drone_missions (updated_at)
      WHERE bridge_sync_required
    `
    await tx`INSERT INTO schema_migrations (version) VALUES (${DRONE_MISSION_BRIDGE_SYNC_MIGRATION})`
  })
}

if (process.argv[1]?.replaceAll('\\', '/').endsWith('/src/db/migrate.ts')) {
  try {
    await runMigrations()
  } finally {
    await sql.end()
  }
}

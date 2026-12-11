-- B1: Детерминиран генератор на синтетични push_subscriptions
-- Използва сериен номер като seed — setseed() прилага само за random(), не за generate_series.
-- Запуск: psql "$DATABASE_URL" -f b1_seed.sql -v SEED_SIZE=1000
--         psql "$DATABASE_URL" -f b1_seed.sql -v SEED_SIZE=10000
--         psql "$DATABASE_URL" -f b1_seed.sql -v SEED_SIZE=100000
--
-- Пише в отделна dev-схема `bench` и НЕ засяга продукционните данни.

\set ON_ERROR_STOP on

-- ── Инициализация на схемата ─────────────────────────────────────────────────
CREATE SCHEMA IF NOT EXISTS bench;

CREATE TABLE IF NOT EXISTS bench.push_subscriptions_bench (
  id               SERIAL PRIMARY KEY,
  expo_push_token  TEXT UNIQUE NOT NULL,
  home_geom        GEOGRAPHY(Point, 4326) NOT NULL,
  radius_km        FLOAT NOT NULL DEFAULT 50,
  min_risk_class   TEXT,
  is_active        BOOLEAN NOT NULL DEFAULT TRUE
);

-- GiST индекс (тества се)
CREATE INDEX IF NOT EXISTS push_subscriptions_bench_home_geom_idx
  ON bench.push_subscriptions_bench USING GIST(home_geom);

-- ── Почистване на предишни данни ─────────────────────────────────────────────
TRUNCATE bench.push_subscriptions_bench RESTART IDENTITY;

-- ── Генерация (детерминиран seed чрез MD5 на серийния номер) ─────────────────
-- България: lon 22.36–28.61, lat 41.23–44.21
-- Seed: seed = MD5(i::text) за детерминизъм при повторно изпълнение
INSERT INTO bench.push_subscriptions_bench
  (expo_push_token, home_geom, radius_km, min_risk_class, is_active)
SELECT
  'ExponentPushToken[bench_' || LPAD(i::text, 8, '0') || ']',
  ST_SetSRID(
    ST_MakePoint(
      -- lon: 22.36 + детерминистично отместване в [0, 6.25)
      22.36 + (('x' || SUBSTR(MD5(i::text), 1, 8))::bit(32)::bigint % 10000)::float / 1600.0,
      -- lat: 41.23 + детерминистично отместване в [0, 2.98)
      41.23 + (('x' || SUBSTR(MD5(i::text || 'lat'), 1, 8))::bit(32)::bigint % 10000)::float / 3356.0
    ),
    4326
  )::geography,
  25 + (('x' || SUBSTR(MD5(i::text || 'r'), 1, 4))::bit(16)::bigint % 50)::float,  -- radius 25-74 km
  CASE (('x' || SUBSTR(MD5(i::text || 'rsk'), 1, 4))::bit(16)::bigint % 4)
    WHEN 0 THEN NULL
    WHEN 1 THEN 'moderate'
    WHEN 2 THEN 'high'
    ELSE        'extreme'
  END,
  TRUE
FROM generate_series(1, :SEED_SIZE) AS s(i);

SELECT COUNT(*) AS inserted_rows FROM bench.push_subscriptions_bench;

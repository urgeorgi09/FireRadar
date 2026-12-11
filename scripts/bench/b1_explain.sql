-- B1: EXPLAIN (ANALYZE, BUFFERS) за ST_DWithin върху bench.push_subscriptions_bench
-- Тестова точка: центърът на България (42.73, 25.49), радиус 30 km
-- Изпълни СЛЕД b1_seed.sql
--
-- Запуск: psql "$DATABASE_URL" -f b1_explain.sql

\set ON_ERROR_STOP on

-- ═══════════════════════════════════════════════════════════════════
-- 1. С GiST индекс (стандартно поведение)
-- ═══════════════════════════════════════════════════════════════════

\echo '=== GiST Index Scan (default) ==='
EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT)
SELECT id, expo_push_token, min_risk_class
FROM bench.push_subscriptions_bench
WHERE is_active = TRUE
  AND ST_DWithin(
    home_geom,
    ST_SetSRID(ST_MakePoint(25.49, 42.73), 4326)::geography,
    30000
  );

-- ═══════════════════════════════════════════════════════════════════
-- 2. Само Sequential Scan (без индексиране)
-- ═══════════════════════════════════════════════════════════════════

\echo ''
\echo '=== Sequential Scan (enable_indexscan=off) ==='
SET enable_indexscan = off;
SET enable_bitmapscan = off;

EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT)
SELECT id, expo_push_token, min_risk_class
FROM bench.push_subscriptions_bench
WHERE is_active = TRUE
  AND ST_DWithin(
    home_geom,
    ST_SetSRID(ST_MakePoint(25.49, 42.73), 4326)::geography,
    30000
  );

-- Възстанови настройките
RESET enable_indexscan;
RESET enable_bitmapscan;

-- ═══════════════════════════════════════════════════════════════════
-- 3. Брой попадения (проверка на коректността)
-- ═══════════════════════════════════════════════════════════════════

\echo ''
\echo '=== Hit count (should be same for both) ==='
SELECT COUNT(*) AS rows_within_30km
FROM bench.push_subscriptions_bench
WHERE is_active = TRUE
  AND ST_DWithin(
    home_geom,
    ST_SetSRID(ST_MakePoint(25.49, 42.73), 4326)::geography,
    30000
  );

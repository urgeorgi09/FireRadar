# FireRadar — Измервания (Шаблон / Статус)

> Последна актуализация: 2026-12-11
> **СТАТУС: Измерванията не са изпълнени. Скриптовете са готови в `scripts/bench/`.
> Изпълнение изисква работеща PostGIS база и API сървър. Не заменяй TODO с измислени числа.**

---

## 0. Среда

| Параметър | Стойност |
|---|---|
| Дата | TODO |
| Хост ОС | TODO (напр. `Ubuntu 24.04 LTS`) |
| CPU | TODO (напр. `Intel Core i7-12700H, 20 cores`) |
| RAM | TODO (напр. `32 GB DDR5`) |
| Диск | TODO (напр. `512 GB NVMe SSD`) |
| Node.js | TODO (`node --version`) |
| PostgreSQL | TODO (`psql --version`) |
| PostGIS | TODO (`SELECT PostGIS_Full_Version();`) |
| k6 / autocannon | TODO (`k6 version` или `autocannon --version`) |
| Docker Compose | TODO (`docker compose version`) |

---

## B1 — ST_DWithin индексен анализ

**Цел:** сравни Query Plan (GiST Seq Scan) и латентност на `notifySubscribersNear` при 1 k / 10 k / 100 k синтетични абонати.

### Команда за генериране на данни (детерминиран seed)

```bash
# Изпълни след стартиране на dev DB (отделна схема bench_seed_<n>)
psql "$DATABASE_URL" -f scripts/bench/b1_seed.sql -v SEED_SIZE=1000
psql "$DATABASE_URL" -f scripts/bench/b1_seed.sql -v SEED_SIZE=10000
psql "$DATABASE_URL" -f scripts/bench/b1_seed.sql -v SEED_SIZE=100000
```

### Команда за EXPLAIN ANALYZE

```bash
psql "$DATABASE_URL" -f scripts/bench/b1_explain.sql
```

### СУРОВ изход — GiST (1 k абонати)

```
TODO — постави пълния изход на EXPLAIN (ANALYZE, BUFFERS) тук
```

### СУРОВ изход — Seq Scan (1 k абонати, enable_indexscan=off)

```
TODO
```

### СУРОВ изход — GiST (10 k абонати)

```
TODO
```

### СУРОВ изход — Seq Scan (10 k абонати)

```
TODO
```

### СУРОВ изход — GiST (100 k абонати)

```
TODO
```

### СУРОВ изход — Seq Scan (100 k абонати)

```
TODO
```

### Autocannon — POST /push/subscribe (p50 / p99)

```bash
# Изпълни след стартиране на API в dev режим срещу dev DB
autocannon -c 10 -d 30 -m POST \
  -H "Content-Type: application/json" \
  -b '{"expo_push_token":"ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxxxx]","device_platform":"ios","home_lon":23.3219,"home_lat":42.6977,"radius_km":50}' \
  http://localhost:3000/push/subscribe
```

| Размер | p50 (ms) | p99 (ms) | req/s |
|---|---|---|---|
| 1 k абонати | TODO | TODO | TODO |
| 10 k абонати | TODO | TODO | TODO |
| 100 k абонати | TODO | TODO | TODO |

### Интерпретация

TODO (напр. „GiST ускорява с 10× при 100 k реда; при 1 k разликата е пренебрежима")

---

## B2 — E2E латентност sensor → DB → WS → клиент

**Цел:** измери пътя `POST /sensors/tower-alert` → `tower_alerts INSERT` → `realtimeBus.publish` → WebSocket send → клиент получава.

**Бележка:** `InProcessRealtimeBus` е синхронен (EventEmitter в Node.js). Publish и WebSocket send стават в рамките на едно I/O събитие след DB commit. При измерване на различни машини уточни дали часовниците са синхронизирани (NTP / PTP); при разлика > 1 ms резултатите от разнородни машини са ненадеждни.

### Команда

```bash
node scripts/bench/b2_e2e.js --repeats 100 --api http://localhost:3000 --api-key <SENSOR_KEY>
```

### СУРОВ изход (N = 100 повторения)

```
TODO — постави пълния output на скрипта тук
```

| Метрика | Стойност (ms) |
|---|---|
| Медиана | TODO |
| p95 | TODO |
| p99 | TODO |
| Мин | TODO |
| Макс | TODO |
| N успешни / N общо | TODO |
| Часовникова синхронизация | TODO (напр. „една машина; не е необходима") |

### Интерпретация

TODO

---

## B3 — Конкурентен dispatch (нулево дублиране)

**Цел:** N паралелни `POST /drones/dispatch/recon` срещу един и същ tower_alert_id; провери, че точно един дрон е изпратен и нито един не е дублиран.

### Команда

```bash
node scripts/bench/b3_concurrent_dispatch.js --concurrency 20 --tower-alert-id 1 --api http://localhost:3000 --token <JWT>
```

### СУРОВ изход

```
TODO — постави пълния output тук
```

| Метрика | Стойност |
|---|---|
| N паралелни заявки | TODO |
| Успешни dispatches (HTTP 200) | TODO |
| Конфликти (HTTP 409) | TODO |
| Дублирани дронове (drone.id се появява > 1 пъти) | TODO |
| Общо уникални дрона с status=en_route | TODO |

### Интерпретация

TODO

---

## Реални системни метрики

### Брой тестове (команда)

```bash
cd apps/api && pnpm test 2>&1 | tail -20
# shared:
cd packages/shared && pnpm test 2>&1 | tail -10
```

| Пакет | Команда | Брой тестове | Статус |
|---|---|---|---|
| `@fireradar/api` | `pnpm test` в `apps/api/` | TODO | TODO |
| `@fireradar/shared` | `pnpm test` в `packages/shared/` | TODO | TODO |

### Покритие

Няма конфигуриран coverage tool в `apps/api/package.json` (липсва `@vitest/coverage-v8` или `@vitest/coverage-istanbul`).

За да получиш покритие, изпълни:

```bash
cd apps/api
pnpm add -D @vitest/coverage-v8
pnpm vitest run --coverage --config vitest.config.ts
```

| Пакет | Line % | Branch % | Function % |
|---|---|---|---|
| `@fireradar/api` | TODO | TODO | TODO |
| `@fireradar/shared` | TODO | TODO | TODO |

### Размер на данните (команда)

```bash
# CSV от FIRMS
wc -l data/firms_bulgaria_2018_2025.csv

# ML файлове
ls -lh ml/fire_risk.onnx ml/model_meta.json

# DB размер (след docker compose up)
docker compose exec db psql -U fireradar -d fireradar -c "
  SELECT
    schemaname,
    tablename,
    pg_size_pretty(pg_total_relation_size(schemaname||'.'||tablename)) AS total_size,
    pg_total_relation_size(schemaname||'.'||tablename) AS raw_bytes
  FROM pg_tables
  WHERE schemaname = 'public'
  ORDER BY raw_bytes DESC;
"
```

| Ресурс | Команда | Измерена стойност |
|---|---|---|
| Редове в `fires` | `SELECT COUNT(*) FROM fires;` | TODO |
| Редове в `cells` | `SELECT COUNT(*) FROM cells;` | TODO |
| Редове в `risk_forecasts` | `SELECT COUNT(*) FROM risk_forecasts;` | TODO |
| Редове в FIRMS CSV | `wc -l data/firms_bulgaria_2018_2025.csv` | TODO |
| Размер на ONNX модел | `ls -lh ml/fire_risk.onnx` | TODO |

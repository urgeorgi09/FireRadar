# scripts/bench — Benchmark скриптове

Всички скриптове работят **само срещу dev/staging среда**. Не изпълнявай срещу продукция.

## Пререквизити

- Node.js 22+, `ws` npm пакет (`pnpm add -D ws` в root)
- psql CLI, достъп до dev PostgreSQL (`$DATABASE_URL`)
- Работещ API на `http://localhost:3000` (или зададен с `--api`)
- За B2/B3: диспечерски JWT и sensor API ключ от dev базата

## B1 — ST_DWithin индексен анализ

```bash
# 1. Генерирай данни (1 k / 10 k / 100 k абонати в bench схема)
psql "$DATABASE_URL" -f scripts/bench/b1_seed.sql -v SEED_SIZE=1000
psql "$DATABASE_URL" -f scripts/bench/b1_seed.sql -v SEED_SIZE=10000
psql "$DATABASE_URL" -f scripts/bench/b1_seed.sql -v SEED_SIZE=100000

# 2. Пусни EXPLAIN ANALYZE (след всяко seed)
psql "$DATABASE_URL" -f scripts/bench/b1_explain.sql
```

Резултатите се записват в `docs/measurements.md` → секция B1.

## B2 — E2E латентност

Сензорният ключ трябва да е издаден в **локалната** база (POST /sensors/keys с admin JWT).
Скриптът отказва ако `--api` не сочи към `localhost`, `127.0.0.1` или `*.localhost`.

```bash
node scripts/bench/b2_e2e.js \
  --repeats 100 \
  --api http://localhost:3000 \
  --api-key <SENSOR_API_KEY> \
  --ops-token <DISPATCHER_JWT>
```

Сензорен ключ (еднократно):
```bash
# Вземи admin JWT
ADMIN_TOKEN=$(curl -s -X POST http://localhost:3000/auth/login \
  -H 'Content-Type: application/json' \
  -H 'X-Client-Type: mobile' \
  -d '{"email":"admin@example.com","password":"secret"}' | jq -r .access)

# Издай ключ за кула 1
curl -s -X POST http://localhost:3000/sensors/keys \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"tower_id":1,"description":"bench-b2"}' | jq -r .api_key
```

## B3 — Конкурентен dispatch

Идентификационните данни идват от **env променливи** (без резервни стойности).
Скриптът:
1. Влиза с `X-Client-Type: mobile` → взима JWT от тялото (без CSRF).
2. Слага M recon дрона в `idle` чрез `PATCH /drones/:id/status`.
3. Сийдва N > M сигнала чрез dev-only `POST /dev/tower-alert` (отказва нелокална база).
4. Пуска N паралелни dispatch заявки и очаква точно M успеха.
5. N−M отказа трябва да са "Няма свободен дрон" — NOTAM отказ се брои като провал.
6. Проверява `active_mission_id` от `GET /drones` за дублиране.

```bash
BENCH_EMAIL=dispatcher@example.com \
BENCH_PASSWORD=secret \
node scripts/bench/b3_concurrent_dispatch.js \
  --drones 3 \
  --alerts 7 \
  --api http://localhost:3000 \
  --tower-id 1
```

## Бележки

- `b1_seed.sql` пише в схема `bench` — изолирана от продукционните таблици.
- `b2_e2e.js` се нуждае от `ws` (npm); `b3_concurrent_dispatch.js` използва само stdlib.
- И двата скрипта проверяват `--api` хоста при стартиране и излизат с код 1 ако не е local.
- `b3` използва `X-Client-Type: mobile` → JWT в тялото → без CSRF header.

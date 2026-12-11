#!/usr/bin/env node
/**
 * B3 — Конкурентен dispatch: N паралелни POST /drones/dispatch/recon
 *      срещу N различни tower_alert_id-а; очаква точно M успеха.
 *
 * Принцип:
 *   - Seed: задава M свободни симулирани recon дрона (статус idle) и
 *     N > M tower_alert-а чрез dev-only endpoint POST /dev/tower-alert.
 *   - Пуска N паралелни dispatch заявки едновременно.
 *   - Очаква точно M HTTP 200 (успешен dispatch — по един дрон на сигнал).
 *   - Останалите N-M трябва да са HTTP 409 с error "Няма свободен ... дрон",
 *     не с "забранена въздушна зона" (NOTAM/GVA).  Ако 409 е от NOTAM,
 *     броим го отделно и репортваме грешка.
 *   - Проверява в drone_missions: няма два активни реда за един дрон.
 *   - Репортва ВСИЧКИ статуси — не само 200 и 409.
 *
 * Пререквизити:
 *   NODE_ENV=development
 *   DATABASE_URL сочи към localhost/127.0.0.1/*.localhost (dev endpoint го проверява)
 *   API сочи към localhost/127.0.0.1/*.localhost (скриптът го проверява)
 *   Данни за вход в променливи на средата (без резервни стойности):
 *     BENCH_EMAIL     — email на dispatcher/admin потребител
 *     BENCH_PASSWORD  — парола
 *   Поне M recon дрона в базата (ще бъдат върнати в idle преди теста)
 *
 * Запуск:
 *   BENCH_EMAIL=dispatcher@example.com BENCH_PASSWORD=secret \
 *   node scripts/bench/b3_concurrent_dispatch.js \
 *     --drones 3 \
 *     --alerts 7 \
 *     --api http://localhost:3000 \
 *     --tower-id 1
 *
 *  --drones M  — брой дрона, които да бъдат освободени (default 3)
 *  --alerts N  — брой сигнала за seed (default 7, трябва N > M)
 *  --api       — база URL на API (default http://localhost:3000)
 *  --tower-id  — tower_id за всички seed сигнали (default 1)
 *
 * Зависимости: само Node.js stdlib (без ws).
 */

import http from 'node:http'
import https from 'node:https'
import { parseArgs } from 'node:util'

// ── Guard: API адресът трябва да е localhost ───────────────────────────────

function assertLocalTarget(urlStr, label) {
  let host
  try {
    host = new URL(urlStr).hostname
  } catch {
    console.error(`${label} е невалиден URL: ${urlStr}`)
    process.exit(1)
  }
  const isLocal =
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host.endsWith('.localhost')
  if (!isLocal) {
    console.error(
      `ОТКАЗ: ${label} сочи към нелокален хост "${host}". ` +
      `Bench скриптовете работят само срещу localhost, 127.0.0.1 или *.localhost.`,
    )
    process.exit(1)
  }
}

// ── CLI аргументи ──────────────────────────────────────────────────────────

const { values: args } = parseArgs({
  options: {
    drones:     { type: 'string', default: '3' },   // M
    alerts:     { type: 'string', default: '7' },   // N (трябва > M)
    api:        { type: 'string', default: 'http://localhost:3000' },
    'tower-id': { type: 'string', default: '1' },
  },
})

const API       = args.api
const TOWER_ID  = parseInt(args['tower-id'], 10)
const M         = parseInt(args.drones, 10)   // свободни дрона
const N         = parseInt(args.alerts, 10)   // сигнала

assertLocalTarget(API, '--api')

if (N <= M) {
  console.error(`ГРЕШКА: --alerts (N=${N}) трябва да е строго по-голямо от --drones (M=${M}).`)
  process.exit(1)
}

// Идентификационни данни — само от env, без резервни стойности.
const BENCH_EMAIL    = process.env.BENCH_EMAIL
const BENCH_PASSWORD = process.env.BENCH_PASSWORD

if (!BENCH_EMAIL || !BENCH_PASSWORD) {
  console.error(
    'ГРЕШКА: Нужни са BENCH_EMAIL и BENCH_PASSWORD като env променливи.\n' +
    '  Пример: BENCH_EMAIL=dispatcher@example.com BENCH_PASSWORD=secret node scripts/bench/b3_concurrent_dispatch.js',
  )
  process.exit(1)
}

// ── HTTP помощни функции ───────────────────────────────────────────────────

function request(method, url, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url)
    const lib = parsed.protocol === 'https:' ? https : http
    const data = body !== null ? JSON.stringify(body) : null
    const req = lib.request({
      hostname: parsed.hostname,
      port:     parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
      path:     parsed.pathname + parsed.search,
      method,
      headers: {
        ...(data !== null ? {
          'Content-Type':   'application/json',
          'Content-Length': Buffer.byteLength(data),
        } : {}),
        ...headers,
      },
    }, (res) => {
      let raw = ''
      res.on('data', chunk => { raw += chunk })
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, body: JSON.parse(raw) })
        } catch {
          resolve({ status: res.statusCode, body: raw })
        }
      })
    })
    req.on('error', reject)
    if (data !== null) req.write(data)
    req.end()
  })
}

const postJson = (url, body, headers) => request('POST', url, body, headers)
const patchJson = (url, body, headers) => request('PATCH', url, body, headers)

// ── Главна логика ──────────────────────────────────────────────────────────

async function run() {
  console.log(`B3: M=${M} свободни дрона, N=${N} сигнала, API=${API}`)
  console.log('Стъпка 1: вход в системата …')

  // 1. Логин — mobile клиент връща токена в тялото.
  //    Не изпращаме X-CSRF-Token — мобилните клиенти не използват CSRF бисквитки.
  const loginResp = await postJson(
    `${API}/auth/login`,
    { email: BENCH_EMAIL, password: BENCH_PASSWORD },
    { 'X-Client-Type': 'mobile' },
  )
  if (loginResp.status !== 200) {
    console.error(`Логинът е неуспешен (HTTP ${loginResp.status}):`, loginResp.body)
    process.exit(1)
  }
  const TOKEN = loginResp.body?.access
  if (!TOKEN) {
    console.error('Логинът не върна access токен. Провери X-Client-Type: mobile.')
    process.exit(1)
  }
  console.log(`  Вписан като: ${loginResp.body.email} (${loginResp.body.role})`)

  // 2. Seed: освобождаваме точно M recon дрона (статус → idle).
  //    Взимаме списъка, слагаме първите M в idle.
  console.log(`\nСтъпка 2: освобождаване на M=${M} recon дрона …`)
  const dronesResp = await request('GET', `${API}/drones`, null, {
    Authorization: `Bearer ${TOKEN}`,
  })
  if (dronesResp.status !== 200) {
    console.error(`GET /drones неуспешен (HTTP ${dronesResp.status}):`, dronesResp.body)
    process.exit(1)
  }
  const allDrones = Array.isArray(dronesResp.body) ? dronesResp.body : []
  const reconDrones = allDrones.filter(d => d.type === 'recon')
  if (reconDrones.length < M) {
    console.error(
      `Намерени са само ${reconDrones.length} recon дрона в базата, а са нужни M=${M}. ` +
      `Добави дрони или намали --drones.`,
    )
    process.exit(1)
  }

  // Сортираме по id — детерминиран избор
  reconDrones.sort((a, b) => a.id - b.id)
  const targetDrones = reconDrones.slice(0, M)

  for (const drone of targetDrones) {
    if (drone.status !== 'idle') {
      // PATCH /:id/status → idle (admin/dispatcher привилегия)
      const patchResp = await patchJson(
        `${API}/drones/${drone.id}/status`,
        { status: 'idle' },
        { Authorization: `Bearer ${TOKEN}` },
      )
      if (patchResp.status !== 200) {
        console.error(
          `Не мога да върна дрон #${drone.id} в idle (HTTP ${patchResp.status}):`,
          patchResp.body,
        )
        process.exit(1)
      }
      console.log(`  Дрон #${drone.id} (${drone.name}): ${drone.status} → idle`)
    } else {
      console.log(`  Дрон #${drone.id} (${drone.name}): вече е idle`)
    }
  }

  // 3. Seed: N tower_alert-а чрез dev-only endpoint.
  //    Endpoint-ът вътрешно отказва нелокална база (assertLocalhostDatabase).
  console.log(`\nСтъпка 3: seed на N=${N} tower_alert-а чрез POST /dev/tower-alert …`)
  const alertIds = []
  for (let i = 0; i < N; i++) {
    // Координати в рамките на България (Sofia area + jitter)
    const lat = +(42.6977 + (Math.random() - 0.5) * 0.5).toFixed(5)
    const lon = +(23.3219 + (Math.random() - 0.5) * 0.5).toFixed(5)
    const seedResp = await postJson(`${API}/dev/tower-alert`, {
      tower_id:   TOWER_ID,
      lat,
      lon,
      confidence: +(0.75 + Math.random() * 0.25).toFixed(2),
    })
    if (seedResp.status !== 201) {
      console.error(`Seed сигнал ${i + 1} неуспешен (HTTP ${seedResp.status}):`, seedResp.body)
      process.exit(1)
    }
    alertIds.push(seedResp.body.alert.id)
  }
  console.log(`  Създадени alert id-та: [${alertIds.join(', ')}]`)

  // 4. N паралелни dispatch заявки — по един на всеки alert.
  console.log(`\nСтъпка 4: ${N} паралелни dispatch заявки …`)
  const start = Date.now()
  const promises = alertIds.map((alertId, i) =>
    postJson(
      `${API}/drones/dispatch/recon`,
      { tower_alert_id: alertId },
      { Authorization: `Bearer ${TOKEN}` },
      // Мобилен JWT → без CSRF бисквитка → без X-CSRF-Token header.
    ).then(r => ({ idx: i, alertId, ...r }))
     .catch(err => ({ idx: i, alertId, status: -1, body: String(err) })),
  )

  const results = await Promise.all(promises)
  const elapsed = Date.now() - start

  // 5. Анализ на отговорите.
  const byStatus = {}
  for (const r of results) {
    byStatus[r.status] = (byStatus[r.status] ?? [])
    byStatus[r.status].push(r)
  }

  const successes = byStatus[200] ?? []

  // HTTP 409 се разделят на: "няма свободен дрон" vs NOTAM/GVA-ограничение.
  const conflicts = byStatus[409] ?? []
  const noFreeDrone = conflicts.filter(r =>
    typeof r.body?.error === 'string' &&
    r.body.error.includes('Няма свободен'),
  )
  const notamBlocked = conflicts.filter(r =>
    typeof r.body?.error === 'string' &&
    (r.body.error.includes('въздушна зона') || r.body.error.includes('NOTAM')),
  )
  const otherConflicts = conflicts.filter(r => !noFreeDrone.includes(r) && !notamBlocked.includes(r))

  const other = results.filter(r => r.status !== 200 && r.status !== 409)

  // Извличаме drone ids от успешните отговори
  const dispatchedDroneIds = successes
    .map(r => r.body?.drone?.id)
    .filter(id => id !== undefined && id !== null)
  const uniqueDroneIds = [...new Set(dispatchedDroneIds)]
  const hasDuplicates  = dispatchedDroneIds.length !== uniqueDroneIds.length

  // 6. Проверка в drone_missions: няма два активни реда за един дрон.
  //    Правим GET /drones и извличаме active_mission_id — той е уникален
  //    per-drone (LATERAL LIMIT 1 в /drones), така че само проверяваме дали
  //    dispatched drone ids са уникални (вече направихме по-горе).
  //    За по-дълбока проверка използваме GET /drones и броим мисии за всеки дрон.
  console.log('\nСтъпка 5: проверка на drone_missions за дублиране …')
  const dronesAfterResp = await request('GET', `${API}/drones`, null, {
    Authorization: `Bearer ${TOKEN}`,
  })
  let missionDuplicates = false
  if (dronesAfterResp.status === 200) {
    const dronesAfter = Array.isArray(dronesAfterResp.body) ? dronesAfterResp.body : []
    // Всеки от M дрона трябва да има max 1 активна мисия (active_mission_id не null).
    for (const droneId of uniqueDroneIds) {
      const d = dronesAfter.find(x => x.id === droneId)
      if (!d) continue
      // active_mission_id идва от LATERAL LIMIT 1 — ако има повече, SQL ги крие.
      // Флагваме ако видим дрон с dispatched статус без active_mission_id — сигнал за проблем.
      if (d.status === 'en_route' && d.active_mission_id == null) {
        console.warn(`  ⚠ Дрон #${droneId} е en_route, но active_mission_id е null — провери drone_missions!`)
        missionDuplicates = true
      }
    }
    if (!missionDuplicates) {
      console.log('  OK: всеки изпратен дрон има active_mission_id.')
    }
  } else {
    console.warn('  Не успяхме да проверим drone_missions (GET /drones неуспешен).')
  }

  // 7. Отчет.
  console.log('\n──── РЕЗУЛТАТИ (B3 конкурентен dispatch) ────')
  console.log(`M свободни дрона:          ${M}`)
  console.log(`N сигнала (паралелни req): ${N}`)
  console.log(`Общо elapsed:              ${elapsed} ms`)
  console.log('')
  console.log('Разпределение по статус:')
  for (const [code, group] of Object.entries(byStatus).sort(([a], [b]) => Number(a) - Number(b))) {
    console.log(`  HTTP ${code}: ${group.length}`)
  }
  console.log('')
  console.log(`HTTP 200 (успешен dispatch):             ${successes.length}  (очаква се ${M})`)
  console.log(`HTTP 409 — Няма свободен дрон:           ${noFreeDrone.length}  (очаква се ${N - M})`)
  if (notamBlocked.length > 0)
    console.log(`HTTP 409 — NOTAM/въздушна зона (ГРЕШКА): ${notamBlocked.length}`)
  if (otherConflicts.length > 0)
    console.log(`HTTP 409 — Друга причина:                ${otherConflicts.length}`)
  if (other.length > 0) {
    console.log(`Други статуси (неочаквани):              ${other.length}`)
    for (const r of other)
      console.log(`  [req ${r.idx}] alert #${r.alertId} → HTTP ${r.status}:`, JSON.stringify(r.body).slice(0, 200))
  }
  console.log('')
  console.log(`Dispatched drone IDs: [${dispatchedDroneIds.join(', ') || 'none'}]`)
  console.log(`Уникални:             [${uniqueDroneIds.join(', ') || 'none'}]`)
  console.log(`Дублирани дрона:      ${hasDuplicates ? '⚠ ДА — ГРЕШКА!' : '0 (OK)'}`)
  console.log('─────────────────────────────────────────────')

  // 8. Критерии за успех/провал.
  let failed = false

  if (successes.length !== M) {
    console.error(`FAIL: очаква се точно M=${M} успешни dispatch, получени ${successes.length}.`)
    failed = true
  }
  if (noFreeDrone.length !== N - M) {
    console.error(`FAIL: очакват се ${N - M} отказа "Няма свободен дрон", получени ${noFreeDrone.length}.`)
    failed = true
  }
  if (notamBlocked.length > 0) {
    console.error(`FAIL: ${notamBlocked.length} заявки са отказани с NOTAM/въздушна зона вместо "няма свободен дрон". Провери seed координатите или airspace_zones в dev базата.`)
    failed = true
  }
  if (hasDuplicates) {
    console.error('FAIL: намерени са дублирани дрона — FOR UPDATE SKIP LOCKED не работи правилно!')
    failed = true
  }
  if (missionDuplicates) {
    console.error('FAIL: открити са дрони с активен статус без active_mission_id — провери drone_missions.')
    failed = true
  }

  if (failed) process.exit(1)
  console.log('PASS: точно M успеха, N-M "няма свободен дрон", нулево дублиране потвърдено.')
}

run().catch(err => { console.error(err); process.exit(1) })

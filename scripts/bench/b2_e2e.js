#!/usr/bin/env node
/**
 * B2 — E2E латентност: sensor POST → DB INSERT → WebSocket клиент
 *
 * Принцип:
 *   1. Отваря WebSocket /ws/ops (ops channel) с диспечерски JWT.
 *   2. Записва t0 = Date.now() непосредствено преди POST /sensors/tower-alert.
 *   3. При получаване на tower.alert.created по WS записва t1 = Date.now().
 *   4. Latency = t1 - t0.
 *   5. Повтаря N пъти и отчита медиана, p95, p99, мин, макс.
 *
 * Ограничения на часовниковата синхронизация:
 *   t0 и t1 са от ЕДИН процес на ЕДНА машина → Date.now() е самосъгласуван.
 *   Ако API е на друга машина, измерването включва NTP отклонение; уточни го.
 *
 * Запуск:
 *   node scripts/bench/b2_e2e.js \
 *     --repeats 100 \
 *     --api http://localhost:3000 \
 *     --api-key <SENSOR_API_KEY> \
 *     --ops-token <DISPATCHER_JWT>
 *
 * Сензорният ключ трябва да е издаден от локалната база (POST /sensors/keys,
 * admin JWT).  Не поддържаме резервни стойности за ключа — изисква се изрично.
 *
 * Зависимости (само Node.js stdlib + ws):
 *   pnpm add -D ws   (или: npm install ws --no-save)
 */

import { parseArgs } from 'node:util'
import http from 'node:http'
import https from 'node:https'
import { WebSocket } from 'ws'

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
    repeats:     { type: 'string',  default: '50' },
    api:         { type: 'string',  default: 'http://localhost:3000' },
    'api-key':   { type: 'string',  default: '' },
    'ops-token': { type: 'string',  default: '' },
    'tower-id':  { type: 'string',  default: '1' },   // tower_id за демо сензора
    delay:       { type: 'string',  default: '200' },  // ms между итерациите
  },
})

const REPEATS    = parseInt(args.repeats, 10)
const API        = args.api
const TOWER_ID   = args['tower-id']
const DELAY_MS   = parseInt(args.delay, 10)

// Guard — изход преди да правим каквито и да е заявки
assertLocalTarget(API, '--api')

// Сензорният ключ е тестов, издаден в локалната база (POST /sensors/keys, admin JWT).
// Не поддържаме резервни стойности — изисква се изрично подаване.
const API_KEY   = args['api-key']
const OPS_TOKEN = args['ops-token']

if (!API_KEY || !OPS_TOKEN) {
  console.error(
    'Трябват --api-key и --ops-token.\n' +
    '  Сензорен ключ: POST /sensors/keys (admin JWT) → локална база.\n' +
    '  Диспечерски JWT: POST /auth/login (X-Client-Type: mobile).',
  )
  process.exit(1)
}

// ── Помощни функции ────────────────────────────────────────────────────────

function percentile(sortedArr, p) {
  const idx = Math.ceil((p / 100) * sortedArr.length) - 1
  return sortedArr[Math.max(0, idx)]
}

function median(sortedArr) {
  const mid = Math.floor(sortedArr.length / 2)
  return sortedArr.length % 2 !== 0
    ? sortedArr[mid]
    : (sortedArr[mid - 1] + sortedArr[mid]) / 2
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function postJson(url, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url)
    const lib = parsed.protocol === 'https:' ? https : http
    const data = JSON.stringify(body)
    const req = lib.request({
      hostname: parsed.hostname,
      port:     parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
      path:     parsed.pathname + parsed.search,
      method:   'POST',
      headers: {
        'Content-Type':   'application/json',
        'Content-Length': Buffer.byteLength(data),
        ...headers,
      },
    }, (res) => {
      let raw = ''
      res.on('data', chunk => { raw += chunk })
      res.on('end', () => resolve({ status: res.statusCode, body: raw }))
    })
    req.on('error', reject)
    req.write(data)
    req.end()
  })
}

// ── Главна логика ──────────────────────────────────────────────────────────

async function run() {
  const wsUrl = API.replace(/^http/, 'ws') + '/ws/ops'
  console.log(`Connecting to ${wsUrl} …`)

  const ws = new WebSocket(wsUrl, {
    headers: { Authorization: `Bearer ${OPS_TOKEN}` },
  })

  await new Promise((resolve, reject) => {
    ws.once('open',  resolve)
    ws.once('error', reject)
  })
  console.log('WebSocket connected.')

  const latencies = []

  // Брои всички не-200 отговори по статус код — не ги изключваме от репорта,
  // но ги отделяме за да не изкривяват p95/p99 (само успешните влизат там).
  const nonSuccessCount = {}
  let wsTimeouts = 0

  let pending = null  // { resolve, t0 }

  ws.on('message', (raw) => {
    const t1 = Date.now()
    if (!pending) return
    try {
      const event = JSON.parse(raw.toString())
      if (event.type === 'tower.alert.created') {
        const latency = t1 - pending.t0
        pending.resolve(latency)
        pending = null
      }
    } catch { /* ignore parse errors */ }
  })

  for (let i = 0; i < REPEATS; i++) {
    const lat  = 42.6977 + (Math.random() - 0.5) * 0.08
    const lon  = 23.3219 + (Math.random() - 0.5) * 0.08
    const conf = +(0.70 + Math.random() * 0.30).toFixed(2)

    const latencyPromise = new Promise((resolve) => {
      pending = { resolve, t0: Date.now() }
    })

    // POST /sensors/tower-alert
    const t0 = Date.now()
    pending.t0 = t0  // reset to after Promise creation overhead
    const resp = await postJson(`${API}/sensors/tower-alert`, { lat, lon, confidence: conf }, {
      'X-API-Key': API_KEY,
    })

    if (resp.status !== 200) {
      // Броим по статус — 429 (rate limit), 401, 400 и т.н.
      nonSuccessCount[resp.status] = (nonSuccessCount[resp.status] ?? 0) + 1
      console.warn(`[${i + 1}] HTTP ${resp.status}: ${resp.body.slice(0, 120)}`)
      pending = null
      await sleep(DELAY_MS)
      continue
    }

    // Чакаме WS събитие (timeout 5 s)
    const timeoutId = setTimeout(() => {
      if (pending) {
        pending.resolve(null)
        pending = null
      }
    }, 5000)

    const latency = await latencyPromise
    clearTimeout(timeoutId)

    if (latency === null) {
      console.warn(`[${i + 1}] WS event timeout`)
      wsTimeouts++
    } else {
      latencies.push(latency)
      process.stdout.write(`[${i + 1}/${REPEATS}] ${latency} ms\n`)
    }

    await sleep(DELAY_MS)
  }

  ws.close()

  if (latencies.length === 0) {
    console.error('Няма успешни измервания.')
    process.exit(1)
  }

  latencies.sort((a, b) => a - b)

  const totalNonSuccess = Object.values(nonSuccessCount).reduce((s, n) => s + n, 0)

  console.log('\n──── РЕЗУЛТАТИ (B2 E2E латентност) ────')
  console.log(`Общо итерации:   ${REPEATS}`)
  console.log(`Успешни (200):   ${latencies.length}`)
  if (totalNonSuccess > 0) {
    console.log(`Не-200 отговори: ${totalNonSuccess}`)
    for (const [code, cnt] of Object.entries(nonSuccessCount).sort()) {
      const label = code === '429' ? ' ← rate limit' : ''
      console.log(`  HTTP ${code}: ${cnt}${label}`)
    }
    console.log('  (не-200 са изключени от латентностните метрики)')
  } else {
    console.log('Не-200 отговори: 0')
  }
  console.log(`WS timeouts:     ${wsTimeouts}`)
  console.log('')
  console.log(`Мин:        ${latencies[0]} ms`)
  console.log(`Медиана:    ${median(latencies)} ms`)
  console.log(`p95:        ${percentile(latencies, 95)} ms`)
  console.log(`p99:        ${percentile(latencies, 99)} ms`)
  console.log(`Макс:       ${latencies[latencies.length - 1]} ms`)
  console.log('Часовникова синхронизация: един процес, една машина — NTP не е необходим.')
  console.log('Ако API е на отделна машина, добави бележка за NTP отклонение.')
  console.log('────────────────────────────────────────')
}

run().catch(err => { console.error(err); process.exit(1) })

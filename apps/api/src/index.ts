// FireRadar, Copyright (C) 2026 Георги Урумов
// SPDX-License-Identifier: AGPL-3.0-only

import Fastify from 'fastify'
import cors from '@fastify/cors'
import jwt from '@fastify/jwt'
import helmet from '@fastify/helmet'
import rateLimit from '@fastify/rate-limit'
import cookie from '@fastify/cookie'
import websocket from '@fastify/websocket'
import 'dotenv/config'

import authRoutes    from './routes/auth.js'
import riskRoutes   from './routes/risk.js'
import alertRoutes  from './routes/alerts.js'
import towerRoutes  from './routes/towers.js'
import droneRoutes  from './routes/drones.js'
import volunteerRoutes from './routes/volunteers.js'
import adminRoutes  from './routes/admin.js'
import sensorRoutes from './routes/sensors.js'
import pushRoutes from './routes/push.js'
import realtimeRoutes from './routes/realtime.js'
import devRoutes    from './routes/dev.js'
import { generateCells }   from './jobs/generateCells.js'
import { importFires }     from './jobs/importFires.js'
import { updateForecasts } from './jobs/updateForecasts.js'
import { loadModel }       from './services/model.js'
import { runMigrations } from './db/migrate.js'
import { recoverDrones } from './jobs/recoverDrones.js'
import { importRecentFires } from './jobs/importRecentFires.js'
import { getAllowedOrigins } from './config.js'
import { registerSwagger } from './plugins/swagger.js'

const jwtSecret = process.env.JWT_SECRET
if (!jwtSecret || jwtSecret.length < 32) {
  console.error(
    'FATAL: JWT_SECRET е незададен или е по-кратък от 32 символа. ' +
    'Задай силна тайна в .env и рестартирай сървъра.'
  )
  process.exit(1)
}

// Service token validation — fail closed in production
const serviceToken = process.env.API_SERVICE_TOKEN
if (process.env.NODE_ENV === 'production') {
  if (!serviceToken) {
    console.error(
      'FATAL: API_SERVICE_TOKEN е незададен в production. ' +
      'Bridge-facing endpoints (/drones/telemetry, /lost, /missions/:id/bridge-ack) ' +
      'ще отказват всички заявки. Задай токен в .env или спри bridge услугата.'
    )
    // We log the error but do NOT exit — the bridge endpoints themselves fail closed.
    // Exiting here would take down the entire API if the bridge is not deployed.
  }
} else {
  if (!serviceToken) {
    console.warn(
      'WARN: API_SERVICE_TOKEN не е зададен (не-production среда). ' +
      'Bridge-facing endpoints са достъпни без токен — задай в .env за реален тест.'
    )
  }
}

const trustedProxies = process.env.TRUST_PROXY?.split(',').map(value => value.trim()).filter(Boolean) ?? []
const app = Fastify({
  logger: {
    redact: {
      paths: ['req.headers.authorization', 'req.headers.x-api-key', 'req.body', 'res.headers["set-cookie"]'],
      censor: '[REDACTED]',
    },
  },
  trustProxy: trustedProxies.length ? trustedProxies : false,
})

await app.register(helmet, {
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", 'data:', 'https:'],
      connectSrc: ["'self'"],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      frameAncestors: ["'none'"],
    },
  },
})

// Глобален rate limit — 200 req/min
await app.register(rateLimit, { max: 200, timeWindow: '1 minute' })

// Бисквитки — необходими за httpOnly JWT auth
await app.register(cookie, {
  secret: jwtSecret,
  parseOptions: {},
})

// CORS — разрешаваме само нашия фронт-енд
const allowedOrigins = getAllowedOrigins()
await app.register(cors, {
  origin: (origin, cb) => {
    if (!origin || allowedOrigins.includes(origin)) return cb(null, true)
    cb(new Error('Not allowed by CORS'), false)
  },
  credentials: true,   // необходимо за Set-Cookie с credentials: 'include'
})

// Краткосрочен access token; активният статус се проверява при всяка екипна заявка.
await app.register(jwt, {
  secret: jwtSecret,
  sign: { expiresIn: '15m' },
})

await app.register(websocket, { options: { maxPayload: 4 * 1024 } })
await app.register(realtimeRoutes, { allowedOrigins })

await registerSwagger(app)

await app.register(authRoutes,   { prefix: '/auth' })
await app.register(riskRoutes,   { prefix: '/risk' })
await app.register(alertRoutes,  { prefix: '/alerts' })
await app.register(towerRoutes,  { prefix: '/towers' })
await app.register(droneRoutes,  { prefix: '/drones' })
await app.register(volunteerRoutes, { prefix: '/volunteers' })
await app.register(adminRoutes,  { prefix: '/admin' })
await app.register(sensorRoutes, { prefix: '/sensors' })
await app.register(pushRoutes,  { prefix: '/push' })

// Dev-only seed endpoints — два слоя защита:
//   1. NODE_ENV !== 'production': плъгинът изобщо не се зарежда в production.
//   2. assertLocalhostDatabase() вътре в devRoutes: хвърля при нелокален DATABASE_URL
//      (hostname се парсира с new URL() — подвеждащи query-param трикове не минават).
//   3. devGuard preHandler: заявки от не-loopback адрес без валиден DEV_SEED_KEY → 404.
if (process.env.NODE_ENV !== 'production') {
  try {
    await app.register(devRoutes, { prefix: '/dev' })
    app.log.info('Dev seed endpoints регистрирани на /dev/*')
  } catch (err) {
    app.log.warn({ err }, 'Dev seed endpoints не са регистрирани (нелокална база?)')
  }
}

app.get('/health', async () => ({ status: 'ok', time: new Date().toISOString() }))

const port = Number(process.env.PORT ?? 3000)
await runMigrations()
const reportBridgeRecoveryError = (err: unknown, missionId: number) =>
  app.log.error({ err, missionId }, 'Грешка при синхронизация на мисия с моста')
await recoverDrones({ onBridgeError: reportBridgeRecoveryError })
const droneRecoveryInterval = setInterval(() => {
  void recoverDrones({ onBridgeError: reportBridgeRecoveryError })
    .catch(err => app.log.error({ err }, 'Грешка при възстановяване на дроновите мисии'))
}, 30_000)
droneRecoveryInterval.unref()
app.addHook('onClose', async () => clearInterval(droneRecoveryInterval))
// Зареждаме модела ПРЕДИ listen — иначе заявките пристигат преди ONNX сесията да е готова
await loadModel()
await app.listen({ port, host: '0.0.0.0' })

// Останалите jobs вървят след listen (не блокират API отговорите)
try {
  await importFires()
  await generateCells()
  await updateForecasts()
} catch (err) {
  app.log.error('Грешка при инициализация: ' + err)
}

let recentFirmsImportRunning = false
const runRecentFirmsImport = async () => {
  if (recentFirmsImportRunning) {
    app.log.warn('Пропускам FIRMS обновяването: предишната задача още работи.')
    return
  }
  recentFirmsImportRunning = true
  try {
    await importRecentFires()
  } catch (err) {
    app.log.error({ err }, 'Грешка при запис на FIRMS засичанията')
  } finally {
    recentFirmsImportRunning = false
  }
}
void runRecentFirmsImport()
setInterval(() => { void runRecentFirmsImport() }, 60 * 60 * 1000)

setInterval(async () => {
  try { await updateForecasts() }
  catch (err) { app.log.error('Грешка при обновяване: ' + err) }
}, 60 * 60 * 1000)

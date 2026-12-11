/**
 * Live E2E тестове — изискват работещ dev стек и реална база.
 * Playwright проект: "live" (вж. playwright.config.ts).
 *
 * Всички credentials идват само от env vars — нищо твърдо кодирано.
 * Guard: BASE_URL трябва да сочи към localhost / 127.0.0.1 / *.localhost.
 * Ако липсва env var → test.skip с ясно съобщение.
 */
import { test, expect, type APIRequestContext } from '@playwright/test'
function requireEnv(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`Липсва променлива на средата ${name}`)
  return value
}

// ── Guard: забранява насочване към production ─────────────────────────────────

const BASE_URL = process.env.E2E_BASE_URL ?? 'http://admin.localhost:15174'
const API_URL  = process.env.E2E_API_URL  ?? 'http://localhost:13002'

function assertLocalhostOnly(url: string, varName: string) {
  const host = new URL(url).hostname
  const ok = host === 'localhost' || host === '127.0.0.1' || host.endsWith('.localhost')
  if (!ok) throw new Error(
    `${varName}="${url}" сочи към "${host}". Live тестовете работят само срещу localhost / *.localhost. ` +
    'Задайте E2E_BASE_URL и E2E_API_URL да сочат към локалния стек.',
  )
}
assertLocalhostOnly(BASE_URL, 'E2E_BASE_URL')
assertLocalhostOnly(API_URL, 'E2E_API_URL')

// ── Helpers за env vars ───────────────────────────────────────────────────────

function envOrSkip(name: string): string {
  const v = process.env[name]
  if (!v) test.skip(true, `Липсва env var ${name} — пропускаме live теста`)
  return v!
}

// ── API login helper ──────────────────────────────────────────────────────────
//
// Връща csrfToken, извлечен от XSRF-TOKEN бисквитката, зададена при логин.
// Всяка мутираща заявка с cookie auth трябва да го изпрати в X-CSRF-Token header.

async function apiLogin(
  request: APIRequestContext,
  email: string,
  password: string,
): Promise<{ csrfToken: string }> {
  const res = await request.post(`${API_URL}/auth/login`, {
    data: { email, password },
  })
  expect(res.ok(), `Login failed for ${email}: ${res.status()} ${await res.text()}`).toBeTruthy()

  // XSRF-TOKEN е readable бисквитка (httpOnly: false), изпратена при логин.
  // Playwright я съхранява в cookie jar — четем я от Set-Cookie header.
  const setCookieHeader = res.headers()['set-cookie'] ?? ''
  const match = setCookieHeader.match(/XSRF-TOKEN=([^;,\s]+)/)
  const csrfToken = match?.[1] ?? ''
  expect(
    csrfToken.length,
    'XSRF-TOKEN не е намерен в Set-Cookie след логин — провери auth.ts',
  ).toBeGreaterThan(0)

  return { csrfToken }
}

// ── Тест 1: Admin логин и достъп до /admin ────────────────────────────────────

test('admin логин навигира към /admin', async ({ page }) => {
  const email    = envOrSkip('E2E_ADMIN_EMAIL')
  const password = envOrSkip('E2E_ADMIN_PASSWORD')
  await page.goto(`${BASE_URL}/login`)
  await page.getByPlaceholder('Имейл').fill(email)
  await page.getByPlaceholder('Парола').fill(password)
  await page.getByRole('button', { name: 'Вход' }).click()
  await page.waitForURL(`${BASE_URL}/admin`, { timeout: 15_000 })
  await expect(page.getByRole('heading', { name: /Администраторски панел/ })).toBeVisible({ timeout: 10_000 })
})

// ── Тест 2: Dispatcher логин и достъп до /operations ─────────────────────────

test('dispatcher логин навигира към /operations', async ({ page }) => {
  const email    = envOrSkip('E2E_DISPATCHER_EMAIL')
  const password = envOrSkip('E2E_DISPATCHER_PASSWORD')
  await page.goto(`${BASE_URL}/login`)
  await page.getByPlaceholder('Имейл').fill(email)
  await page.getByPlaceholder('Парола').fill(password)
  await page.getByRole('button', { name: 'Вход' }).click()
  await page.waitForURL(`${BASE_URL}/operations`, { timeout: 15_000 })
  await expect(page.getByRole('heading', { name: /Оперативен панел/ })).toBeVisible({ timeout: 10_000 })
})

// ── Тест 3: GET /api/health връща 200 ────────────────────────────────────────

test('GET /api/health връща 200', async ({ request }) => {
  const res = await request.get(`${API_URL}/health`)
  expect(res.status()).toBe(200)
  const body = await res.json()
  expect(body).toHaveProperty('status', 'ok')
})

// ── Тест 4: Анонимен достъп до /risk/cells ───────────────────────────────────

test('GET /risk/cells е публичен и връща масив', async ({ request }) => {
  const res = await request.get(`${API_URL}/risk/cells`)
  expect(res.status()).toBe(200)
  const body = await res.json()
  expect(Array.isArray(body)).toBe(true)
  expect(body.length).toBeGreaterThan(0)
})

// ── Тест 5: Неоторизиран достъп до /admin/stats → 401 ────────────────────────

test('GET /admin/stats без токен → 401', async ({ request }) => {
  const res = await request.get(`${API_URL}/admin/stats`)
  expect(res.status()).toBe(401)
})

// ── Тест 6: Admin вижда stats с push_subscribers ─────────────────────────────

test('admin GET /admin/stats съдържа push_subscribers', async ({ request }) => {
  const email    = envOrSkip('E2E_ADMIN_EMAIL')
  const password = envOrSkip('E2E_ADMIN_PASSWORD')
  await apiLogin(request, email, password)
  const res = await request.get(`${API_URL}/admin/stats`)
  expect(res.status()).toBe(200)
  const body = await res.json()
  expect(body).toHaveProperty('push_subscribers')
  expect(body).toHaveProperty('total_users')
})

// ── Тест 7: POST /admin/airspace създава зона; DELETE я трие ─────────────────

test('admin създава NOTAM зона и я изтрива', async ({ request }) => {
  const email    = envOrSkip('E2E_ADMIN_EMAIL')
  const password = envOrSkip('E2E_ADMIN_PASSWORD')
  const { csrfToken } = await apiLogin(request, email, password)

  const zoneName = `E2E-NOTAM-${Date.now()}`
  const geometry = {
    type: 'Polygon',
    coordinates: [[
      [23.27, 42.64],
      [23.30, 42.64],
      [23.30, 42.67],
      [23.27, 42.67],
      [23.27, 42.64],
    ]],
  }
  const validUntil = new Date(Date.now() + 3_600_000).toISOString()

  // Създаване — мутираща заявка с cookie auth изисква X-CSRF-Token
  const createRes = await request.post(`${API_URL}/admin/airspace`, {
    data: { name: zoneName, geometry, valid_until: validUntil },
    headers: { 'X-CSRF-Token': csrfToken },
  })
  expect(createRes.status()).toBe(201)
  const zone = await createRes.json() as { id: number; name: string }
  expect(zone).toHaveProperty('id')
  expect(zone.name).toBe(zoneName)

  // Изтриване
  const deleteRes = await request.delete(`${API_URL}/admin/airspace/${zone.id}`, {
    headers: { 'X-CSRF-Token': csrfToken },
  })
  expect(deleteRes.status()).toBe(200)
  const deleted = await deleteRes.json() as { id: number }
  expect(deleted.id).toBe(zone.id)

  // Повторно изтриване → 404
  const deleteAgain = await request.delete(`${API_URL}/admin/airspace/${zone.id}`, {
    headers: { 'X-CSRF-Token': csrfToken },
  })
  expect(deleteAgain.status()).toBe(404)
})

// ── Тест 8: Dispatch в активна NOTAM зона → 409 ──────────────────────────────
//
// Тестът си подготвя данните сам:
//   • Преди всичко: admin създава NOTAM зона; dev seed endpoint вмъква
//     tower_alert с точка вътре в зоната.
//   • Тестът: dispatcher прави dispatch → очаква 409 с blockedZone.id.
//   • Проверки след 409: базата няма нова мисия, дронът е idle,
//     audit_log съдържа dispatch_blocked_airspace.
//   • После: зоната и tower_alert се изтриват дори при падане.
//
// При всяка липсваща предпоставка тестът ПАДА с ясна грешка, не се пропуска.

test.describe('NOTAM dispatch', () => {
  let notamZoneId: number | null = null
  let seedAlertId: number | null = null

  // Точка ВЪТРЕ в зоната (23.27–23.30 × 42.64–42.67)
  const ALERT_LAT = 42.655
  const ALERT_LON = 23.285

  test.beforeAll(async ({ request }) => {
    const adminEmail    = requireEnv('E2E_ADMIN_EMAIL')
    const adminPassword = requireEnv('E2E_ADMIN_PASSWORD')
    const devKey        = requireEnv('E2E_DEV_SEED_KEY')

    const { csrfToken } = await apiLogin(request, adminEmail, adminPassword)

    // 1. NOTAM зона
    const geometry = {
      type: 'Polygon',
      coordinates: [[
        [23.27, 42.64], [23.30, 42.64], [23.30, 42.67], [23.27, 42.67], [23.27, 42.64],
      ]],
    }
    const zoneRes = await request.post(`${API_URL}/admin/airspace`, {
      data: {
        name: `E2E-NOTAM-DISPATCH-${Date.now()}`,
        geometry,
        valid_until: new Date(Date.now() + 3_600_000).toISOString(),
      },
      headers: { 'X-CSRF-Token': csrfToken },
    })
    if (!zoneRes.ok()) {
      throw new Error(`beforeAll: не може да се създаде NOTAM зона — ${zoneRes.status()} ${await zoneRes.text()}`)
    }
    notamZoneId = (await zoneRes.json() as { id: number }).id

    // 2. Кула за seed сигнала
    const towersRes = await request.get(`${API_URL}/towers`)
    if (!towersRes.ok()) throw new Error(`beforeAll: кулите не се извличат — ${towersRes.status()}`)
    const towers = await towersRes.json() as Array<{ id: number }>
    if (towers.length === 0) throw new Error('beforeAll: в базата няма кули.')

    // 3. Сигнал точно вътре в зоната
    const seedRes = await request.post(`${API_URL}/dev/tower-alert`, {
      headers: { 'X-Dev-Key': devKey },
      data: { tower_id: towers[0].id, lat: ALERT_LAT, lon: ALERT_LON, confidence: 0.95 },
    })
    if (!seedRes.ok()) {
      throw new Error(`beforeAll: dev seed върна ${seedRes.status()} ${await seedRes.text()}`)
    }
    seedAlertId = (await seedRes.json() as { alert: { id: number } }).alert.id
  })

  test.afterAll(async ({ request }) => {
    const adminEmail    = process.env.E2E_ADMIN_EMAIL
    const adminPassword = process.env.E2E_ADMIN_PASSWORD
    const devKey        = process.env.E2E_DEV_SEED_KEY
    if (!adminEmail || !adminPassword) return

    const { csrfToken } = await apiLogin(request, adminEmail, adminPassword)

    if (notamZoneId) {
      await request.delete(`${API_URL}/admin/airspace/${notamZoneId}`, {
        headers: { 'X-CSRF-Token': csrfToken },
      })
      notamZoneId = null
    }
    if (seedAlertId && devKey) {
      await request.delete(`${API_URL}/dev/tower-alert/${seedAlertId}`, {
        headers: { 'X-Dev-Key': devKey },
      })
      seedAlertId = null
    }
  })

  test('dispatch в активна NOTAM зона → 409 с zone в отговора', async ({ request }) => {
    const dispEmail    = requireEnv('E2E_DISPATCHER_EMAIL')
    const dispPassword = requireEnv('E2E_DISPATCHER_PASSWORD')

    expect(notamZoneId, 'NOTAM зоната не е създадена в beforeAll').not.toBeNull()
    expect(seedAlertId, 'Seed сигналът не е създаден в beforeAll').not.toBeNull()

    const { csrfToken: dispCsrf } = await apiLogin(request, dispEmail, dispPassword)

    // Свободен recon дрон
    const dronesRes = await request.get(`${API_URL}/drones`)
    expect(dronesRes.ok(), `GET /drones върна ${dronesRes.status()}`).toBeTruthy()
    const drones = await dronesRes.json() as Array<{ id: number; status: string; type: string }>
    const idleDrone = drones.find(d => d.status === 'idle' && d.type === 'recon')
    expect(idleDrone, 'Няма idle recon дрон в базата').toBeTruthy()

    // Dispatch в зоната → 409
    const dispatchRes = await request.post(`${API_URL}/drones/dispatch/recon`, {
      data: { tower_alert_id: seedAlertId },
      headers: { 'X-CSRF-Token': dispCsrf },
    })
    expect(dispatchRes.status()).toBe(409)
    const body = await dispatchRes.json() as { error: string; zone?: { id: number; name: string } }
    expect(body, 'Отговорът трябва да съдържа zone').toHaveProperty('zone')
    expect(body.zone?.id).toBe(notamZoneId)
    expect(body.zone?.name).toBeTruthy()

    // Дронът остава idle
    const afterRes = await request.get(`${API_URL}/drones`)
    const after = await afterRes.json() as Array<{ id: number; status: string }>
    expect(after.find(d => d.id === idleDrone!.id)?.status).toBe('idle')

    // audit_log: като admin (логинът презаписва бисквитките на dispatcher; dispatch вече е минал)
    await apiLogin(request, requireEnv('E2E_ADMIN_EMAIL'), requireEnv('E2E_ADMIN_PASSWORD'))
    const auditRes = await request.get(`${API_URL}/admin/audit?limit=20`)
    expect(auditRes.ok(), `GET /admin/audit върна ${auditRes.status()}`).toBeTruthy()
    const rows = await auditRes.json() as Array<{
      action: string
      details: { zone?: { id: number }; tower_alert_id?: number } | null
    }>
    expect(
      rows.find(r => r.action === 'dispatch_blocked_airspace' && r.details?.zone?.id === notamZoneId),
      `audit_log трябва да съдържа dispatch_blocked_airspace за зона ${notamZoneId}`,
    ).toBeTruthy()
    expect(
      rows.find(r => r.action === 'dispatch_drone' && r.details?.tower_alert_id === seedAlertId),
      'audit_log не трябва да съдържа dispatch_drone за този сигнал',
    ).toBeUndefined()
  })
})
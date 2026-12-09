/**
 * E2E тест: dispatcher логин → слоевете се зареждат →
 * abort без причина е блокиран → abort с причина изпраща заявка.
 *
 * Изисква работещ dev стек: `docker compose -p fireradar-dev up -d`
 * и зададени E2E_BASE_URL, E2E_DISPATCHER_EMAIL, E2E_DISPATCHER_PASSWORD.
 *
 * По подразбиране: http://admin.localhost:15174
 */
import { test, expect, type Page } from '@playwright/test'

const BASE_URL = process.env.E2E_BASE_URL ?? 'http://admin.localhost:15174'
function requireEnv(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`Липсва променлива на средата ${name}`)
  return value
}

const DISPATCHER_EMAIL    = requireEnv('E2E_DISPATCHER_EMAIL')
const DISPATCHER_PASSWORD = requireEnv('E2E_DISPATCHER_PASSWORD')

async function loginAsDispatcher(page: Page) {
  await page.goto(`${BASE_URL}/login`)
  await page.getByPlaceholder('Имейл').fill(DISPATCHER_EMAIL)
  await page.getByPlaceholder('Парола').fill(DISPATCHER_PASSWORD)
  await page.getByRole('button', { name: 'Вход' }).click()
  await page.waitForURL(`${BASE_URL}/operations`, { timeout: 10_000 })
  // Изчакваме панелът да се рендерира (заглавието на оперативния панел)
  await expect(page.getByRole('heading', { name: /Оперативен панел/ })).toBeVisible({ timeout: 10_000 })
}

test.describe('Dispatcher — оперативен панел', () => {
  test.beforeEach(async ({ page }) => {
    // Прихващаме API заявките, за да не зависим от реална база.
    // /api/auth/me е stateful: 401 преди логин (за да не redirect-не login страницата),
    // 200 след логин (за да не изчисти ролята при повторно mount на AuthProvider).
    let loggedIn = false
    await page.route('**/api/auth/login', async route => {
      loggedIn = true
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ role: 'dispatcher', email: DISPATCHER_EMAIL }),
      })
    })
    await page.route('**/api/auth/me', async route => {
      if (loggedIn) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ role: 'dispatcher', email: DISPATCHER_EMAIL }),
        })
      } else {
        await route.fulfill({
          status: 401,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Unauthorized' }),
        })
      }
    })
    await page.route('**/api/towers', async route => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([
          { id: 1, name: 'Кула Витоша', lat: 42.65, lon: 23.28, radius_km: 15, status: 'active', cover_zone: null },
        ]),
      })
    })
    await page.route('**/api/towers/alerts', async route => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([]),
      })
    })
    await page.route('**/api/alerts', async route => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([]),
      })
    })
    await page.route('**/api/drones', async route => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([
          {
            id: 1, name: 'Разузнаване 1', type: 'recon',
            status: 'en_route',
            base_lat: 42.65, base_lon: 23.28,
            current_lat: 42.66, current_lon: 23.29,
            capacity_l: null,
            active_mission_id: 42,
            mission_polygon: null,
          },
        ]),
      })
    })
    await page.route('**/api/drones/airspace-zones', async route => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ type: 'FeatureCollection', features: [] }),
      })
    })
    await page.route('**/api/towers/telemetry', async route => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ type: 'FeatureCollection', features: [] }),
      })
    })
    await page.route('**/api/volunteers/on-duty-locations', async route => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ type: 'FeatureCollection', features: [] }),
      })
    })
    await page.route('**/api/drones/voronoi-sectors', async route => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ type: 'FeatureCollection', features: [] }),
      })
    })
    // WebSocket — затваряме веднага, за да не блокира теста
    await page.routeWebSocket(/\/api\/ws\//, ws => {
      ws.close()
    })
  })

  test('логин като dispatcher навигира към /operations', async ({ page }) => {
    await loginAsDispatcher(page)
    await expect(page).toHaveURL(`${BASE_URL}/operations`)
  })

  test('слоевете се зареждат — чекбоксите са видими', async ({ page }) => {
    await loginAsDispatcher(page)
    // Четирите layer toggle-а трябва да са видими
    await expect(page.getByText('Въздушни зони')).toBeVisible()
    await expect(page.getByText('Телеметрия кули')).toBeVisible()
    await expect(page.getByText('Доброволци на дежурство')).toBeVisible()
    await expect(page.getByText('Вороной сектори')).toBeVisible()
  })

  test('abort без причина е блокиран — бутонът е disabled', async ({ page }) => {
    await loginAsDispatcher(page)

    // Изчакваме дроновете да се заредят
    await expect(page.getByText('Разузнаване 1')).toBeVisible()

    // Кликаме ПРЕКЪСНИ МИСИЯТА
    await page.getByRole('button', { name: /ПРЕКЪСНИ МИСИЯТА/ }).click()

    // Модалът трябва да се отвори
    await expect(page.getByRole('dialog', { name: /Прекъсни мисията/ })).toBeVisible()

    // Бутонът за потвърждение трябва да е disabled (причината е празна)
    const confirmBtn = page.getByRole('button', { name: /Потвърди RTL/ })
    await expect(confirmBtn).toBeDisabled()
  })

  test('abort с причина < 10 знака е блокиран', async ({ page }) => {
    await loginAsDispatcher(page)
    await expect(page.getByText('Разузнаване 1')).toBeVisible()
    await page.getByRole('button', { name: /ПРЕКЪСНИ МИСИЯТА/ }).click()
    await page.getByRole('dialog').getByRole('textbox').fill('Кратко')
    const confirmBtn = page.getByRole('button', { name: /Потвърди RTL/ })
    await expect(confirmBtn).toBeDisabled()
  })

  test('abort с валидна причина изпраща POST заявка', async ({ page }) => {
    // Прихващаме abort заявката
    let abortBody: unknown = null
    await page.route('**/api/drones/missions/42/abort', async route => {
      abortBody = JSON.parse(route.request().postData() ?? '{}')
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ mission: { id: 42, status: 'aborted_override' }, bridge_sync_required: false }),
      })
    })
    // Обновяваме дроновете след abort
    let dronesCallCount = 0
    await page.route('**/api/drones', async route => {
      dronesCallCount++
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(dronesCallCount === 1
          ? [{ id: 1, name: 'Разузнаване 1', type: 'recon', status: 'en_route', base_lat: 42.65, base_lon: 23.28, current_lat: 42.66, current_lon: 23.29, capacity_l: null, active_mission_id: 42, mission_polygon: null }]
          : [{ id: 1, name: 'Разузнаване 1', type: 'recon', status: 'returning', base_lat: 42.65, base_lon: 23.28, current_lat: 42.66, current_lon: 23.29, capacity_l: null, active_mission_id: null, mission_polygon: null }]
        ),
      })
    })

    await loginAsDispatcher(page)
    await expect(page.getByText('Разузнаване 1')).toBeVisible()
    await page.getByRole('button', { name: /ПРЕКЪСНИ МИСИЯТА/ }).click()

    const reason = 'Влошено метеорологично условие, опасност от сблъсък с птици'
    await page.getByRole('dialog').getByRole('textbox').fill(reason)

    const confirmBtn = page.getByRole('button', { name: /Потвърди RTL/ })
    await expect(confirmBtn).toBeEnabled()
    await confirmBtn.click()

    // Изчакваме заявката да е изпратена
    await page.waitForResponse('**/api/drones/missions/42/abort')
    expect(abortBody).toMatchObject({ reason })
  })

  test('няма console грешки и page errors при нормална работа', async ({ page }) => {
    const errors: string[] = []
    page.on('pageerror', err => errors.push(err.message))
    page.on('console', msg => {
      if (msg.type() === 'error') errors.push(msg.text())
    })

    await loginAsDispatcher(page)
    await expect(page.getByText('Въздушни зони')).toBeVisible()
    // Изчакваме малко за евентуални асинхронни грешки
    await page.waitForTimeout(1_000)

    // Филтрираме известни безвредни MapLibre WebGL предупреждения
    const realErrors = errors.filter(e =>
      !e.includes('WebSocket') &&
      !e.includes('WebGL') &&
      !e.includes('Failed to load resource') &&
      !e.includes('net::ERR_')
    )
    expect(realErrors).toHaveLength(0)
  })
})

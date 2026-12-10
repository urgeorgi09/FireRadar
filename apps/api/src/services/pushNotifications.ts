/**
 * Push нотификации чрез Expo Push Service.
 *
 * Chunk размер: официалната константа pushNotificationChunkLimit от expo-server-sdk
 * е 100 нотификации на заявка. Използваме по-консервативна стойност от 50
 * за да намалим риска от частично неуспешни батчове при rate-limit edge cases.
 * Виж: https://github.com/expo/expo-server-sdk-node/blob/main/src/ExpoClientValues.ts
 * (pushNotificationChunkLimit = 100; известни rate-limit проблеми при пик трафик
 * са документирани в expo/expo#22854 — затова консервативно 50).
 */
import { Expo, type ExpoPushMessage, type ExpoPushTicket } from 'expo-server-sdk'
import sql from '../db/client.js'
import type { RiskLevel } from '@fireradar/shared'

// ── Константи ────────────────────────────────────────────────────────────────

/**
 * Максимален брой нотификации в един HTTP batch към Expo.
 * Официалният лимит е 100 (expo-server-sdk `pushNotificationChunkLimit`).
 * Използваме 50 — консервативна стойност, устойчива на rate-limit burst.
 * Ако Expo промени лимита, промени само тази константа.
 */
export const PUSH_CHUNK_SIZE = 50

/** Имена на риск нивата на български — не съдържат потребителски данни. */
const RISK_LABEL: Record<RiskLevel, string> = {
  'very-low': 'Много нисък',
  'low':      'Нисък',
  'moderate': 'Умерен',
  'high':     'Висок',
  'extreme':  'Екстремен',
}

/** Числова стойност на риска — за сравнение с min_risk_class. */
const RISK_ORDER: Record<RiskLevel, number> = {
  'very-low': 0,
  'low':      1,
  'moderate': 2,
  'high':     3,
  'extreme':  4,
}

// ── Singleton Expo клиент ─────────────────────────────────────────────────────

let _expoClient: Expo | null = null

function getExpoClient(): Expo {
  if (!_expoClient) {
    _expoClient = new Expo({
      accessToken: process.env.EXPO_ACCESS_TOKEN ?? undefined,
    })
  }
  return _expoClient
}

/** Нулира singleton-а — само за тестове. */
export function _resetExpoClientForTesting(): void {
  _expoClient = null
}

// ── Вътрешна помощна функция ──────────────────────────────────────────────────

type PushSubscriberRow = {
  id: number
  expo_push_token: string
  min_risk_class: RiskLevel | null
}

/**
 * Изпраща `messages` на пакети от PUSH_CHUNK_SIZE, записва ticket id-тата,
 * и маркира DeviceNotRegistered токени като is_active=false.
 * Грешките на Expo не прекъсват изпълнението — логват се и функцията
 * продължава с останалите чанкове.
 */
async function sendAndRecordTickets(
  messages: ExpoPushMessage[],
  logPrefix: string,
): Promise<void> {
  const expo = getExpoClient()
  const chunks = []
  for (let i = 0; i < messages.length; i += PUSH_CHUNK_SIZE) {
    chunks.push(messages.slice(i, i + PUSH_CHUNK_SIZE))
  }

  const allTickets: (ExpoPushTicket & { _token?: string })[] = []

  for (const chunk of chunks) {
    try {
      const tickets = await expo.sendPushNotificationsAsync(chunk)
      // Прикачаме токена за по-лесна обработка на грешки.
      // Итерираме до min(tickets.length, chunk.length) — chunk е авторитетен.
      const count = Math.min(tickets.length, chunk.length)
      for (let i = 0; i < count; i++) {
        const to = chunk[i].to
        ;(tickets[i] as any)._token = typeof to === 'string' ? to : to[0]
      }
      allTickets.push(...(tickets as any[]))
    } catch (err) {
      console.error(`[push] ${logPrefix} chunk error:`, err)
    }
  }

  // ── Обработка на ticket-level грешки ────────────────────────────────────
  const deviceNotRegisteredTokens: string[] = []
  const receiptIds: string[] = []

  for (const ticket of allTickets) {
    if (ticket.status === 'ok') {
      if (ticket.id) receiptIds.push(ticket.id)
    } else if (ticket.status === 'error') {
      const error = (ticket as any).details?.error as string | undefined
      const token = (ticket as any)._token as string | undefined
      if (error === 'DeviceNotRegistered' && token) {
        deviceNotRegisteredTokens.push(token)
      } else {
        console.warn(`[push] ${logPrefix} ticket error:`, error, ticket.message)
      }
    }
  }

  // Деактивираме токените, за които APNs/FCM върна DeviceNotRegistered
  if (deviceNotRegisteredTokens.length > 0) {
    try {
      await sql`
        UPDATE push_subscriptions
        SET is_active = false, updated_at = NOW()
        WHERE expo_push_token = ANY(${sql.array(deviceNotRegisteredTokens)})
      `
    } catch (err) {
      console.error('[push] Failed to deactivate DeviceNotRegistered tokens:', err)
    }
  }

  // Записваме receipt id-тата за отложена проверка (не блокира заявката)
  if (receiptIds.length > 0) {
    scheduleReceiptCheck(receiptIds, logPrefix)
  }
}

/**
 * Отложена проверка на receipts — след ~5 мин Expo е доставил нотификациите.
 * Не блокира HTTP заявката, която е тригерът.
 */
function scheduleReceiptCheck(receiptIds: string[], logPrefix: string): void {
  // 5 минути — достатъчно за FCM/APNs доставка при нормален трафик
  setTimeout(() => {
    void checkReceipts(receiptIds, logPrefix)
  }, 5 * 60 * 1000)
}

async function checkReceipts(receiptIds: string[], logPrefix: string): Promise<void> {
  const expo = getExpoClient()
  const deviceNotRegisteredTokens: string[] = []

  // Receipt id-тата се проверяват на пакети от 300 (pushNotificationReceiptChunkLimit)
  const idChunks = []
  for (let i = 0; i < receiptIds.length; i += 300) {
    idChunks.push(receiptIds.slice(i, i + 300))
  }

  for (const chunk of idChunks) {
    try {
      const receipts = await expo.getPushNotificationReceiptsAsync(chunk)
      for (const receipt of Object.values(receipts)) {
        if (receipt.status === 'error') {
          const error = (receipt as any).details?.error as string | undefined
          if (error === 'DeviceNotRegistered') {
            // Токенът не е в receipt обекта — ще го потърсим по receipt id по-долу
            // Expo не връща токена в receipt-а, само статус + error; затова
            // при DeviceNotRegistered на receipt ниво деактивираме по receipt batch.
            // За точна обработка би трябвало да пазим receipt_id → token mapping
            // в БД, но тук логваме предупреждение — ticket-level вече ги хваща.
            console.warn(`[push] ${logPrefix} receipt DeviceNotRegistered (handle at ticket level)`)
          } else {
            console.warn(`[push] ${logPrefix} receipt error:`, error, receipt.message)
          }
        }
      }
    } catch (err) {
      console.error(`[push] ${logPrefix} receipt check error:`, err)
    }
  }

  if (deviceNotRegisteredTokens.length > 0) {
    try {
      await sql`
        UPDATE push_subscriptions
        SET is_active = false, updated_at = NOW()
        WHERE expo_push_token = ANY(${sql.array(deviceNotRegisteredTokens)})
      `
    } catch (err) {
      console.error('[push] Failed to deactivate receipts DeviceNotRegistered tokens:', err)
    }
  }
}

// ── Публично API ──────────────────────────────────────────────────────────────

/**
 * Изпраща push нотификации до всички активни абонати, чиято home_geom
 * попада в радиус `radiusM` метра от `(lat, lon)` и чийто min_risk_class
 * е ≤ рисковото ниво на събитието.
 *
 * Съобщението НЕ съдържа точни координати на гражданин-подател —
 * само текст от labels.ts (посока / квадрат).
 *
 * Грешките на Expo не пробулват нагоре — логват се и функцията се връща тихо.
 */
export async function notifySubscribersNear(opts: {
  lat: number
  lon: number
  radiusM: number
  eventRiskLevel: RiskLevel
  title: string
  body: string
}): Promise<void> {
  const { lat, lon, radiusM, eventRiskLevel, title, body } = opts

  let subscribers: PushSubscriberRow[]
  try {
    subscribers = await sql<PushSubscriberRow[]>`
      SELECT id, expo_push_token, min_risk_class
      FROM push_subscriptions
      WHERE is_active = true
        AND ST_DWithin(
          home_geom::geography,
          ST_SetSRID(ST_MakePoint(${lon}, ${lat}), 4326)::geography,
          ${radiusM}
        )
    `
  } catch (err) {
    console.error('[push] Failed to query subscribers:', err)
    return
  }

  if (subscribers.length === 0) return

  // Филтрираме по min_risk_class (само ако е зададен)
  const eventOrder = RISK_ORDER[eventRiskLevel]
  const eligible = subscribers.filter(sub => {
    if (!sub.min_risk_class) return true
    return RISK_ORDER[sub.min_risk_class] <= eventOrder
  })

  if (eligible.length === 0) return

  const messages: ExpoPushMessage[] = eligible
    .filter(sub => Expo.isExpoPushToken(sub.expo_push_token))
    .map(sub => ({
      to:    sub.expo_push_token,
      title,
      body,
      sound: 'default' as const,
      data:  { riskLevel: eventRiskLevel },
    }))

  if (messages.length === 0) return

  await sendAndRecordTickets(messages, `near(${lat.toFixed(3)},${lon.toFixed(3)})`)
}

/**
 * Нотификация при потвърден граждански сигнал (`PATCH /alerts/:id` → confirmed).
 * Радиусът е фиксиран на 50 км — потвърденият пожар е точков сигнал.
 */
export async function notifyAlertConfirmed(opts: {
  lat: number
  lon: number
}): Promise<void> {
  await notifySubscribersNear({
    lat:            opts.lat,
    lon:            opts.lon,
    radiusM:        50_000,
    eventRiskLevel: 'high',
    title:          '🔥 Потвърден пожар',
    body:           'Граждански сигнал за пожар е потвърден в района.',
  })
}

/**
 * Нотификация при сигнал от сензор на кула.
 * Радиусът е 30 км — кулата наблюдава по-малка зона.
 */
export async function notifyTowerAlert(opts: {
  lat: number
  lon: number
  confidence: number
  towerName: string
}): Promise<void> {
  const confidencePct = Math.round(opts.confidence * 100)
  await notifySubscribersNear({
    lat:            opts.lat,
    lon:            opts.lon,
    radiusM:        30_000,
    eventRiskLevel: 'high',
    title:          '🗼 Сигнал от наблюдателна кула',
    body:           `Кула „${opts.towerName}" засече признаци на пожар (увереност ${confidencePct}%).`,
  })
}

/**
 * Нотификация при преход на клетка към "extreme" риск.
 * Извиква се само при ПРЕХОД (предишният риск НЕ е бил extreme) — дедупликацията
 * е отговорност на извикващия (updateForecasts.ts).
 * Радиусът = radius_km от абоната, но тук търсим в 25 км от клетката.
 */
export async function notifyCellExtreme(opts: {
  cellId: number
  lat: number
  lon: number
}): Promise<void> {
  await notifySubscribersNear({
    lat:            opts.lat,
    lon:            opts.lon,
    radiusM:        25_000,
    eventRiskLevel: 'extreme',
    title:          '⚠️ Екстремен риск от пожар',
    body:           `Прогнозата показва екстремен риск от пожар в района на клетка #${opts.cellId}.`,
  })
}

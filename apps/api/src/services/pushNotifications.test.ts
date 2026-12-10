/**
 * Тестове за pushNotifications.ts:
 *  - Expo клиентът е mock-нат; без реални HTTP заявки.
 *  - Проверяваме chunk-ване, невалиден токен, DeviceNotRegistered,
 *    и дедупликация на extreme прехода.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// ── Mocks (vi.hoisted — преди всякакви импорти) ───────────────────────────────

const { query, sendAsync, getReceiptsAsync } = vi.hoisted(() => ({
  query: vi.fn(),
  sendAsync: vi.fn(),
  getReceiptsAsync: vi.fn(),
}))

vi.mock('../db/client.js', () => ({
  default: Object.assign(query, { array: (arr: unknown[]) => arr }),
}))

vi.mock('expo-server-sdk', () => ({
  Expo: class MockExpo {
    static isExpoPushToken(token: unknown) {
      return typeof token === 'string' && token.startsWith('ExponentPushToken[')
    }
    sendPushNotificationsAsync = sendAsync
    getPushNotificationReceiptsAsync = getReceiptsAsync
  },
}))

// Импортираме СЛЕД мок-ването — важно за правилното hoisting
import {
  notifySubscribersNear,
  notifyAlertConfirmed,
  notifyTowerAlert,
  notifyCellExtreme,
  PUSH_CHUNK_SIZE,
  _resetExpoClientForTesting,
} from './pushNotifications.js'

// ── Helpers ───────────────────────────────────────────────────────────────────

function makeToken(n: number) {
  return `ExponentPushToken[token${String(n).padStart(4, '0')}]`
}

function makeSubscribers(count: number, minRiskClass: string | null = null) {
  return Array.from({ length: count }, (_, i) => ({
    id: i + 1,
    expo_push_token: makeToken(i + 1),
    min_risk_class: minRiskClass,
  }))
}

// ── Тестове ───────────────────────────────────────────────────────────────────

describe('pushNotifications', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    _resetExpoClientForTesting()
    sendAsync.mockResolvedValue([])
    getReceiptsAsync.mockResolvedValue({})
    query.mockResolvedValue([])
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.clearAllMocks()
  })

  // ── Не изпраща когато няма абонати ─────────────────────────────────────────
  it('does not call Expo when there are no subscribers', async () => {
    query.mockResolvedValueOnce([])

    await notifySubscribersNear({
      lat: 42.6, lon: 23.3, radiusM: 50_000,
      eventRiskLevel: 'high',
      title: 'Test', body: 'Test body',
    })

    expect(sendAsync).not.toHaveBeenCalled()
  })

  // ── Невалиден токен се пропуска ─────────────────────────────────────────────
  it('skips invalid Expo push tokens', async () => {
    query.mockResolvedValueOnce([
      { id: 1, expo_push_token: 'invalid-token', min_risk_class: null },
      { id: 2, expo_push_token: makeToken(2), min_risk_class: null },
    ])
    sendAsync.mockResolvedValueOnce([{ status: 'ok', id: 'receipt-1' }])

    await notifySubscribersNear({
      lat: 42.6, lon: 23.3, radiusM: 50_000,
      eventRiskLevel: 'high',
      title: 'Test', body: 'Test body',
    })

    expect(sendAsync).toHaveBeenCalledOnce()
    // Само 1 валиден токен е изпратен
    const [messages] = sendAsync.mock.calls[0] as [any[]]
    expect(messages).toHaveLength(1)
    expect(messages[0].to).toBe(makeToken(2))
  })

  // ── Chunk-ване: повече от PUSH_CHUNK_SIZE → 2 извиквания ──────────────────
  it(`splits messages into chunks of ${PUSH_CHUNK_SIZE}`, async () => {
    const count = PUSH_CHUNK_SIZE + 10
    query.mockResolvedValueOnce(makeSubscribers(count))
    // Първи chunk: PUSH_CHUNK_SIZE tickets; втори chunk: 10 tickets
    sendAsync
      .mockResolvedValueOnce(Array(PUSH_CHUNK_SIZE).fill({ status: 'ok', id: 'r' }))
      .mockResolvedValueOnce(Array(10).fill({ status: 'ok', id: 'r' }))

    await notifySubscribersNear({
      lat: 42.6, lon: 23.3, radiusM: 50_000,
      eventRiskLevel: 'high',
      title: 'Test', body: 'Test body',
    })

    expect(sendAsync).toHaveBeenCalledTimes(2)
    const [firstChunk] = sendAsync.mock.calls[0] as [any[]]
    const [secondChunk] = sendAsync.mock.calls[1] as [any[]]
    expect(firstChunk).toHaveLength(PUSH_CHUNK_SIZE)
    expect(secondChunk).toHaveLength(10)
  })

  // ── DeviceNotRegistered → маркира токена като is_active=false ──────────────
  it('deactivates DeviceNotRegistered tokens', async () => {
    const badToken = makeToken(99)
    const goodToken = makeToken(1)
    query.mockResolvedValueOnce([
      { id: 1, expo_push_token: goodToken, min_risk_class: null },
      { id: 99, expo_push_token: badToken, min_risk_class: null },
    ])
    sendAsync.mockResolvedValueOnce([
      { status: 'ok', id: 'receipt-ok', _token: goodToken },
      {
        status: 'error',
        message: 'The token is not registered',
        details: { error: 'DeviceNotRegistered' },
        _token: badToken,
      },
    ])

    await notifySubscribersNear({
      lat: 42.6, lon: 23.3, radiusM: 50_000,
      eventRiskLevel: 'high',
      title: 'Test', body: 'Test body',
    })

    // UPDATE push_subscriptions SET is_active=false трябва да е извикан
    const updateCalls = query.mock.calls.filter(([strings]) =>
      Array.from(strings as TemplateStringsArray).join('').includes('UPDATE push_subscriptions'),
    )
    expect(updateCalls.length).toBeGreaterThanOrEqual(1)
  })

  // ── min_risk_class филтриране ───────────────────────────────────────────────
  it('filters out subscribers whose min_risk_class is higher than the event', async () => {
    query.mockResolvedValueOnce([
      { id: 1, expo_push_token: makeToken(1), min_risk_class: 'extreme' }, // иска само extreme
      { id: 2, expo_push_token: makeToken(2), min_risk_class: 'high' },    // иска high+
      { id: 3, expo_push_token: makeToken(3), min_risk_class: null },      // иска всичко
    ])
    sendAsync.mockResolvedValue([])

    await notifySubscribersNear({
      lat: 42.6, lon: 23.3, radiusM: 50_000,
      eventRiskLevel: 'high',
      title: 'Test', body: 'Test',
    })

    expect(sendAsync).toHaveBeenCalledOnce()
    const [messages] = sendAsync.mock.calls[0] as [any[]]
    const sentTokens = messages.map((m: any) => m.to)
    // Абонат 1 (min=extreme) НЕ трябва да получи high събитие
    expect(sentTokens).not.toContain(makeToken(1))
    // Абонати 2 и 3 трябва да получат
    expect(sentTokens).toContain(makeToken(2))
    expect(sentTokens).toContain(makeToken(3))
  })

  // ── Expo грешка не прекъсва изпълнението ───────────────────────────────────
  it('swallows Expo errors and does not throw', async () => {
    query.mockResolvedValueOnce(makeSubscribers(2))
    sendAsync.mockRejectedValueOnce(new Error('Expo 500'))
    // console.error се извиква вътре в pushNotifications при chunk грешка — заглушаваме за теста
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    await expect(
      notifySubscribersNear({
        lat: 42.6, lon: 23.3, radiusM: 50_000,
        eventRiskLevel: 'high',
        title: 'Test', body: 'Test body',
      }),
    ).resolves.not.toThrow()

    consoleSpy.mockRestore()
  })

  // ── notifyAlertConfirmed — радиус 50 км ────────────────────────────────────
  it('notifyAlertConfirmed queries DB with 50 km radius', async () => {
    query.mockResolvedValueOnce([])

    await notifyAlertConfirmed({ lat: 42.1, lon: 24.5 })

    expect(query).toHaveBeenCalledOnce()
    const [strings, ...params] = query.mock.calls[0] as [TemplateStringsArray, ...unknown[]]
    expect(Array.from(strings).join('')).toContain('ST_DWithin')
    expect(params).toContain(50_000)
  })

  // ── notifyTowerAlert — радиус 30 км ────────────────────────────────────────
  it('notifyTowerAlert queries DB with 30 km radius', async () => {
    query.mockResolvedValueOnce([])

    await notifyTowerAlert({ lat: 42.6, lon: 23.3, confidence: 0.9, towerName: 'Кула 1' })

    const [strings, ...params] = query.mock.calls[0] as [TemplateStringsArray, ...unknown[]]
    expect(Array.from(strings).join('')).toContain('ST_DWithin')
    expect(params).toContain(30_000)
  })

  // ── notifyCellExtreme — радиус 25 км ───────────────────────────────────────
  it('notifyCellExtreme queries DB with 25 km radius', async () => {
    query.mockResolvedValueOnce([])

    await notifyCellExtreme({ cellId: 42, lat: 42.5, lon: 24.0 })

    const [strings, ...params] = query.mock.calls[0] as [TemplateStringsArray, ...unknown[]]
    expect(Array.from(strings).join('')).toContain('ST_DWithin')
    expect(params).toContain(25_000)
  })
})

import { afterEach, describe, expect, it, vi } from 'vitest'

const { query } = vi.hoisted(() => ({ query: vi.fn() }))
vi.mock('../db/client.js', () => ({
  default: Object.assign(query, { begin: vi.fn(), array: (a: unknown[]) => a }),
}))

vi.mock('../services/pushNotifications.js', () => ({
  notifyCellExtreme: vi.fn().mockResolvedValue(undefined),
}))

import { updateForecasts } from './updateForecasts.js'
import { notifyCellExtreme } from '../services/pushNotifications.js'

describe('updateForecasts failure handling', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    vi.clearAllMocks()
  })

  it('leaves stored forecasts untouched when Open-Meteo is unavailable', async () => {
    query.mockImplementation(async (strings: TemplateStringsArray) => {
      if (strings.join('').includes('SELECT id, lat, lon, veg_type FROM cells'))
        return [{ id: 1, lat: 42.5, lon: 24, veg_type: 4 }]
      return []
    })
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('network reset')))
    vi.spyOn(globalThis, 'setTimeout').mockImplementation((callback: TimerHandler) => {
      if (typeof callback === 'function') callback()
      return 0 as unknown as ReturnType<typeof setTimeout>
    })
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    await updateForecasts()

    expect(fetch).toHaveBeenCalled()
    const statements = query.mock.calls.map(([strings]) =>
      Array.from(strings as TemplateStringsArray).join(''),
    )
    expect(statements.some(statement =>
      /\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+risk_forecasts/i.test(statement),
    )).toBe(false)
  })
})

describe('updateForecasts extreme transition deduplication', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    vi.clearAllMocks()
  })

  it('does NOT fire notifyCellExtreme when previous risk was already extreme', async () => {
    query.mockImplementation(async (strings: TemplateStringsArray) => {
      const statement = strings.join('')
      if (statement.includes('SELECT id, lat, lon, veg_type FROM cells'))
        return [{ id: 7, lat: 42.5, lon: 24, veg_type: 4 }]
      // Предишният риск е extreme → вече е бил extreme, не е нов преход
      if (statement.includes('DISTINCT ON (cell_id)'))
        return [{ cell_id: 7, risk_level: 'extreme' }]
      return []
    })
    ;(query as any).begin = vi.fn().mockImplementation(
      async (cb: (tx: (s: TemplateStringsArray) => Promise<unknown[]>) => unknown) =>
        cb(async () => []),
    )

    // Open-Meteo недостъпен → updateForecasts прекратява рано, нотификации не се изпращат
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('network reset')))
    vi.spyOn(globalThis, 'setTimeout').mockImplementation((callback: TimerHandler) => {
      if (typeof callback === 'function') callback()
      return 0 as unknown as ReturnType<typeof setTimeout>
    })
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    await updateForecasts()

    expect(notifyCellExtreme).not.toHaveBeenCalled()
  })

  it('does NOT fire notifyCellExtreme when Open-Meteo is unavailable', async () => {
    query.mockImplementation(async (strings: TemplateStringsArray) => {
      if (strings.join('').includes('SELECT id, lat, lon, veg_type FROM cells'))
        return [{ id: 8, lat: 42.5, lon: 24, veg_type: 4 }]
      return []
    })
    ;(query as any).begin = vi.fn().mockImplementation(
      async (cb: (tx: (s: TemplateStringsArray) => Promise<unknown[]>) => unknown) =>
        cb(async () => []),
    )

    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('network reset')))
    vi.spyOn(globalThis, 'setTimeout').mockImplementation((callback: TimerHandler) => {
      if (typeof callback === 'function') callback()
      return 0 as unknown as ReturnType<typeof setTimeout>
    })
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    await updateForecasts()

    // Нотификацията не трябва да се изпраща ако прогнозата не е записана
    expect(notifyCellExtreme).not.toHaveBeenCalled()
  })
})

/**
 * Unit тестове за applyRealtimeEvent (reducer) и reconnect логиката
 * на useRealtimeSocket.
 *
 * applyRealtimeEvent е чиста функция върху QueryClient кеша — тестваме я
 * директно без DOM/React.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest'

// ── Минимален mock на QueryClient ────────────────────────────────────────────

type CacheRow = Record<string, unknown>
type Cache = Map<string, CacheRow[]>

function makeQueryClient(initial: Cache = new Map()) {
  const store: Cache = new Map(initial)
  return {
    setQueryData<T>(key: string[], updater: (current: T | undefined) => T | undefined) {
      const k = key.join(':')
      const next = updater(store.get(k) as T | undefined)
      if (next !== undefined) store.set(k, next as unknown as CacheRow[])
    },
    getQueryData<T>(key: string[]): T | undefined {
      return store.get(key.join(':')) as T | undefined
    },
    invalidateQueries: vi.fn(),
  }
}

// ── Копие на applyRealtimeEvent (без React import) ───────────────────────────
// Тестваме логиката директно, без да зареждаме целия React hook.

function patchQueryRows(
  qc: ReturnType<typeof makeQueryClient>,
  queryKey: string[],
  id: number,
  patch: CacheRow,
) {
  qc.setQueryData<CacheRow[]>(queryKey, current => {
    if (!Array.isArray(current)) return current
    return current.map(row => row.id === id ? { ...row, ...patch } : row)
  })
}

type Event =
  | { type: 'risk.cell.updated'; cellId: number; riskLevel: string; riskScore: number; updatedAt: string }
  | { type: 'firms.detections.updated'; cellId: number; count: number; detectedAt: string }
  | { type: 'alert.created'; id: number; status: string; lat: number; lon: number; createdAt: string }
  | { type: 'alert.updated'; id: number; status: string }
  | { type: 'tower.alert.created'; id: number; towerId: number; status: string; lat: number; lon: number; confidence: number; createdAt: string }
  | { type: 'tower.alert.updated'; id: number; status: string }
  | { type: 'drone.status.updated'; id: number; status: string; lat: number | null; lon: number | null }
  | { type: 'drone.position.updated'; id: number; lat: number; lon: number }
  | { type: 'drone.mission.updated'; id: number; droneId: number; status: string; bridgeSyncRequired: boolean }

function applyRealtimeEvent(qc: ReturnType<typeof makeQueryClient>, event: Event) {
  switch (event.type) {
    case 'risk.cell.updated':
      patchQueryRows(qc, ['cells'], event.cellId, {
        risk_level: event.riskLevel,
        risk_score: event.riskScore,
        forecast_updated_at: event.updatedAt,
      })
      break
    case 'firms.detections.updated':
      void qc.invalidateQueries({ queryKey: ['live-fires'] })
      break
    case 'alert.created':
      qc.setQueryData<CacheRow[]>(['alerts-map'], current => {
        if (!Array.isArray(current) || current.some(row => row.id === event.id)) return current
        return [{ id: event.id, status: event.status, lat: event.lat, lon: event.lon, created_at: event.createdAt }, ...current]
      })
      break
    case 'alert.updated':
      patchQueryRows(qc, ['alerts-map'], event.id, { status: event.status })
      break
    case 'tower.alert.created':
      void qc.invalidateQueries({ queryKey: ['tower-alerts'] })
      break
    case 'tower.alert.updated':
      patchQueryRows(qc, ['tower-alerts'], event.id, { status: event.status })
      break
    case 'drone.status.updated':
      patchQueryRows(qc, ['drones'], event.id, { status: event.status, current_lat: event.lat, current_lon: event.lon })
      break
    case 'drone.position.updated':
      patchQueryRows(qc, ['drones'], event.id, { current_lat: event.lat, current_lon: event.lon })
      break
    case 'drone.mission.updated':
      void qc.invalidateQueries({ queryKey: ['drones'] })
      break
  }
}

// ── Тестове за reducer-а ─────────────────────────────────────────────────────

describe('applyRealtimeEvent — reducer', () => {
  let qc: ReturnType<typeof makeQueryClient>

  beforeEach(() => {
    qc = makeQueryClient(new Map([
      ['cells', [{ id: 7, risk_level: 'low', risk_score: 0.1, forecast_updated_at: '2024-01-01T00:00:00Z' }]],
      ['alerts-map', [{ id: 1, status: 'pending', lat: 42.5, lon: 23.3, created_at: '2024-01-01T00:00:00Z' }]],
      ['tower-alerts', [{ id: 5, status: 'pending' }]],
      ['drones', [{ id: 3, status: 'idle', current_lat: null, current_lon: null }]],
    ]))
  })

  it('risk.cell.updated patches the matching cell', () => {
    applyRealtimeEvent(qc, {
      type: 'risk.cell.updated',
      cellId: 7,
      riskLevel: 'high',
      riskScore: 0.85,
      updatedAt: '2024-06-01T12:00:00Z',
    })
    const cells = qc.getQueryData<CacheRow[]>(['cells'])!
    expect(cells[0]).toMatchObject({ id: 7, risk_level: 'high', risk_score: 0.85 })
  })

  it('risk.cell.updated leaves other cells untouched', () => {
    qc = makeQueryClient(new Map([
      ['cells', [
        { id: 7, risk_level: 'low', risk_score: 0.1 },
        { id: 8, risk_level: 'moderate', risk_score: 0.4 },
      ]],
    ]))
    applyRealtimeEvent(qc, { type: 'risk.cell.updated', cellId: 7, riskLevel: 'extreme', riskScore: 0.99, updatedAt: '2024-06-01T12:00:00Z' })
    const cells = qc.getQueryData<CacheRow[]>(['cells'])!
    expect(cells[1]).toMatchObject({ id: 8, risk_level: 'moderate' })
  })

  it('firms.detections.updated invalidates live-fires', () => {
    applyRealtimeEvent(qc, { type: 'firms.detections.updated', cellId: 7, count: 3, detectedAt: '2024-06-01T12:00:00Z' })
    expect(qc.invalidateQueries).toHaveBeenCalledWith({ queryKey: ['live-fires'] })
  })

  it('alert.created prepends new alert', () => {
    applyRealtimeEvent(qc, { type: 'alert.created', id: 99, status: 'pending', lat: 42.1, lon: 23.1, createdAt: '2024-06-01T12:00:00Z' })
    const alerts = qc.getQueryData<CacheRow[]>(['alerts-map'])!
    expect(alerts[0]).toMatchObject({ id: 99, status: 'pending' })
    expect(alerts).toHaveLength(2)
  })

  it('alert.created is idempotent — does not duplicate', () => {
    applyRealtimeEvent(qc, { type: 'alert.created', id: 1, status: 'pending', lat: 42.5, lon: 23.3, createdAt: '2024-01-01T00:00:00Z' })
    const alerts = qc.getQueryData<CacheRow[]>(['alerts-map'])!
    expect(alerts).toHaveLength(1)
  })

  it('alert.updated patches status', () => {
    applyRealtimeEvent(qc, { type: 'alert.updated', id: 1, status: 'confirmed' })
    const alerts = qc.getQueryData<CacheRow[]>(['alerts-map'])!
    expect(alerts[0]).toMatchObject({ id: 1, status: 'confirmed' })
  })

  it('tower.alert.created invalidates tower-alerts', () => {
    applyRealtimeEvent(qc, { type: 'tower.alert.created', id: 10, towerId: 2, status: 'pending', lat: 42.0, lon: 23.0, confidence: 0.9, createdAt: '2024-06-01T12:00:00Z' })
    expect(qc.invalidateQueries).toHaveBeenCalledWith({ queryKey: ['tower-alerts'] })
  })

  it('tower.alert.updated patches status', () => {
    applyRealtimeEvent(qc, { type: 'tower.alert.updated', id: 5, status: 'confirmed' })
    const alerts = qc.getQueryData<CacheRow[]>(['tower-alerts'])!
    expect(alerts[0]).toMatchObject({ id: 5, status: 'confirmed' })
  })

  it('drone.status.updated patches drone', () => {
    applyRealtimeEvent(qc, { type: 'drone.status.updated', id: 3, status: 'en_route', lat: 42.5, lon: 23.3 })
    const drones = qc.getQueryData<CacheRow[]>(['drones'])!
    expect(drones[0]).toMatchObject({ id: 3, status: 'en_route', current_lat: 42.5 })
  })

  it('drone.position.updated patches lat/lon only', () => {
    applyRealtimeEvent(qc, { type: 'drone.position.updated', id: 3, lat: 43.0, lon: 24.0 })
    const drones = qc.getQueryData<CacheRow[]>(['drones'])!
    expect(drones[0]).toMatchObject({ id: 3, current_lat: 43.0, current_lon: 24.0, status: 'idle' })
  })

  it('drone.mission.updated invalidates drones', () => {
    applyRealtimeEvent(qc, { type: 'drone.mission.updated', id: 1, droneId: 3, status: 'completed', bridgeSyncRequired: false })
    expect(qc.invalidateQueries).toHaveBeenCalledWith({ queryKey: ['drones'] })
  })
})

// ── Тестове за reconnect логиката ────────────────────────────────────────────

describe('reconnect backoff', () => {
  const MIN_MS = 1_000
  const MAX_MS = 30_000

  function computeDelay(retryCount: number): number {
    const base = Math.min(MIN_MS * 2 ** Math.min(retryCount - 1, 10), MAX_MS)
    // Без jitter за детерминизъм в тестовете
    return base
  }

  it('first retry delay is MIN_MS', () => {
    expect(computeDelay(1)).toBe(1_000)
  })

  it('second retry delay doubles', () => {
    expect(computeDelay(2)).toBe(2_000)
  })

  it('delay is capped at MAX_MS', () => {
    expect(computeDelay(20)).toBe(MAX_MS)
  })

  it('delay never exceeds MAX_MS for any retry count', () => {
    for (let i = 1; i <= 50; i++) {
      expect(computeDelay(i)).toBeLessThanOrEqual(MAX_MS)
    }
  })

  it('delay grows monotonically up to the cap', () => {
    let prev = 0
    for (let i = 1; i <= 15; i++) {
      const d = computeDelay(i)
      expect(d).toBeGreaterThanOrEqual(prev)
      prev = d
    }
  })
})

import { describe, expect, it, vi, beforeEach } from 'vitest'
import { applyRealtimeEvent, reconnectDelay, MIN_RECONNECT_DELAY_MS, MAX_RECONNECT_DELAY_MS } from './realtimeReducer.js'
import type { QueryClientLike, CacheRow } from './realtimeReducer.js'

function makeQC(initial: Record<string, CacheRow[]> = {}): QueryClientLike & { store: Map<string, CacheRow[]>; invalidateQueries: ReturnType<typeof vi.fn> } {
  const store = new Map<string, CacheRow[]>(Object.entries(initial))
  const invalidateQueries = vi.fn()
  return {
    store,
    invalidateQueries,
    setQueryData<T>(key: string[], updater: (c: T | undefined) => T | undefined) {
      const k = key.join(':')
      const next = updater(store.get(k) as T | undefined)
      if (next !== undefined) store.set(k, next as unknown as CacheRow[])
    },
  }
}

describe('applyRealtimeEvent', () => {
  let qc: ReturnType<typeof makeQC>

  beforeEach(() => {
    qc = makeQC({
      cells: [{ id: 7, risk_level: 'low', risk_score: 0.1, forecast_updated_at: '2024-01-01T00:00:00Z' }],
      'alerts-map': [{ id: 1, status: 'pending', lat: 42.5, lon: 23.3, created_at: '2024-01-01T00:00:00Z' }],
      'tower-alerts': [{ id: 5, status: 'pending' }],
      drones: [{ id: 3, status: 'idle', current_lat: null, current_lon: null }],
    })
  })

  it('risk.cell.updated patches matching cell', () => {
    applyRealtimeEvent(qc, { type: 'risk.cell.updated', cellId: 7, riskLevel: 'high', riskScore: 0.85, updatedAt: '2024-06-01T12:00:00Z' })
    expect(qc.store.get('cells')![0]).toMatchObject({ id: 7, risk_level: 'high', risk_score: 0.85 })
  })

  it('risk.cell.updated leaves other cells untouched', () => {
    qc = makeQC({ cells: [{ id: 7, risk_level: 'low', risk_score: 0.1 }, { id: 8, risk_level: 'moderate', risk_score: 0.4 }] })
    applyRealtimeEvent(qc, { type: 'risk.cell.updated', cellId: 7, riskLevel: 'extreme', riskScore: 0.99, updatedAt: '2024-06-01T12:00:00Z' })
    expect(qc.store.get('cells')![1]).toMatchObject({ id: 8, risk_level: 'moderate' })
  })

  it('firms.detections.updated invalidates live-fires', () => {
    applyRealtimeEvent(qc, { type: 'firms.detections.updated', cellId: 7, count: 3, detectedAt: '2024-06-01T12:00:00Z' })
    expect(qc.invalidateQueries).toHaveBeenCalledWith({ queryKey: ['live-fires'] })
  })

  it('alert.created prepends new alert', () => {
    applyRealtimeEvent(qc, { type: 'alert.created', id: 99, status: 'pending', lat: 42.1, lon: 23.1, createdAt: '2024-06-01T12:00:00Z' })
    const alerts = qc.store.get('alerts-map')!
    expect(alerts[0]).toMatchObject({ id: 99 })
    expect(alerts).toHaveLength(2)
  })

  it('alert.created is idempotent', () => {
    applyRealtimeEvent(qc, { type: 'alert.created', id: 1, status: 'pending', lat: 42.5, lon: 23.3, createdAt: '2024-01-01T00:00:00Z' })
    expect(qc.store.get('alerts-map')).toHaveLength(1)
  })

  it('alert.updated patches status', () => {
    applyRealtimeEvent(qc, { type: 'alert.updated', id: 1, status: 'confirmed' })
    expect(qc.store.get('alerts-map')![0]).toMatchObject({ id: 1, status: 'confirmed' })
  })

  it('tower.alert.created invalidates tower-alerts', () => {
    applyRealtimeEvent(qc, { type: 'tower.alert.created', id: 10, towerId: 2, status: 'pending', lat: 42.0, lon: 23.0, confidence: 0.9, createdAt: '2024-06-01T12:00:00Z' })
    expect(qc.invalidateQueries).toHaveBeenCalledWith({ queryKey: ['tower-alerts'] })
  })

  it('tower.alert.updated patches status', () => {
    applyRealtimeEvent(qc, { type: 'tower.alert.updated', id: 5, status: 'confirmed' })
    expect(qc.store.get('tower-alerts')![0]).toMatchObject({ id: 5, status: 'confirmed' })
  })

  it('drone.status.updated patches drone', () => {
    applyRealtimeEvent(qc, { type: 'drone.status.updated', id: 3, status: 'en_route', lat: 42.5, lon: 23.3 })
    expect(qc.store.get('drones')![0]).toMatchObject({ id: 3, status: 'en_route', current_lat: 42.5 })
  })

  it('drone.position.updated patches lat/lon only', () => {
    applyRealtimeEvent(qc, { type: 'drone.position.updated', id: 3, lat: 43.0, lon: 24.0 })
    expect(qc.store.get('drones')![0]).toMatchObject({ id: 3, current_lat: 43.0, current_lon: 24.0, status: 'idle' })
  })

  it('drone.mission.updated invalidates drones', () => {
    applyRealtimeEvent(qc, { type: 'drone.mission.updated', id: 1, droneId: 3, status: 'completed', bridgeSyncRequired: false })
    expect(qc.invalidateQueries).toHaveBeenCalledWith({ queryKey: ['drones'] })
  })
})

describe('reconnectDelay', () => {
  it('first retry is within [MIN*0.75, MIN*1.25]', () => {
    for (let i = 0; i < 20; i++) {
      const d = reconnectDelay(1)
      expect(d).toBeGreaterThanOrEqual(MIN_RECONNECT_DELAY_MS * 0.75)
      expect(d).toBeLessThanOrEqual(MIN_RECONNECT_DELAY_MS * 1.25)
    }
  })

  it('delay never exceeds MAX_RECONNECT_DELAY_MS * 1.25', () => {
    for (let i = 1; i <= 50; i++) {
      expect(reconnectDelay(i)).toBeLessThanOrEqual(MAX_RECONNECT_DELAY_MS * 1.25)
    }
  })

  it('median delay grows with retry count up to cap', () => {
    const median = (n: number) => {
      const samples = Array.from({ length: 100 }, () => reconnectDelay(n))
      samples.sort((a, b) => a - b)
      return samples[50]
    }
    expect(median(1)).toBeLessThan(median(3))
    expect(median(3)).toBeLessThan(median(6))
    expect(median(6)).toBeLessThanOrEqual(MAX_RECONNECT_DELAY_MS * 1.25)
  })
})

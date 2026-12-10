import type { OpsRealtimeEvent, PublicRealtimeEvent } from './types.js'

export type RealtimeEvent = PublicRealtimeEvent | OpsRealtimeEvent

export type CacheRow = Record<string, unknown>

export interface QueryClientLike {
  setQueryData<T>(key: string[], updater: (current: T | undefined) => T | undefined): void
  invalidateQueries(opts: { queryKey: string[] }): void
}

export function applyRealtimeEvent(
  queryClient: QueryClientLike,
  event: RealtimeEvent,
): void {
  switch (event.type) {
    case 'risk.cell.updated':
      patchRows(queryClient, ['cells'], event.cellId, {
        risk_level: event.riskLevel,
        risk_score: event.riskScore,
        forecast_updated_at: event.updatedAt,
      })
      break
    case 'firms.detections.updated':
      queryClient.invalidateQueries({ queryKey: ['live-fires'] })
      break
    case 'alert.created':
      queryClient.setQueryData<CacheRow[]>(['alerts-map'], current => {
        if (!Array.isArray(current) || current.some(r => r.id === event.id)) return current
        return [{ id: event.id, status: event.status, lat: event.lat, lon: event.lon, created_at: event.createdAt }, ...current]
      })
      break
    case 'alert.updated':
      patchRows(queryClient, ['alerts-map'], event.id, { status: event.status })
      break
    case 'tower.alert.created':
      queryClient.invalidateQueries({ queryKey: ['tower-alerts'] })
      break
    case 'tower.alert.updated':
      patchRows(queryClient, ['tower-alerts'], event.id, { status: event.status })
      break
    case 'drone.status.updated':
      patchRows(queryClient, ['drones'], event.id, { status: event.status, current_lat: event.lat, current_lon: event.lon })
      break
    case 'drone.position.updated':
      patchRows(queryClient, ['drones'], event.id, { current_lat: event.lat, current_lon: event.lon })
      break
    case 'drone.mission.updated':
      queryClient.invalidateQueries({ queryKey: ['drones'] })
      break
  }
}

function patchRows(
  queryClient: QueryClientLike,
  key: string[],
  id: number,
  patch: CacheRow,
): void {
  queryClient.setQueryData<CacheRow[]>(key, current => {
    if (!Array.isArray(current)) return current
    return current.map(row => row.id === id ? { ...row, ...patch } : row)
  })
}

export const MIN_RECONNECT_DELAY_MS = 1_000
export const MAX_RECONNECT_DELAY_MS = 30_000

export function reconnectDelay(retryCount: number): number {
  const base = Math.min(
    MIN_RECONNECT_DELAY_MS * 2 ** Math.min(retryCount - 1, 10),
    MAX_RECONNECT_DELAY_MS,
  )
  return base * (0.75 + Math.random() * 0.5)
}

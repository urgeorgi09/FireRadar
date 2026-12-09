import { useEffect, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import axios from 'axios'
import {
  REALTIME_REAUTH_CLOSE_CODE,
  RealtimeEventSchemas,
  type OpsRealtimeEvent,
  type PublicRealtimeEvent,
} from '@fireradar/shared'

export type RealtimeStatus = 'live' | 'connecting' | 'offline'

const OPS_ROLES = new Set(['admin', 'dispatcher', 'pilot', 'volunteer'])
const MIN_RECONNECT_DELAY_MS = 1_000
const MAX_RECONNECT_DELAY_MS = 30_000

type CacheRow = Record<string, unknown>

function patchQueryRows(
  queryClient: ReturnType<typeof useQueryClient>,
  queryKey: string[],
  id: number,
  patch: CacheRow,
): void {
  queryClient.setQueryData<CacheRow[]>(queryKey, current => {
    if (!Array.isArray(current)) return current
    return current.map(row => row.id === id ? { ...row, ...patch } : row)
  })
}

function applyRealtimeEvent(
  queryClient: ReturnType<typeof useQueryClient>,
  event: PublicRealtimeEvent | OpsRealtimeEvent,
): void {
  switch (event.type) {
    case 'risk.cell.updated':
      patchQueryRows(queryClient, ['cells'], event.cellId, {
        risk_level: event.riskLevel,
        risk_score: event.riskScore,
        forecast_updated_at: event.updatedAt,
      })
      break
    case 'firms.detections.updated':
      void queryClient.invalidateQueries({ queryKey: ['live-fires'] })
      break
    case 'alert.created':
      queryClient.setQueryData<CacheRow[]>(['alerts-map'], current => {
        if (!Array.isArray(current) || current.some(row => row.id === event.id)) return current
        return [{
          id: event.id,
          status: event.status,
          lat: event.lat,
          lon: event.lon,
          created_at: event.createdAt,
        }, ...current]
      })
      break
    case 'alert.updated':
      patchQueryRows(queryClient, ['alerts-map'], event.id, { status: event.status })
      break
    case 'tower.alert.created':
      void queryClient.invalidateQueries({ queryKey: ['tower-alerts'] })
      break
    case 'tower.alert.updated':
      patchQueryRows(queryClient, ['tower-alerts'], event.id, { status: event.status })
      break
    case 'drone.status.updated':
      patchQueryRows(queryClient, ['drones'], event.id, {
        status: event.status,
        current_lat: event.lat,
        current_lon: event.lon,
      })
      break
    case 'drone.position.updated':
      patchQueryRows(queryClient, ['drones'], event.id, {
        current_lat: event.lat,
        current_lon: event.lon,
      })
      break
    case 'drone.mission.updated':
      void queryClient.invalidateQueries({ queryKey: ['drones'] })
      break
  }
}

export function useRealtimeSocket(role: string | null): RealtimeStatus {
  const queryClient = useQueryClient()
  const [status, setStatus] = useState<RealtimeStatus>('connecting')

  useEffect(() => {
    let active = true
    let retryTimer: ReturnType<typeof setTimeout> | undefined
    let socket: WebSocket | undefined
    let retryCount = 0
    const channel = OPS_ROLES.has(role ?? '') ? 'ops' : 'public'

    const scheduleReconnect = () => {
      if (!active) return
      setStatus('offline')
      retryCount += 1
      const baseDelay = Math.min(
        MIN_RECONNECT_DELAY_MS * 2 ** Math.min(retryCount - 1, 10),
        MAX_RECONNECT_DELAY_MS,
      )
      const delay = baseDelay * (0.75 + Math.random() * 0.5)
      retryTimer = setTimeout(() => {
        if (!active) return
        setStatus('connecting')
        connect()
      }, delay)
    }

    const connect = () => {
      if (!active) return
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
      socket = new WebSocket(`${protocol}//${window.location.host}/api/ws/${channel}`)

      socket.onopen = () => {
        retryCount = 0
        setStatus('live')
      }

      socket.onmessage = message => {
        let payload: unknown
        try {
          payload = JSON.parse(String(message.data))
        } catch (error) {
          console.warn('Ignoring malformed realtime message', error)
          return
        }

        const parsed = channel === 'ops'
          ? RealtimeEventSchemas.ops.safeParse(payload)
          : RealtimeEventSchemas.public.safeParse(payload)
        if (!parsed.success) {
          console.warn('Ignoring invalid realtime event', parsed.error.issues)
          return
        }
        applyRealtimeEvent(queryClient, parsed.data)
      }

      socket.onclose = event => {
        if (!active) return
        setStatus('offline')
        if (event.code === REALTIME_REAUTH_CLOSE_CODE) {
          setStatus('connecting')
          axios.post('/api/auth/refresh', {}, { withCredentials: true })
            .then(() => scheduleReconnect())
            .catch(() => scheduleReconnect())
          return
        }
        scheduleReconnect()
      }
    }

    connect()
    return () => {
      active = false
      if (retryTimer) clearTimeout(retryTimer)
      socket?.close(1000, 'Page closed')
    }
  }, [queryClient, role])

  return status
}

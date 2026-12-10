import { useEffect, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import axios from 'axios'
import {
  REALTIME_REAUTH_CLOSE_CODE,
  RealtimeEventSchemas,
  applyRealtimeEvent,
  reconnectDelay,
} from '@fireradar/shared'

export type RealtimeStatus = 'live' | 'connecting' | 'offline'

const OPS_ROLES = new Set(['admin', 'dispatcher', 'pilot', 'volunteer'])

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
      retryTimer = setTimeout(() => {
        if (!active) return
        setStatus('connecting')
        connect()
      }, reconnectDelay(retryCount))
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

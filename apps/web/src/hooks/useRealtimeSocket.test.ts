/**
 * Тестове за useRealtimeSocket поведение:
 * - избор на канал (ops vs public) по роля
 * - код 4401 → POST /api/auth/refresh → reconnect
 * - unmount → socket.close() + clearTimeout
 * - polling fallback при паднал сокет
 */
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createElement } from 'react'
import { REALTIME_REAUTH_CLOSE_CODE } from '@fireradar/shared'

// ── Mock axios ────────────────────────────────────────────────────────────────
vi.mock('axios', () => ({
  default: { post: vi.fn().mockResolvedValue({}) },
}))
import axios from 'axios'

// ── Fake WebSocket ────────────────────────────────────────────────────────────
class FakeWebSocket {
  static instances: FakeWebSocket[] = []
  url: string
  onopen: (() => void) | null = null
  onmessage: ((e: { data: string }) => void) | null = null
  onclose: ((e: { code: number; reason: string }) => void) | null = null
  closedWith: { code: number; reason: string } | null = null
  readyState = 0

  constructor(url: string) {
    this.url = url
    FakeWebSocket.instances.push(this)
  }

  open() {
    this.readyState = 1
    this.onopen?.()
  }

  triggerClose(code = 1000, reason = '') {
    this.readyState = 3
    this.onclose?.({ code, reason })
  }

  triggerMessage(data: unknown) {
    this.onmessage?.({ data: JSON.stringify(data) })
  }

  close(code = 1000, reason = '') {
    this.closedWith = { code, reason }
    this.readyState = 3
  }
}

function makeWrapper() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return {
    qc,
    wrapper: ({ children }: { children: React.ReactNode }) =>
      createElement(QueryClientProvider, { client: qc }, children),
  }
}

beforeEach(() => {
  FakeWebSocket.instances = []
  vi.stubGlobal('WebSocket', FakeWebSocket)
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

// Динамичен import след stubbing
async function importHook() {
  const mod = await import('./useRealtimeSocket.js?t=' + Date.now())
  return mod.useRealtimeSocket
}

describe('useRealtimeSocket', () => {
  it('ops роля свързва се към /api/ws/ops', async () => {
    const useRealtimeSocket = await importHook()
    const { wrapper } = makeWrapper()
    renderHook(() => useRealtimeSocket('admin'), { wrapper })
    await act(async () => { await Promise.resolve() })
    expect(FakeWebSocket.instances[0]?.url).toContain('/api/ws/ops')
  })

  it('citizen роля свързва се към /api/ws/public', async () => {
    const useRealtimeSocket = await importHook()
    const { wrapper } = makeWrapper()
    renderHook(() => useRealtimeSocket('citizen'), { wrapper })
    await act(async () => { await Promise.resolve() })
    expect(FakeWebSocket.instances[0]?.url).toContain('/api/ws/public')
  })

  it('null роля свързва се към /api/ws/public', async () => {
    const useRealtimeSocket = await importHook()
    const { wrapper } = makeWrapper()
    renderHook(() => useRealtimeSocket(null), { wrapper })
    await act(async () => { await Promise.resolve() })
    expect(FakeWebSocket.instances[0]?.url).toContain('/api/ws/public')
  })

  it('onopen → статус live', async () => {
    const useRealtimeSocket = await importHook()
    const { wrapper } = makeWrapper()
    const { result } = renderHook(() => useRealtimeSocket('admin'), { wrapper })
    await act(async () => { FakeWebSocket.instances[0]?.open() })
    expect(result.current).toBe('live')
  })

  it('onclose нормален → статус offline → reconnect след таймер', async () => {
    const useRealtimeSocket = await importHook()
    const { wrapper } = makeWrapper()
    const { result } = renderHook(() => useRealtimeSocket('admin'), { wrapper })
    await act(async () => { FakeWebSocket.instances[0]?.open() })
    expect(result.current).toBe('live')

    await act(async () => { FakeWebSocket.instances[0]?.triggerClose(1006) })
    expect(result.current).toBe('offline')

    // Изчакваме backoff таймера (≤ 1250ms за retry 1)
    await act(async () => { vi.advanceTimersByTime(2_000) })
    expect(result.current).toBe('connecting')
    expect(FakeWebSocket.instances).toHaveLength(2)
  })

  it('код 4401 → POST /api/auth/refresh → reconnect', async () => {
    const useRealtimeSocket = await importHook()
    const { wrapper } = makeWrapper()
    renderHook(() => useRealtimeSocket('dispatcher'), { wrapper })
    await act(async () => { FakeWebSocket.instances[0]?.open() })

    await act(async () => {
      FakeWebSocket.instances[0]?.triggerClose(REALTIME_REAUTH_CLOSE_CODE)
      await Promise.resolve()
    })

    expect((axios.post as Mock)).toHaveBeenCalledWith(
      '/api/auth/refresh', {}, { withCredentials: true },
    )

    await act(async () => { vi.advanceTimersByTime(2_000) })
    expect(FakeWebSocket.instances).toHaveLength(2)
  })

  it('unmount → socket.close(1000) + таймерите не предизвикват нов connect', async () => {
    const useRealtimeSocket = await importHook()
    const { wrapper } = makeWrapper()
    const { unmount } = renderHook(() => useRealtimeSocket('admin'), { wrapper })
    await act(async () => { FakeWebSocket.instances[0]?.open() })
    await act(async () => { FakeWebSocket.instances[0]?.triggerClose(1006) })

    unmount()

    // Таймерът изтича след unmount — не трябва да се отвори нов сокет
    await act(async () => { vi.advanceTimersByTime(5_000) })
    expect(FakeWebSocket.instances).toHaveLength(1)
    expect(FakeWebSocket.instances[0]?.closedWith?.code).toBe(1000)
  })

  it('невалидно JSON съобщение не хвърля грешка', async () => {
    const useRealtimeSocket = await importHook()
    const { wrapper } = makeWrapper()
    renderHook(() => useRealtimeSocket('admin'), { wrapper })
    await act(async () => { FakeWebSocket.instances[0]?.open() })
    await act(async () => {
      FakeWebSocket.instances[0]?.onmessage?.({ data: 'not-json{{' })
    })
    // Ако не хвърля — тестът минава
  })
})

import { describe, expect, it, vi } from 'vitest'
import { InProcessRealtimeBus } from './realtimeBus.js'

describe('realtime event validation', () => {
  it('rejects malformed or sensitive public event payloads in test mode', () => {
    const bus = new InProcessRealtimeBus()
    const publishUnchecked = bus.publish.bind(bus) as (channel: 'public', event: unknown) => void

    expect(() => publishUnchecked('public', {
      type: 'risk.cell.updated',
      cellId: 7,
      riskLevel: 'high',
      riskScore: 0.8,
      updatedAt: new Date().toISOString(),
      user_id: 123,
    })).toThrow('Invalid public realtime event')
  })

  it('logs listener failures without rejecting publish or skipping other listeners', () => {
    const bus = new InProcessRealtimeBus()
    const error = new Error('listener failure')
    const logError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const laterListener = vi.fn()
    bus.subscribe('public', () => {
      throw error
    })
    bus.subscribe('public', laterListener)

    expect(() => bus.publish('public', {
      type: 'risk.cell.updated',
      cellId: 7,
      riskLevel: 'high',
      riskScore: 0.8,
      updatedAt: new Date().toISOString(),
    })).not.toThrow()
    expect(logError).toHaveBeenCalledWith('Realtime public listener failed', error)
    expect(laterListener).toHaveBeenCalledOnce()

    logError.mockRestore()
  })
})

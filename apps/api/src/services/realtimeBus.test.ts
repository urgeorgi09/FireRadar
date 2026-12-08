import { describe, expect, it } from 'vitest'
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
})

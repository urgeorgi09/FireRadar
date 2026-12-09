import { afterEach, describe, expect, it, vi } from 'vitest'

const { query } = vi.hoisted(() => ({ query: vi.fn() }))
vi.mock('../db/client.js', () => ({ default: query }))

import { recoverDrones } from './recoverDrones.js'

describe('recoverDrones', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.clearAllMocks()
  })

  it('preserves unfinished mission state after restart and marks it for resynchronization when the bridge is unavailable', async () => {
    const statements: string[] = []
    query.mockImplementation(async (strings: TemplateStringsArray) => {
      const statement = strings.join(' ')
      statements.push(statement)
      if (statement.includes('FROM drone_missions'))
        return [{
          mission_id: 21,
          drone_id: 4,
          status: 'en_route',
          bridge_sync_required: false,
          is_simulated: false,
        }]
      return []
    })
    const bridgeClient = {
      isConfiguredFor: vi.fn(() => false),
      abortMission: vi.fn(async () => false),
      syncMission: vi.fn(async () => false),
    }
    const onBridgeError = vi.fn()

    await recoverDrones({ bridgeClient, onBridgeError })

    expect(bridgeClient.syncMission).toHaveBeenCalledWith(
      expect.objectContaining({ missionId: 21, droneId: 4, status: 'en_route' }),
    )
    expect(statements.some(statement => statement.includes('bridge_sync_required'))).toBe(true)
    expect(statements.some(statement => /status\s*=\s*'completed'/i.test(statement))).toBe(false)
    expect(onBridgeError).toHaveBeenCalledWith(expect.any(Error), 21)
  })

  it('clears the resynchronization flag after a bridge acknowledgement without completing the mission', async () => {
    const statements: string[] = []
    query.mockImplementation(async (strings: TemplateStringsArray) => {
      const statement = strings.join(' ')
      statements.push(statement)
      if (statement.includes('FROM drone_missions'))
        return [{
          mission_id: 22,
          drone_id: 5,
          status: 'returning',
          bridge_sync_required: true,
          is_simulated: false,
        }]
      return []
    })
    const bridgeClient = {
      isConfiguredFor: vi.fn(() => true),
      abortMission: vi.fn(async () => true),
      syncMission: vi.fn(async () => true),
    }

    await recoverDrones({ bridgeClient })

    expect(bridgeClient.syncMission).toHaveBeenCalledOnce()
    expect(statements.some(statement => /bridge_sync_required\s*=\s*false/i.test(statement))).toBe(true)
    expect(statements.some(statement => /status\s*=\s*'completed'/i.test(statement))).toBe(false)
  })
})

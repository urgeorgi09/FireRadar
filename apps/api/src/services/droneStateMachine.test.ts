import { describe, expect, it } from 'vitest'
import { assertTransition } from './droneStateMachine.js'

describe('drone state transitions', () => {
  const allowedDrones: Record<string, string[]> = {
    idle: ['en_route'],
    en_route: ['inspecting', 'firefighting', 'returning', 'idle'],
    inspecting: ['returning', 'idle'],
    firefighting: ['returning', 'idle'],
    returning: ['idle'],
  }
  const allowedMissions: Record<string, string[]> = {
    queued: ['dispatched', 'aborted_override', 'failed'],
    dispatched: ['en_route', 'aborted_override', 'failed'],
    en_route: ['on_station', 'returning', 'aborted_override', 'failed'],
    on_station: ['returning', 'aborted_override', 'failed'],
    returning: ['completed', 'aborted_override', 'failed'],
    completed: [],
    aborted_override: [],
    failed: [],
  }

  it('accepts only the defined drone transitions for every status pair', () => {
    for (const from of Object.keys(allowedDrones)) {
      for (const to of Object.keys(allowedDrones)) {
        if (allowedDrones[from].includes(to)) {
          expect(() => assertTransition(from, to), `${from} -> ${to}`).not.toThrow()
        } else {
          expect(() => assertTransition(from, to), `${from} -> ${to}`).toThrow()
        }
      }
    }
  })

  it('accepts only the defined mission transitions for every status pair', () => {
    for (const from of Object.keys(allowedMissions)) {
      for (const to of Object.keys(allowedMissions)) {
        if (allowedMissions[from].includes(to)) {
          expect(() => assertTransition('drone_mission', from, to), `${from} -> ${to}`).not.toThrow()
        } else {
          expect(() => assertTransition('drone_mission', from, to), `${from} -> ${to}`).toThrow()
        }
      }
    }
  })
})

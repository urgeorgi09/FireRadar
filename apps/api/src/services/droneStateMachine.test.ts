import { describe, expect, it } from 'vitest'
import { assertTransition } from './droneStateMachine.js'

describe('drone state transitions', () => {
  const allowed: Record<string, string[]> = {
    idle: ['en_route'],
    en_route: ['inspecting', 'firefighting', 'returning', 'idle'],
    inspecting: ['returning', 'idle'],
    firefighting: ['returning', 'idle'],
    returning: ['idle'],
  }
  const statuses = Object.keys(allowed)

  it('accepts only the defined transitions for every status pair', () => {
    for (const from of statuses) {
      for (const to of statuses) {
        if (allowed[from].includes(to)) {
          expect(() => assertTransition(from, to), `${from} -> ${to}`).not.toThrow()
        } else {
          expect(() => assertTransition(from, to), `${from} -> ${to}`).toThrow()
        }
      }
    }
  })
})

import { describe, expect, it } from 'vitest'
import { fwiToClass } from './fwi.js'

describe('fwiToClass', () => {
  it.each([
    [5.199, 'very-low'],
    [5.2, 'low'],
    [11.199, 'low'],
    [11.2, 'moderate'],
    [21.299, 'moderate'],
    [21.3, 'high'],
    [38, 'high'],
    [38.001, 'extreme'],
  ] as const)('classifies FWI %s as %s', (fwi, expected) => {
    expect(fwiToClass(fwi)).toBe(expected)
  })

  it('rejects a non-finite FWI value', () => {
    expect(() => fwiToClass(Number.NaN)).toThrow('FWI must be a finite number')
  })
})

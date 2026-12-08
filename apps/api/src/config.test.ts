import { afterEach, describe, expect, it } from 'vitest'
import { getAllowedOrigins } from './config.js'

const originalNodeEnv = process.env.NODE_ENV
const originalAllowedOrigins = process.env.ALLOWED_ORIGINS

afterEach(() => {
  if (originalNodeEnv === undefined) delete process.env.NODE_ENV
  else process.env.NODE_ENV = originalNodeEnv

  if (originalAllowedOrigins === undefined) delete process.env.ALLOWED_ORIGINS
  else process.env.ALLOWED_ORIGINS = originalAllowedOrigins
})

describe('getAllowedOrigins', () => {
  it('uses the production allowlist when ALLOWED_ORIGINS is unset', () => {
    process.env.NODE_ENV = 'production'
    delete process.env.ALLOWED_ORIGINS

    expect(getAllowedOrigins()).toEqual([
      'https://fireradar-bg.org',
      'https://www.fireradar-bg.org',
      'https://admin.fireradar-bg.org',
    ])
  })

  it('rejects a wildcard origin', () => {
    process.env.NODE_ENV = 'production'
    process.env.ALLOWED_ORIGINS = 'https://fireradar-bg.org, *'

    expect(() => getAllowedOrigins())
      .toThrow('ALLOWED_ORIGINS must contain explicit origins; wildcard CORS is not allowed')
  })
})

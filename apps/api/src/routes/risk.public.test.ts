import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Fastify from 'fastify'

const { query } = vi.hoisted(() => ({
  query: vi.fn(),
}))
vi.mock('../db/client.js', () => ({ default: query }))
vi.mock('../services/bulgariaBoundary.js', () => ({
  loadBulgariaBoundaryGeoJSON: () => JSON.stringify({
    type: 'Polygon',
    coordinates: [[[22, 41], [29, 41], [29, 45], [22, 45], [22, 41]]],
  }),
}))
vi.mock('../services/model.js', () => ({ predictRisk: vi.fn() }))
vi.mock('../services/openMeteo.js', () => ({ fetchOpenMeteoArchive: vi.fn() }))

import riskRoutes from './risk.js'

describe('public map GET routes', () => {
  let app: ReturnType<typeof Fastify>

  beforeEach(async () => {
    query.mockImplementation(async (strings: TemplateStringsArray) => {
      const statement = strings.join(' ')
      if (statement.includes('FROM cells c')) {
        return [{
          id: 1,
          lat: 42.6,
          lon: 23.3,
          geom: { type: 'Point', coordinates: [23.3, 42.6] },
          fwi: 8,
          risk_level: 'moderate',
          risk_score: 0.4,
          risk_source: 'model',
          explanation: null,
          forecast_at: '2026-12-09T12:00:00.000Z',
          forecast_updated_at: '2026-12-09T12:00:00.000Z',
        }]
      }
      if (statement.includes('detected_at::text AS date')) {
        return [{ date: '2026-12-08', count: 1 }]
      }
      if (statement.includes('FROM fires')) {
        return [{
          id: 1,
          lat: 42.6,
          lon: 23.3,
          brightness: 310,
          confidence: 'high',
          detected_at: '2026-12-09T10:00:00.000Z',
          geom: { type: 'Point', coordinates: [23.3, 42.6] },
        }]
      }
      return []
    })
    app = Fastify()
    await app.register(riskRoutes, { prefix: '/risk' })
    await app.ready()
  })

  afterEach(async () => {
    await app.close()
    vi.clearAllMocks()
  })

  it.each(['/risk/cells', '/risk/fires/recent', '/risk/fires/top-date'])(
    'serves anonymous public map data from %s without personal fields',
    async url => {
      const response = await app.inject({ method: 'GET', url })

      expect(response.statusCode).toBe(200)
      expect(response.body).not.toMatch(/user_id|email/i)
    },
  )
})

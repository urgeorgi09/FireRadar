import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Fastify from 'fastify'
import rateLimit from '@fastify/rate-limit'
import sensorRoutes from './sensors.js'
import { realtimeBus } from '../services/realtimeBus.js'

const { query, begin } = vi.hoisted(() => ({
  query: vi.fn(),
  begin: vi.fn(),
}))
vi.mock('../db/client.js', () => ({
  default: Object.assign(query, { begin, json: vi.fn(value => value) }),
}))
vi.mock('../services/bulgariaBoundary.js', () => ({
  loadBulgariaBoundaryGeoJSON: () => '{"type":"Polygon","coordinates":[]}',
}))

describe('sensor alert event publication', () => {
  let app: ReturnType<typeof Fastify>

  beforeEach(async () => {
    query.mockImplementation(async (strings: TemplateStringsArray) => {
      const statement = strings.join('')
      if (statement.includes('FROM sensor_api_keys'))
        return [{ tower_id: 3, active: true, tower_name: 'Tower 3' }]
      if (statement.includes('ST_Intersects')) return [{ inside: true }]
      return []
    })
    begin.mockImplementation(async (callback: (tx: (strings: TemplateStringsArray) => Promise<unknown[]>) => unknown) =>
      callback(async strings => {
        if (strings.join('').includes('INSERT INTO tower_alerts')) {
          return [{
            id: 12, tower_id: 3, lat: 42.6, lon: 23.3, confidence: 0.9,
            status: 'pending', created_at: new Date('2026-12-01T10:00:00.000Z'),
          }]
        }
        return []
      }),
    )
    app = Fastify()
    await app.register(rateLimit, { global: false })
    await app.register(sensorRoutes)
    await app.ready()
  })

  afterEach(async () => {
    await app.close()
    vi.clearAllMocks()
  })

  it('publishes the sensor alert after its database transaction commits', async () => {
    const events: unknown[] = []
    const unsubscribe = realtimeBus.subscribe('ops', event => events.push(event))
    const response = await app.inject({
      method: 'POST',
      url: '/tower-alert',
      headers: { 'x-api-key': 'sensor-test-key' },
      payload: { lat: 42.6, lon: 23.3, confidence: 0.9 },
    })
    unsubscribe()

    expect(response.statusCode).toBe(200)
    expect(begin).toHaveBeenCalledOnce()
    expect(events).toMatchObject([{
      type: 'tower.alert.created',
      id: 12,
      towerId: 3,
      lat: 42.6,
      lon: 23.3,
    }])
    expect(events[0]).not.toHaveProperty('user_id')
  })

  it('does not publish the sensor alert when its transaction rolls back', async () => {
    begin.mockImplementation(async (callback: (tx: (strings: TemplateStringsArray) => Promise<unknown[]>) => unknown) => {
      await callback(async strings => {
        if (strings.join('').includes('INSERT INTO tower_alerts')) {
          return [{
            id: 13, tower_id: 3, lat: 42.6, lon: 23.3, confidence: 0.9,
            status: 'pending', created_at: new Date('2026-12-01T10:00:00.000Z'),
          }]
        }
        return []
      })
      throw new Error('transaction rolled back')
    })
    const events: unknown[] = []
    const unsubscribe = realtimeBus.subscribe('ops', event => events.push(event))
    const response = await app.inject({
      method: 'POST',
      url: '/tower-alert',
      headers: { 'x-api-key': 'sensor-test-key' },
      payload: { lat: 42.6, lon: 23.3, confidence: 0.9 },
    })
    unsubscribe()

    expect(response.statusCode).toBe(500)
    expect(events).toHaveLength(0)
  })
})

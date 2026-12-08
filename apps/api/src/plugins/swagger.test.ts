import { afterEach, describe, expect, it } from 'vitest'
import Fastify from 'fastify'
import { registerSwagger } from './swagger.js'

describe('Swagger registration', () => {
  let app: ReturnType<typeof Fastify>

  afterEach(async () => {
    await app.close()
  })

  it('does not expose documentation in production', async () => {
    app = Fastify()
    await registerSwagger(app, 'production')

    const response = await app.inject('/docs')
    expect(response.statusCode).toBe(404)
  })

  it('keeps Swagger available outside production', async () => {
    app = Fastify()
    await registerSwagger(app, 'development')

    const response = await app.inject('/docs/json')
    expect(response.statusCode).toBe(200)
  })
})

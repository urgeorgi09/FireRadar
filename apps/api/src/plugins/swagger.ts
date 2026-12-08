import type { FastifyInstance } from 'fastify'
import swagger from '@fastify/swagger'
import swaggerUi from '@fastify/swagger-ui'

export async function registerSwagger(app: FastifyInstance, nodeEnv = process.env.NODE_ENV) {
  if (nodeEnv === 'production') return

  await app.register(swagger, {
    openapi: {
      info: {
        title: 'FireRadar API',
        version: '1.0.0',
        description: 'API за система за ранно предупреждение при горски пожари. Процентният резултат от модела е относителен риск, а не калибрирана вероятност за пожар.',
      },
      components: {
        securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } },
      },
    },
  })
  await app.register(swaggerUi, {
    routePrefix: '/docs',
    transformStaticCSP: header => header.replace("script-src 'self'", "script-src 'self' 'unsafe-inline'"),
  })
}

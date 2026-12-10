/**
 * Push нотификации — управление на абонаменти.
 *
 * POST   /push/subscribe   — upsert на абонамент (автентикиран или анонимен)
 * DELETE /push/subscribe   — деактивира абонамент по токен
 *
 * Анонимни абонати са позволени (user_id = NULL) — Expo токенът е достатъчна
 * идентификация за мобилното устройство.
 * Rate limit: 20 req/час на IP — защита срещу масово абониране.
 */
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { Expo } from 'expo-server-sdk'
import sql from '../db/client.js'
import { PushSubscribeSchema } from '@fireradar/shared'

export default async function pushRoutes(app: FastifyInstance) {
  // ── POST /push/subscribe ─────────────────────────────────────────────────
  app.post('/subscribe', {
    config: { rateLimit: { max: 20, timeWindow: '1 hour' } },
  }, async (req, reply) => {
    const body = PushSubscribeSchema.safeParse(req.body)
    if (!body.success) {
      const msg = body.error.issues[0]?.message ?? 'Невалидни данни'
      return reply.status(400).send({ error: msg })
    }

    const { expo_push_token, device_platform, home_lon, home_lat, radius_km, min_risk_class } =
      body.data

    // Валидираме формата на Expo токена
    if (!Expo.isExpoPushToken(expo_push_token)) {
      return reply.status(400).send({ error: 'Невалиден Expo push токен' })
    }

    // Опционална автентикация — ако потребителят е влязъл, пазим user_id
    let userId: number | null = null
    const cookieToken = (req.cookies as Record<string, string>)?.access_token
    const bearerHeader = req.headers.authorization
    const rawToken = cookieToken ?? (bearerHeader?.startsWith('Bearer ') ? bearerHeader.slice(7) : undefined)
    if (rawToken) {
      try {
        const claims = (req.server as any).jwt.verify(rawToken) as { id?: unknown }
        if (typeof claims.id === 'number') userId = claims.id
      } catch {
        // Невалиден/изтекъл токен — продължаваме анонимно
      }
    }

    // Upsert — ON CONFLICT (expo_push_token) обновява всички полета
    const [sub] = await sql`
      INSERT INTO push_subscriptions
        (expo_push_token, user_id, device_platform, home_geom, radius_km, min_risk_class, is_active, updated_at)
      VALUES (
        ${expo_push_token},
        ${userId},
        ${device_platform},
        ST_SetSRID(ST_MakePoint(${home_lon}, ${home_lat}), 4326),
        ${radius_km},
        ${min_risk_class ?? null},
        true,
        NOW()
      )
      ON CONFLICT (expo_push_token) DO UPDATE SET
        user_id         = EXCLUDED.user_id,
        device_platform = EXCLUDED.device_platform,
        home_geom       = EXCLUDED.home_geom,
        radius_km       = EXCLUDED.radius_km,
        min_risk_class  = EXCLUDED.min_risk_class,
        is_active       = true,
        updated_at      = NOW()
      RETURNING id, expo_push_token, device_platform, radius_km, min_risk_class, is_active, updated_at
    `
    return reply.status(200).send(sub)
  })

  // ── DELETE /push/subscribe ───────────────────────────────────────────────
  app.delete('/subscribe', {
    config: { rateLimit: { max: 20, timeWindow: '1 hour' } },
  }, async (req, reply) => {
    const body = z.object({
      expo_push_token: z.string().min(1, 'Токенът е задължителен'),
    }).safeParse(req.body)
    if (!body.success) {
      return reply.status(400).send({ error: 'expo_push_token е задължителен' })
    }

    const [updated] = await sql`
      UPDATE push_subscriptions
      SET is_active = false, updated_at = NOW()
      WHERE expo_push_token = ${body.data.expo_push_token}
      RETURNING id
    `
    if (!updated) {
      // Идемпотентно — ако токенът не съществува, връщаме 200
      return reply.status(200).send({ unsubscribed: false, message: 'Токенът не е намерен' })
    }
    return reply.status(200).send({ unsubscribed: true })
  })
}

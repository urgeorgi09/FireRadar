/**
 * Авторизация — JWT от httpOnly бисквитка или Bearer + cookie CSRF проверка.
 *
 * requireActiveUser():
 *   1. Чете access_token от Cookie (приоритет) или Authorization: Bearer.
 *   2. Верифицира JWT подписа.
 *   3. Проверява базата (user active + role).
 *   4. За cookie-authenticated state-changing заявки — проверява CSRF
 *      double-submit: XSRF-TOKEN cookie == X-CSRF-Token header.
 *      Само валиден Bearer auth пропуска CSRF.
 *      Публичните endpoints (POST /alerts с Turnstile, POST /sensors/tower-alert
 *      с X-API-Key) са изключени от CSRF проверката чрез skipCsrf: true.
 */
import type { FastifyReply, FastifyRequest } from 'fastify'
import sql from '../db/client.js'

type UserRole = 'dispatcher' | 'admin' | 'pilot' | 'volunteer' | 'citizen' | 'observer'

const CSRF_SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

export async function findActiveUser(id: number) {
  if (!Number.isSafeInteger(id) || id <= 0) return null
  const [user] = await sql<{ id: number; email: string; role: string; active: boolean }[]>`
    SELECT id, email, role, active FROM users WHERE id = ${id}
  `
  return user?.active ? user : null
}

export function requireActiveUser(allowedRoles: readonly UserRole[], opts?: { skipCsrf?: boolean }) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const authentication = extractToken(req)
    if (!authentication) return reply.status(401).send({ error: 'Не сте влезли в системата' })

    let claims: { id?: unknown; exp?: unknown }
    try {
      claims = (req.server as any).jwt.verify(authentication.token) as { id?: unknown; exp?: unknown }
    } catch {
      return reply.status(401).send({ error: 'Невалиден или изтекъл токен' })
    }

    if (typeof claims.id !== 'number')
      return reply.status(401).send({ error: 'Невалиден токен' })

    const user = await findActiveUser(claims.id)
    if (!user) return reply.status(401).send({ error: 'Потребителят е неактивен или не съществува' })
    if (!allowedRoles.includes(user.role as UserRole))
      return reply.status(403).send({ error: 'Нямате права за тази операция' })

    if (!opts?.skipCsrf && authentication.source === 'cookie' && !checkCsrf(req, reply)) return

    req.user = { ...claims, id: user.id, role: user.role, email: user.email }
  }
}

export async function requireVerifiedDronePilot(req: FastifyRequest, reply: FastifyReply) {
  const user = req.user as { id: number; role: string } | undefined
  if (user?.role !== 'pilot') return

  const [operator] = await sql`
    SELECT user_id
    FROM drone_operators
    WHERE user_id = ${user.id}
      AND is_verified = true
      AND license_expires_at > NOW()
  `
  if (!operator)
    return reply.status(403).send({
      error: 'Достъпът на пилот е ограничен до верифициран профил с действащ лиценз; техническо ограничение; изисква ръчна правна проверка.',
    })
}

/**
 * Cookie auth keeps priority when both credentials are present. Only a
 * successfully verified Bearer token authenticates without CSRF protection.
 */
function extractToken(req: FastifyRequest): { token: string; source: 'cookie' | 'bearer' } | null {
  const cookieToken = (req.cookies as Record<string, string>)?.access_token
  if (cookieToken) return { token: cookieToken, source: 'cookie' }

  // Bearer is used only when there is no access cookie.
  const authHeader = req.headers.authorization
  if (authHeader?.startsWith('Bearer ')) return { token: authHeader.slice(7), source: 'bearer' }

  return null
}

/** Проверява CSRF double-submit. Хвърля 403 ако не съвпада. */
function checkCsrf(req: FastifyRequest, reply: FastifyReply): boolean {
  if (CSRF_SAFE_METHODS.has(req.method)) return true

  const cookieToken  = (req.cookies as Record<string, string>)?.['XSRF-TOKEN']
  const headerToken  = req.headers['x-csrf-token'] as string | undefined

  if (!cookieToken || !headerToken || cookieToken !== headerToken) {
    reply.status(403).send({ error: 'Невалиден CSRF токен' })
    return false
  }
  return true
}

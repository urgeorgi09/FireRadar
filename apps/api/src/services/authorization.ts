/**
 * Авторизация — JWT от httpOnly бисквитка + CSRF double-submit проверка.
 *
 * requireActiveUser():
 *   1. Чете access_token от Cookie (httpOnly).
 *   2. Верифицира JWT подписа.
 *   3. Проверява базата (user active + role).
 *   4. За state-changing методи (POST/PATCH/PUT/DELETE) — проверява
 *      CSRF double-submit: XSRF-TOKEN cookie == X-CSRF-Token header.
 *      Публичните endpoints (POST /alerts с Turnstile, POST /sensors/tower-alert
 *      с X-API-Key) са изключени от CSRF проверката чрез skipCsrf: true.
 */
import type { FastifyReply, FastifyRequest } from 'fastify'
import sql from '../db/client.js'

type StaffRole = 'dispatcher' | 'admin'

const CSRF_SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

export async function findActiveUser(id: number) {
  if (!Number.isSafeInteger(id) || id <= 0) return null
  const [user] = await sql<{ id: number; email: string; role: string; active: boolean }[]>`
    SELECT id, email, role, active FROM users WHERE id = ${id}
  `
  return user?.active ? user : null
}

/**
 * Извлича access JWT от хедъра или бисквитката.
 * Поддържа и стария Bearer формат за обратна съвместимост с тестовете.
 */
function extractToken(req: FastifyRequest): string | null {
  // 1. httpOnly бисквитка (новият начин)
  const cookieToken = (req.cookies as Record<string, string>)?.access_token
  if (cookieToken) return cookieToken

  // 2. Authorization: Bearer <token> (стар начин — само в тестове и dev)
  const authHeader = req.headers.authorization
  if (authHeader?.startsWith('Bearer ')) return authHeader.slice(7)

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

export function requireActiveUser(allowedRoles: readonly StaffRole[], opts?: { skipCsrf?: boolean }) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const token = extractToken(req)
    if (!token) return reply.status(401).send({ error: 'Не сте влезли в системата' })

    // Верифицираме JWT директно (req.jwtVerify() чете само Authorization header)
    let claims: { id?: unknown }
    try {
      claims = (req.server as any).jwt.verify(token) as { id?: unknown }
    } catch {
      return reply.status(401).send({ error: 'Невалиден или изтекъл токен' })
    }

    if (typeof claims.id !== 'number')
      return reply.status(401).send({ error: 'Невалиден токен' })

    const user = await findActiveUser(claims.id)
    if (!user) return reply.status(401).send({ error: 'Потребителят е неактивен или не съществува' })
    if (!allowedRoles.includes(user.role as StaffRole))
      return reply.status(403).send({ error: 'Нямате права за тази операция' })

    // CSRF проверка за state-changing заявки
    if (!opts?.skipCsrf) {
      if (!checkCsrf(req, reply)) return
    }

    req.user = { ...claims, id: user.id, role: user.role, email: user.email }
  }
}

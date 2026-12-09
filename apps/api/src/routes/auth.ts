/**
 * Автентикация — login, refresh, logout, /me.
 *
 * Сигурностен модел:
 *   access_token  → httpOnly, Secure (само в production), SameSite=Lax, 15 мин
 *   refresh_token → httpOnly, Secure (само в production), SameSite=Lax, 7 дни
 *   XSRF-TOKEN    → readable от JS (без httpOnly), SameSite=Strict, 15 мин
 *                   При cookie authentication клиентът го изпраща в
 *                   X-CSRF-Token header за state-changing заявки.
 *
 * Защо SameSite=Lax вместо Strict?
 *   fireradar-bg.org и admin.fireradar-bg.org са различни origin-и.
 *   SameSite=Strict блокира бисквитките при навигация между тях.
 *   Lax ги разрешава при top-level GET навигации, но ги блокира при
 *   cross-site POST — достатъчна защита срещу CSRF + двойно-изпращане.
 *
 * Защо двойно-изпращане (double-submit) вместо @fastify/csrf-protection?
 *   @fastify/csrf-protection изисква синхронен HMAC или сесия.
 *   При stateless JWT архитектура двойното изпращане е по-просто:
 *   XSRF-TOKEN бисквитката = непредсказуема стойност; клиентът я чете
 *   и я изпраща в header; сървърът проверява дали cookie == header.
 *   Атакуващ от различен origin не може да прочете бисквитката (SameSite).
 */
import type { FastifyInstance, FastifyReply } from 'fastify'
import { z } from 'zod'
import bcrypt from 'bcrypt'
import { randomBytes } from 'node:crypto'
import sql from '../db/client.js'
import { findActiveUser } from '../services/authorization.js'

const LoginSchema = z.object({
  email:    z.string().email(),
  password: z.string().min(6),
})

const isProduction = process.env.NODE_ENV === 'production'

/** Общи флагове за httpOnly auth бисквитки. */
function authCookieOptions(maxAge: number) {
  return {
    httpOnly:  true,
    secure:    isProduction,
    sameSite:  'lax' as const,
    path:      '/',
    maxAge,    // секунди
  }
}

/** XSRF бисквитка — читаема от JS, само Strict cross-site. */
function csrfCookieOptions(maxAge: number) {
  return {
    httpOnly:  false,       // умишлено — JS трябва да я прочете
    secure:    isProduction,
    sameSite:  'strict' as const,
    path:      '/',
    maxAge,
  }
}

/** Издава access + refresh токени; за web задава и трите бисквитки. */
async function issueTokens(
  app: FastifyInstance,
  reply: FastifyReply,
  user: { id: number; role: string; email: string },
  mobile: boolean,
) {
  const accessToken  = app.jwt.sign({ id: user.id, role: user.role, email: user.email })
  // Refresh токенът носи само id — ролята и email-ът се вземат наново от DB при refresh
  const refreshToken = app.jwt.sign({ id: user.id, type: 'refresh' }, { expiresIn: '7d' })
  if (mobile) return { accessToken, refreshToken }

  const csrfToken    = randomBytes(32).toString('hex')

  reply.setCookie('access_token',  accessToken,  authCookieOptions(15 * 60))
  reply.setCookie('refresh_token', refreshToken, authCookieOptions(7 * 24 * 60 * 60))
  reply.setCookie('XSRF-TOKEN',    csrfToken,    csrfCookieOptions(15 * 60))
  return { accessToken, refreshToken }
}

function isMobileClient(req: { headers: Record<string, string | string[] | undefined> }): boolean {
  const clientType = req.headers['x-client-type']
  return typeof clientType === 'string' && clientType.trim().toLowerCase() === 'mobile'
}

export default async function authRoutes(app: FastifyInstance) {
  // Login — строг rate limit срещу brute force: 10 опита на 15 минути
  app.post('/login', {
    config: { rateLimit: { max: 10, timeWindow: '15 minutes' } },
  }, async (req, reply) => {
    const body = LoginSchema.safeParse(req.body)
    if (!body.success)
      return reply.status(400).send({ error: 'Невалидни данни' })

    const [user] = await sql<{ id: number; email: string; password: string; role: string; active: boolean }[]>`
      SELECT id, email, password, role, active FROM users WHERE email = ${body.data.email}
    `
    // Умишлено еднакво съобщение — no user enumeration
    if (!user) {
      await bcrypt.hash('dummy', 10)  // timing attack mitigation
      return reply.status(401).send({ error: 'Грешен имейл или парола' })
    }

    const ok = await bcrypt.compare(body.data.password, user.password)
    if (!ok || !user.active || user.role === 'citizen')
      return reply.status(401).send({ error: 'Грешен имейл или парола' })

    const mobile = isMobileClient(req)
    const tokens = await issueTokens(app, reply, user, mobile)
    if (mobile) return { role: user.role, email: user.email, access: tokens.accessToken, refresh: tokens.refreshToken }
    return { role: user.role, email: user.email }
  })

  // Web refresh uses the cookie; mobile refresh supplies its token in JSON.
  app.post('/refresh', async (req, reply) => {
    const mobile = isMobileClient(req)
    const mobileBody = z.object({ refresh: z.string().min(1) }).safeParse(req.body)
    const refreshToken = mobile
      ? (mobileBody.success ? mobileBody.data.refresh : undefined)
      : req.cookies?.refresh_token
    if (!refreshToken)
      return reply.status(401).send({ error: 'Няма refresh токен' })

    let claims: { id: number; type?: string }
    try {
      claims = app.jwt.verify<{ id: number; type?: string }>(refreshToken)
    } catch {
      return reply.status(401).send({ error: 'Невалиден или изтекъл токен' })
    }

    if (claims.type !== 'refresh')
      return reply.status(401).send({ error: 'Невалиден тип токен' })

    const user = await findActiveUser(claims.id)
    if (!user) return reply.status(401).send({ error: 'Потребителят е неактивен или не съществува' })

    const tokens = await issueTokens(app, reply, user, mobile)
    if (mobile) return { role: user.role, email: user.email, access: tokens.accessToken, refresh: tokens.refreshToken }
    return { role: user.role, email: user.email }
  })

  // Logout — изтрива и трите бисквитки
  app.post('/logout', async (_req, reply) => {
    reply.clearCookie('access_token',  { path: '/' })
    reply.clearCookie('refresh_token', { path: '/' })
    reply.clearCookie('XSRF-TOKEN',    { path: '/' })
    return { ok: true }
  })

  // Текущ потребител — валидира access_token бисквитката
  app.get('/me', async (req, reply) => {
    const token = req.cookies?.access_token
    if (!token) return reply.status(401).send({ error: 'Не сте влезли в системата' })

    let claims: { id: number }
    try {
      claims = app.jwt.verify<{ id: number }>(token)
    } catch {
      return reply.status(401).send({ error: 'Невалиден токен' })
    }

    const user = await findActiveUser(claims.id)
    if (!user) return reply.status(401).send({ error: 'Потребителят е неактивен или не съществува' })
    return { id: user.id, role: user.role, email: user.email }
  })
}

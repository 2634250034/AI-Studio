import { randomBytes, randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { RuntimeConfig } from '@studio/config'
import type { AuthSessionRepository, User } from '@studio/shared'
import { z } from 'zod'
import { authorization, exchange, providers, type Provider } from './oauth'
import { verifyPassword } from './password'

declare module 'fastify' {
  interface FastifyRequest { user: User; sessionRevision?: string }
}

const sessionTTL = 30 * 24 * 3600
const stateTTL = 300
const token = () => randomBytes(32).toString('base64url')
const adminInput = z.strictObject({ username: z.string().min(1).max(128), password: z.string().min(1).max(256) })
const previewInput = z.strictObject({ as: z.enum(['admin', 'member']) })
const providerParam = z.object({ provider: z.enum(providers) })
const callbackInput = z.object({
  state: z.string().length(43), code: z.string().min(1).max(2048).optional(),
  authCode: z.string().min(1).max(2048).optional()
})

function cookie(req: FastifyRequest, name: string) {
  const entry = req.headers.cookie?.split(';').find(part => part.trim().startsWith(name + '='))
  return entry?.trim().slice(name.length + 1) ?? ''
}

interface Attempt {
  expires: number
  provider: Provider
  state: string
  verifier: string
}

export function registerAuth(
  app: FastifyInstance, config: RuntimeConfig['auth'], preview: boolean, upsert: (user: User) => User,
  persistent?: AuthSessionRepository
) {
  if (!config && !preview) throw new Error('AUTH_NOT_CONFIGURED')
  const secure = config?.publicOrigin.startsWith('https:') ?? false
  const prefix = (secure ? '__Host-' : '') + (preview ? 'studio_preview' : 'studio')
  const pendingCookie = prefix + '_oauth'
  const sessions = new Map<string, { user: User; revision: string; expires: number }>()
  const attempts = new Map<string, Attempt>()
  const limits = new Map<string, { count: number; expires: number }>()

  const sweep = setInterval(() => {
    for (const cache of [sessions, attempts, limits]) {
      for (const [key, value] of cache) if (value.expires <= Date.now()) cache.delete(key)
    }
    persistent?.sweep(Date.now())
  }, 60_000)
  sweep.unref()
  app.addHook('onClose', async () => {
    clearInterval(sweep)
    sessions.clear()
    attempts.clear()
    limits.clear()
  })

  function limited(key: string, max: number, seconds: number) {
    const current = limits.get(key)
    if (!current || current.expires <= Date.now()) {
      limits.set(key, { count: 1, expires: Date.now() + seconds * 1000 })
      return false
    }
    return ++current.count > max
  }

  function setCookie(reply: FastifyReply, name: string, value: string, seconds: number) {
    const attrs = '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + seconds + (secure ? '; Secure' : '')
    reply.header('Set-Cookie', name + '=' + value + attrs)
  }

  function current(req: FastifyRequest) {
    const key = cookie(req, prefix)
    const session = sessions.get(key)
    if (session && session.expires > Date.now()) return session
    const saved = persistent?.get(key)
    if (saved) {
      const restored = { user: saved.user, revision: saved.revision, expires: saved.expiresAt }
      sessions.set(key, restored)
      return restored
    }
    sessions.delete(key)
    return null
  }

  function isCurrentSession(req: FastifyRequest) {
    return current(req)?.user.id === req.user?.id && !!req.user
  }

  function invalidate(req: FastifyRequest) {
    const key = cookie(req, prefix)
    sessions.delete(key)
    if (key) persistent?.delete(key)
    attempts.delete(cookie(req, pendingCookie))
  }

  function signIn(req: FastifyRequest, reply: FastifyReply, identity: User) {
    const user = upsert(identity)
    invalidate(req)
    const key = token()
    const revision = randomUUID()
    const expires = Date.now() + sessionTTL * 1000
    sessions.set(key, { user, revision, expires })
    persistent?.save(key, user, revision, expires)
    setCookie(reply, prefix, key, sessionTTL)
    return user
  }

  app.decorateRequest('user')
  app.addHook('onRequest', async (req, reply) => {
    const route = req.routeOptions.url
    if (!route?.startsWith('/api/') || route === '/api/health') return
    if (route.startsWith('/api/auth/')) {
      reply.header('Cache-Control', 'no-store').header('Referrer-Policy', 'no-referrer')
      if (req.method === 'POST') {
        const origin = config?.publicOrigin ? new URL(config.publicOrigin).origin : 'http://' + req.headers.host
        if (req.headers.origin !== origin || req.headers['sec-fetch-site'] === 'cross-site') {
          return reply.code(403).send({ code: 'INVALID_ORIGIN' })
        }
      }
      return
    }
    const session = current(req)
    if (!session) return reply.code(401).send({ code: 'AUTH_REQUIRED' })
    req.user = session.user
    req.sessionRevision = session.revision
  })

  app.get('/api/auth/session', async req => {
    const session = current(req)
    return {
      user: session?.user ?? null, revision: session?.revision,
      preview, providers: preview ? [] : providers.filter(name => config?.[name])
    }
  })

  app.post('/api/auth/logout', async (req, reply) => {
    invalidate(req)
    setCookie(reply, prefix, '', 0)
    setCookie(reply, pendingCookie, '', 0)
    return { ok: true }
  })

  if (preview) {
    app.post('/api/auth/preview', async (req, reply) => {
      const input = previewInput.safeParse(req.body)
      if (!input.success) return reply.code(400).send({ code: 'INVALID_INPUT' })
      const user = signIn(req, reply, input.data.as === 'admin'
        ? { id: 'admin', name: '演示管理员', provider: 'admin', admin: true }
        : { id: 'demo-member', name: '演示成员', provider: 'feishu', admin: false })
      return { user }
    })
    return isCurrentSession
  }
  if (!config) throw new Error('AUTH_NOT_CONFIGURED')

  app.post('/api/auth/admin', { bodyLimit: 4096 }, async (req, reply) => {
    const key = 'admin:' + req.ip
    if (limited(key, 5, 300)) return reply.code(429).send({ code: 'LOGIN_RATE_LIMIT' })
    const input = adminInput.safeParse(req.body)
    if (!input.success) return reply.code(400).send({ code: 'INVALID_INPUT' })
    const matches = await verifyPassword(input.data.password, config.admin.passwordHash)
    if (!matches || input.data.username !== config.admin.username) {
      return reply.code(401).send({ code: 'INVALID_CREDENTIALS' })
    }
    limits.delete(key)
    const user = signIn(req, reply, { id: 'admin', name: config.admin.username, provider: 'admin', admin: true })
    return { user }
  })

  app.get('/api/auth/:provider/start', async (req, reply) => {
    const parsed = providerParam.safeParse(req.params)
    if (!parsed.success || !config[parsed.data.provider]) return reply.code(404).send({ code: 'PROVIDER_DISABLED' })
    if (limited('oauth:' + req.ip, 30, 60)) return reply.code(429).send({ code: 'LOGIN_RATE_LIMIT' })
    const key = token()
    const provider = parsed.data.provider
    const state = token()
    const verifier = token()
    attempts.delete(cookie(req, pendingCookie))
    attempts.set(key, { provider, state, verifier, expires: Date.now() + stateTTL * 1000 })
    setCookie(reply, pendingCookie, key, stateTTL)
    return reply.redirect(authorization(config, provider, state, verifier))
  })

  app.get('/api/auth/:provider/callback', async (req, reply) => {
    const key = cookie(req, pendingCookie)
    const attempt = attempts.get(key)
    attempts.delete(key)
    setCookie(reply, pendingCookie, '', 0)
    const params = providerParam.safeParse(req.params)
    const query = callbackInput.safeParse(req.query)
    if (!params.success || !query.success || !attempt || attempt.provider !== params.data.provider
      || attempt.expires <= Date.now() || attempt.state !== query.data.state) {
      return reply.redirect('/login?error=invalid_state')
    }
    const code = attempt.provider === 'dingtalk' ? query.data.authCode ?? query.data.code : query.data.code
    if (!code) return reply.redirect('/login?error=cancelled')
    try {
      const user = await exchange(config, attempt.provider, code, attempt.verifier)
      signIn(req, reply, user)
      return reply.redirect('/')
    } catch {
      return reply.redirect('/login?error=authorization_failed')
    }
  })
  return isCurrentSession
}

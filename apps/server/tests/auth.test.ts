import Fastify from 'fastify'
import { afterEach, beforeAll, expect, it, vi } from 'vitest'
import { registerAuth } from '../src/auth'
import { hashPassword } from '../src/auth/password'
import type { AuthConfig } from '../src/auth/oauth'

const publicOrigin = 'https://studio.invalid'
const headers = { origin: publicOrigin, host: 'studio.invalid' }
const password = 'test-only-passphrase'
const client = { clientId: 'client-test', clientSecret: 'private-test-value' }
let config: AuthConfig
beforeAll(async () => {
  config = {
    publicOrigin,
    admin: { username: 'operator', passwordHash: await hashPassword(password) },
    wecom: { corpId: 'test-only-corp', agentId: '1000', secret: client.clientSecret },
    dingtalk: client, feishu: client
  }
})

function create(settings: AuthConfig | undefined = config, preview = false) {
  const app = Fastify()
  registerAuth(app, preview ? undefined : settings, preview, user => user)
  app.get('/api/test', async req => req.user)
  app.get('/api/health', async () => ({ ok: true }))
  const get = (url: string, cookie = '') => app.inject({ url, headers: { ...headers, cookie } })
  const post = (url: string, payload: object, cookie = '') =>
    app.inject({ method: 'POST', url, payload, headers: { ...headers, cookie } })
  return { app, get, post }
}

it('restores a persistent administrator session after the in-memory cache is recreated', async () => {
  const saved = new Map<string, { user: any; revision: string; expiresAt: number }>()
  const persistent = {
    save: (token: string, user: any, revision: string, expiresAt: number) => saved.set(token, { user, revision, expiresAt }),
    get: (token: string) => saved.get(token) ?? null,
    delete: (token: string) => saved.delete(token), sweep: () => {}
  }
  const first = Fastify()
  registerAuth(first, config, false, user => user, persistent)
  first.get('/api/test', async req => req.user)
  try {
    const response = await first.inject({ method: 'POST', url: '/api/auth/admin', headers, payload: { username: 'operator', password } })
    const cookie = String(response.headers['set-cookie']).split(';')[0]
    expect(saved.size).toBe(1)
    await first.close()
    const second = Fastify()
    registerAuth(second, config, false, user => user, persistent)
    second.get('/api/test', async req => req.user)
    expect((await second.inject({ url: '/api/test', headers: { ...headers, cookie } })).statusCode).toBe(200)
    await second.close()
  } finally { await first.close().catch(() => {}) }
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it('gates protected API routes, verifies the administrator, rotates cookies and invalidates on logout', async () => {
  const { app, get, post } = create()
  try {
    expect((await get('/api/test')).statusCode).toBe(401)
    expect((await get('/api/health')).statusCode).toBe(200)
    const auth = await get('/api/auth/session')
    expect(auth.json()).toEqual({ user: null, providers: ['wecom', 'dingtalk', 'feishu'], preview: false })
    expect(auth.body).not.toContain(client.clientSecret)
    expect(auth.body).not.toContain(config.admin.passwordHash)
    expect((await post('/api/auth/preview', { as: 'admin' })).statusCode).toBe(404)
    const credentials = { username: 'operator', password }
    const login = () => post('/api/auth/admin', credentials)
    expect((await post('/api/auth/admin', { ...credentials, password: 'no' })).statusCode).toBe(401)
    const response = await login()
    expect(response.statusCode).toBe(200)
    expect(response.headers['set-cookie']).toMatch(/HttpOnly; SameSite=Lax; Max-Age=2592000; Secure/)
    const first = String(response.headers['set-cookie']).split(';')[0]
    expect((await get('/api/test', first)).json()).toMatchObject({ id: 'admin', admin: true })
    const second = String((await post('/api/auth/admin', credentials, first)).headers['set-cookie']).split(';')[0]
    expect((await get('/api/test', first)).statusCode).toBe(401)
    expect((await get('/api/test', second)).statusCode).toBe(200)
    expect((await post('/api/auth/logout', {}, second)).statusCode).toBe(200)
    expect((await get('/api/test', second)).statusCode).toBe(401)
  } finally { await app.close() }
})

it('rejects cross-origin login and limits attempts without leaking details', async () => {
  const { app, post } = create()
  try {
    const login = '/api/auth/admin'
    for (const origin of ['', 'https://other.invalid']) {
      const response = await app.inject({ method: 'POST', url: login, headers: { origin }, payload: {} })
      expect(response.statusCode).toBe(403)
    }
    for (let i = 0; i < 5; i++) expect((await post(login, {})).statusCode).toBe(400)
    const blocked = await post(login, { username: 'operator', password })
    expect(blocked.statusCode).toBe(429)
    expect(blocked.body).not.toContain(password)
  } finally { await app.close() }
})

it('exposes impersonation only on a preview instance and rejects real OAuth or password use there', async () => {
  const { app, get, post } = create(undefined, true)
  const signIn = (as: string) => app.inject({
    method: 'POST', url: '/api/auth/preview', payload: { as },
    headers: { host: '127.0.0.1:4173', origin: 'http://127.0.0.1:4173' }
  })
  try {
    expect((await signIn('other')).statusCode).toBe(400)
    expect((await signIn('member')).json().user).toMatchObject({ id: 'demo-member', admin: false })
    expect((await signIn('admin')).json().user.admin).toBe(true)
    expect((await post('/api/auth/admin', {})).statusCode).toBe(404)
    expect((await get('/api/auth/dingtalk/start')).statusCode).toBe(404)
  } finally { await app.close() }
})

it.each(['wecom', 'feishu', 'dingtalk'] as const)('binds %s authorization to one browser, app and provider', async provider => {
  const { app, get } = create()
  const exchange = vi.fn(async (input: string, init: RequestInit) => {
    const url = new URL(input)
    expect(init.redirect).toBe('error')
    expect(url.protocol).toBe('https:')
    if (url.pathname.endsWith('/gettoken')) return Response.json({ errcode: 0, access_token: 'mock' })
    if (url.pathname.endsWith('/getuserinfo')) return Response.json({ errcode: 0, userid: 'operator' })
    if (url.pathname.endsWith('/oauth/token')) return Response.json({ code: 0, access_token: 'mock' })
    if (url.pathname.endsWith('/user_info')) return Response.json({ code: 0, data: { open_id: 'operator', name: 'admin' } })
    if (url.pathname.endsWith('/userAccessToken')) return Response.json({ accessToken: 'mock' })
    if (url.pathname.endsWith('/users/me')) return Response.json({ openId: 'operator', nick: 'admin' })
    throw new Error()
  })
  vi.stubGlobal('fetch', exchange)
  try {
    const prefix = '/api/auth/' + provider
    const start = await get(prefix + '/start')
    const redirect = new URL(start.headers.location!)
    const host = { wecom: 'login.work.weixin.qq.com', feishu: 'accounts.feishu.cn', dingtalk: 'login.dingtalk.com' }
    expect(redirect.host).toBe(host[provider])
    expect(redirect.searchParams.get('redirect_uri')).toBe(publicOrigin + prefix + '/callback')
    expect(redirect.toString()).not.toContain(client.clientSecret)
    const cookie = String(start.headers['set-cookie']).split(';')[0]
    const code = provider === 'dingtalk' ? 'authCode' : 'code'
    const path = prefix + '/callback?' + code + '=opaque&state=' + redirect.searchParams.get('state')
    expect((await get(path)).headers.location).toBe('/login?error=invalid_state')
    expect(exchange).not.toHaveBeenCalled()
    const response = await get(path, cookie)
    expect(response.headers.location).toBe('/')
    expect(exchange).toHaveBeenCalledTimes(2)
    const session = response.cookies.find(c => c.name === '__Host-studio')!
    const user = (await get('/api/test', session.name + '=' + session.value)).json()
    expect(user).toMatchObject({ provider, admin: false })
    expect(user.id).toMatch(new RegExp('^' + provider + '-'))
    expect((await get(path, cookie)).headers.location).toBe('/login?error=invalid_state')
    expect(exchange).toHaveBeenCalledTimes(2)
  } finally { await app.close() }
})

it('rejects disabled apps and expired callbacks, suppressing provider errors', async () => {
  const { app, get } = create({ ...config, feishu: undefined })
  const exchange = vi.fn(async () => { throw new Error(client.clientSecret) })
  vi.stubGlobal('fetch', exchange)
  try {
    expect((await get('/api/auth/feishu/start')).statusCode).toBe(404)
    const start = await get('/api/auth/wecom/start')
    const state = new URL(start.headers.location!).searchParams.get('state')
    const cookie = String(start.headers['set-cookie']).split(';')[0]
    const path = '/api/auth/wecom/callback?code=opaque&state=' + state
    const failed = await get(path, cookie)
    expect(failed.headers.location).toBe('/login?error=authorization_failed')
    expect(JSON.stringify(failed.headers)).not.toContain(client.clientSecret)
    const again = await get('/api/auth/wecom/start')
    const later = Date.now() + 301_000
    vi.spyOn(Date, 'now').mockReturnValue(later)
    const againState = new URL(again.headers.location!).searchParams.get('state')
    const againCookie = String(again.headers['set-cookie']).split(';')[0]
    expect((await get(path.replace(String(state), String(againState)), againCookie)).headers.location)
      .toBe('/login?error=invalid_state')
    expect(exchange).toHaveBeenCalledTimes(1)
  } finally { await app.close() }
})

it('does not exchange a code across providers or accept a new state on a previous cookie', async () => {
  const { app, get } = create()
  const exchange = vi.fn()
  vi.stubGlobal('fetch', exchange)
  try {
    const start = await get('/api/auth/feishu/start')
    const state = new URL(start.headers.location!).searchParams.get('state')
    const cookie = String(start.headers['set-cookie']).split(';')[0]
    const mismatch = await get('/api/auth/dingtalk/callback?authCode=x&state=' + state, cookie)
    expect(mismatch.headers.location).toBe('/login?error=invalid_state')
    const retry = await get('/api/auth/feishu/start')
    const second = String(retry.headers['set-cookie']).split(';')[0]
    const replay = await get('/api/auth/feishu/callback?code=x&state=' + state, second)
    expect(replay.headers.location).toBe('/login?error=invalid_state')
    expect(exchange).not.toHaveBeenCalled()
  } finally { await app.close() }
})

it('expires browser sessions without returning the cookie value in JSON', async () => {
  const { app, get } = create(undefined, true)
  try {
    const login = await app.inject({ method: 'POST', url: '/api/auth/preview',
      headers: { host: '127.0.0.1:4173', origin: 'http://127.0.0.1:4173' }, payload: { as: 'member' } })
    const session = login.cookies[0]
    const cookie = session.name + '=' + session.value
    const me = await get('/api/auth/session', cookie)
    expect(me.body).not.toContain(session.value)
    expect(me.json().revision).toBeTruthy()
    const later = Date.now() + 30 * 24 * 3_600_000 + 1000
    vi.spyOn(Date, 'now').mockReturnValue(later)
    expect((await get('/api/test', cookie)).statusCode).toBe(401)
    expect((await get('/api/auth/session', cookie)).json().user).toBeNull()
  } finally { await app.close() }
})

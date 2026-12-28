import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, expect, it, vi } from 'vitest'
import { SignJWT, generateKeyPair } from 'jose'
import { parseConfig, loader } from '@studio/config'
import type { Connections, WorkspaceInfo } from '@studio/shared'
import { createServer } from '../src'
import { hashPassword } from '../src/auth/password'
import { setupStudio } from '../src/models/setup'
import { createVault } from '../src/connections/vault'
import { begin } from '../src/connections/oauth'

const keys = vi.hoisted(() => ({ publicKey: undefined as CryptoKey | undefined }))
vi.mock('jose', async load => {
  const original = await load<typeof import('jose')>()
  return { ...original, createRemoteJWKSet: () => async () => keys.publicKey }
})
const password = 'test-only-passphrase'
const origin = 'http://127.0.0.1:8787'
const headers = { host: '127.0.0.1:8787', origin }
const client = 'issued-client'
const credentials = { protocol: 'openai', API_URL: 'https://test.invalid', API_KEY: 'mock-credential', models: { main: 'base' } }
let privateKey: CryptoKey
let passwordHash: string
beforeAll(async () => {
  passwordHash = await hashPassword(password)
  const pair = await generateKeyPair('RS256')
  privateKey = pair.privateKey
  keys.publicKey = pair.publicKey
})
afterEach(() => vi.unstubAllGlobals())

async function idToken(nonce: string, google: boolean) {
  return new SignJWT({ nonce, email: 'example@example.invalid' }).setProtectedHeader({ alg: 'RS256' })
    .setIssuer(google ? 'https://accounts.google.com' : 'https://auth.openai.com').setSubject('sample')
    .setAudience(client).setIssuedAt().setExpirationTime('1h').sign(privateKey)
}

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'studio-personal-'))
  const config = parseConfig({
    trace: { enabled: true, logLevel: 'silent' }, personalOnly: true, auth: { publicOrigin: origin, admin: { username: 'test', passwordHash } },
    modelAuth: { google: { clientId: client, clientSecret: 'client-secret', projectId: 'demo-project' } }
  })
  const app = createServer({ config, database: ':memory:', configRoot: root })
  const auth = await app.inject({ method: 'POST', url: '/api/auth/admin', headers, payload: { username: 'test', password } })
  const cookie = String(auth.headers['set-cookie']).split(';')[0]
  const call = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', route: string, payload?: object) =>
    app.inject({ method, url: '/api/' + route, headers: { ...headers, cookie }, payload })
  const start = async (service = 'chatgpt', id?: string) => {
    const response = await call('POST', 'connections/start', { service, id })
    return new URL(response.json().url)
  }
  const finish = (url: URL, service = 'chatgpt', issued = client) => call('GET', 'connections/' + service +
    '/callback?code=sample&state=' + url.searchParams.get('state') + (issued ? '&client_id=' + issued : ''))
  const close = async () => { await app.close(); await rm(root, { recursive: true, force: true }) }
  return { config, root, call, start, finish, close }
}

it.each(['chatgpt', 'google'])('authorizes %s, loads models, runs a private chat, and clears tokens on disconnect', async service => {
  const { config, call, root, start, finish, close } = await setup()
  try {
    const google = service === 'google'
    const url = await start(service)
    expect(url.searchParams.get('client_id')).toBe(google ? client : 'dynamic_agent_client')
    expect(url.searchParams.get('code_challenge_method')).toBe('S256')
    expect(url.searchParams.get('redirect_uri')).toBe(origin + '/api/connections/' + service + '/callback')
    const signed = await idToken(url.searchParams.get('nonce')!, google)
    const token = 'secret-user-token'
    const calls: Request[] = []
    const scope = url.searchParams.get('scope')
    if (google) expect(scope?.split(' ')).toContain('https://www.googleapis.com/auth/generative-language.retriever')
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init)
      calls.push(req)
      if (req.url.endsWith('/revoke')) return new Response('')
      if (req.url.endsWith('/token')) return Response.json({
        token_type: 'Bearer', scope, access_token: token, refresh_token: 'mock-refresh', id_token: signed, expires_in: 3600
      })
      if (new URL(req.url).pathname.endsWith('/models')) return Response.json({ models: google ? [
        { name: 'models/gemini-4-helium', supportedGenerationMethods: ['generateContent'] }, { name: 'models/gemini-3.5-flash-lite', supportedGenerationMethods: ['generateContent'] }
      ] : [{
        visibility: 'list', slug: 'gpt-test', display_name: 'Test', context_window: 272000, max_context_window: 872000,
        supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }, { effort: 'high' }, { effort: 'unknown' }]
      }, { visibility: 'hide', slug: 'hidden' }] })
      const events = google ? [{ candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] }] : [
        { type: 'response.output_text.delta', delta: 'ok' },
        { type: 'response.completed', response: { output: [], usage: { input_tokens: 2, output_tokens: 1 } } }
      ]
      return new Response(events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join('') + (google ? '' : 'data: [DONE]\n\n'),
        { headers: { 'Content-Type': 'text/event-stream' } })
    })
    const blocked = await call('POST', 'meetings', { title: 'private', rawMinutes: 'sample' })
    expect(blocked.json().code).toBe('SYSTEM_MODEL_REQUIRED')
    expect((await call('GET', 'meetings')).json().items).toHaveLength(0)
    const redirect = await finish(url, service, google ? '' : client)
    expect(redirect.headers.location).toBe('/connections?result=' + (google ? 'connected' : 'welcome'))
    expect((await finish(url, service)).headers.location).toBe('/connections?result=invalid')
    const stored = (await call('GET', 'connections')).json<Connections>()
    const account = stored.accounts[0]
    expect(account.models).toHaveLength(1)
    const name = account.models[0].name
    expect((await call('PUT', 'connections/selection', { name })).statusCode).toBe(200)
    const workspace = await call('GET', 'workspace')
    expect(workspace.json<WorkspaceInfo>().main).toBe(name)
    expect(workspace.json<WorkspaceInfo>().modelOptions[0].brand).toBe(google ? 'gemini' : 'openai')
    expect(workspace.json<WorkspaceInfo>().modelOptions[0].efforts).toEqual(google ? ['default'] : ['default', 'low', 'high'])
    const windowTokens = google ? 16384 : 272000
    const inputBudget = windowTokens - config.context.outputReserveTokens
    expect(workspace.json<WorkspaceInfo>().modelOptions[0]).toMatchObject({
      windowTokens, inputBudget, compressionAt: Math.floor(inputBudget * config.context.compressionThresholdRatio)
    })
    const { conversationId } = (await call('POST', 'conversations', { mode: 'workflow', role: 'ui' })).json()
    const reply = await call('POST', 'chat', { conversationId, text: 'sample', effort: google ? 'default' : 'high' })
    expect(reply.body).toContain('trace.end')
    expect(reply.body).toContain('"limit":' + windowTokens)
    const traceId = JSON.parse(reply.body.split('data: ')[1].split('\n')[0]).traceId
    const trace = await call('GET', 'traces/' + traceId)
    expect(calls).toHaveLength(3)
    expect(calls[2].headers.get('authorization')).toBe('Bearer ' + token)
    if (google) {
      expect(calls[2].headers.get('x-goog-user-project')).toBe('demo-project')
      expect(calls[2].headers.has('x-goog-api-key')).toBe(false)
      expect(calls[2].url).toContain('/v1beta/models/gemini-4-helium:streamGenerateContent')
      expect(trace.body).toContain('systemInstruction')
    } else {
      expect(calls[2].url).toBe('https://api.openai.com/v1/responses')
      const body = await calls[2].json()
      expect(body).toMatchObject({ store: false, stream: true, model: 'gpt-test', instructions: expect.any(String) })
      expect(body.reasoning).toEqual({ effort: 'high' })
      expect(body).not.toHaveProperty('max_output_tokens')
    }
    for (const secret of [signed, token, 'client-secret', 'mock-refresh']) {
      expect(JSON.stringify(stored) + workspace.body + reply.body + trace.body).not.toContain(secret)
    }
    const file = join(root, 'data', '.model-accounts.json')
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    expect(createVault(root).find('admin', account.id).grant?.access).toBe(token)
    expect((await call('DELETE', 'connections/' + account.id)).json()).toEqual({ revoked: true })
    expect(await readFile(file, 'utf8')).not.toContain(token)
    expect((await call('POST', 'chat', { conversationId, text: 'test', model: name })).statusCode).toBe(400)
    expect((await start(service, account.id)).searchParams.get('client_id')).toBe(client)
  } finally { await close() }
})

it('rejects invalid state, cancelled consent, missing plan scope, and a token with a different nonce', async () => {
  const { call, start, finish, close } = await setup()
  try {
    const signed = await idToken('different', false)
    const exchange = vi.fn(async () => Response.json({
      token_type: 'Bearer', scope: 'openid profile email', access_token: 'secret', id_token: signed,
      refresh_token: 'renewable', expires_in: 3600
    }))
    vi.stubGlobal('fetch', exchange)
    const first = await start()
    const cancel = await call('GET', 'connections/chatgpt/callback?error=access_denied&state=' + first.searchParams.get('state'))
    expect(cancel.headers.location).toBe('/connections?result=cancelled')
    expect((await finish(first)).headers.location).toBe('/connections?result=invalid')
    expect(exchange).not.toHaveBeenCalled()
    expect((await finish(await start())).headers.location).toBe('/connections?result=scope')
    const next = await start()
    exchange.mockResolvedValueOnce(Response.json({
      token_type: 'Bearer', scope: next.searchParams.get('scope'), access_token: 'secret', id_token: signed,
      refresh_token: 'renewable', expires_in: 3600
    }))
    expect((await finish(next)).headers.location).toBe('/connections?result=failed')
    expect((await call('GET', 'connections')).json().accounts).toEqual([])
  } finally { await close() }
})

it('separates simulated accounts by signed-in user and never opens a live login from the demo', async () => {
  const app = createServer({ config: parseConfig(credentials), database: ':memory:', preview: true })
  try {
    async function session(as: string) {
      const login = await app.inject({ method: 'POST', url: '/api/auth/preview', headers, payload: { as } })
      const cookie = String(login.headers['set-cookie']).split(';')[0]
      return (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object) =>
        app.inject({ method, url: '/api/' + url, payload, headers: { ...headers, cookie } })
    }
    const alice = await session('admin')
    const bob = await session('member')
    expect((await alice('POST', 'connections/start', { service: 'chatgpt' })).statusCode).toBe(400)
    await alice('POST', 'connections/simulate', { service: 'chatgpt' })
    const account = (await alice('GET', 'connections')).json<Connections>().accounts[0]
    const name = account.models[0].name
    expect((await bob('GET', 'connections')).json().accounts).toEqual([])
    expect((await bob('GET', 'workspace')).body).not.toContain(name)
    expect((await bob('PUT', 'connections/selection', { name })).statusCode).toBe(400)
    expect((await bob('DELETE', 'connections/' + account.id)).statusCode).toBe(404)
  } finally { await app.close() }
})

it('supports local onboarding without any system API key and refuses remote ChatGPT registration', async () => {
  const root = await mkdtemp(join(tmpdir(), 'personal-onboarding-'))
  try {
    const answers = ['', 'operator', password, password]
    expect(await setupStudio(root, async () => answers.shift()!, true)).toBe(true)
    const cfg = await loader.load(root)
    expect(cfg.personalOnly).toBe(true)
    expect(cfg.API_KEY).toBe('')
    expect(() => begin({ ...cfg, auth: { ...cfg.auth!, publicOrigin: 'https://example.invalid' } },
      'chatgpt', 'urn:uuid:example')).toThrow('LOGIN_NOT_CONFIGURED')
  } finally { await rm(root, { recursive: true, force: true }) }
})

it('rotates a private refresh token once for concurrent requests, never on the shared transport', async () => {
  const root = await mkdtemp(join(tmpdir(), 'model-renew-'))
  const vault = createVault(root)
  const id = crypto.randomUUID()
  const config = parseConfig({ ...credentials, auth: { publicOrigin: origin, admin: { username: 'test', passwordHash } } })
  vault.replace({
    id, owner: 'admin', service: 'chatgpt', client, subject: 'same-user', email: '', expired: false,
    models: [{ slug: 'my-model', label: 'Sample' }], grant: {
      access: 'expired-access', refresh: 'old-session', expires: 1, scopes: ['chatgpt.tokens.use.direct', 'resource.invoke'], idToken: 'mock-id'
    }
  })
  const { createConnections } = await import('../src/connections')
  const publicConfig = { ...config, auth: { ...config.auth!, publicOrigin: 'https://studio.example.invalid' } }
  expect(() => begin(publicConfig, 'chatgpt', 'host')).toThrow('LOGIN_NOT_CONFIGURED')
  const personal = createConnections(publicConfig, false, root)
  const dispatch = personal.provider('admin', personal.models('admin')[0])
  const sent: Request[] = []
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, options: RequestInit) => {
    const req = new Request(input, options)
    sent.push(req)
    if (req.url.endsWith('/token')) return Response.json({
      access_token: 'renewed-access', refresh_token: 'rotated-session', expires_in: 3600, token_type: 'Bearer'
    })
    return new Response('data: {"type":"response.completed","response":{"output":[{"type":"message","content":[{"type":"output_text","text":"OK"}]}]}}\n\n',
      { headers: { 'Content-Type': 'text/event-stream' } })
  })
  const run = () => dispatch({
    model: 'my-model', signal: AbortSignal.timeout(4000), onDelta: () => {}, onRequest: async () => {},
    layers: ['role', { skills: [], tools: [] }, { profile: null, skills: [] }, {
      snapshot: null, roleAnchor: null, messages: [{ role: 'user', id: 'u', text: 'hello' }]
    }]
  })
  try {
    await Promise.all([run(), run()])
    expect(sent.filter(r => r.url.endsWith('/token'))).toHaveLength(1)
    expect(sent.filter(r => r.headers.get('authorization') === 'Bearer renewed-access')).toHaveLength(2)
    expect(createVault(root).find('admin', id).grant?.refresh).toBe('rotated-session')
    expect(personal.models('other')).toEqual([])
  } finally { await rm(root, { recursive: true, force: true }) }
})

it('uses pinned vendor origins for preset discovery, keeps key-only configuration, and prevents endpoint substitution', async () => {
  const root = await mkdtemp(join(tmpdir(), 'studio-vendor-'))
  await setupStudio(root, (() => {
    const answers = ['', 'test', password, password]
    return async () => answers.shift()!
  })(), true)
  const app = createServer({ config: await loader.load(root), database: ':memory:', configRoot: root })
  const auth = await app.inject({ method: 'POST', url: '/api/auth/admin', headers, payload: { username: 'test', password } })
  const cookie = String(auth.headers['set-cookie']).split(';')[0]
  const send = (url: string, method: 'GET' | 'POST' | 'PUT', payload?: object) =>
    app.inject({ url: '/api/admin/models' + url, method, payload, headers: { ...headers, cookie } })
  const calls: Request[] = []
  const key = 'secret-only-for-preset'
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
    calls.push(new Request(input, init))
    return Response.json({ data: [{ id: 'gemini-model' }] })
  })
  try {
    for (const preset of ['claude', 'gemini', 'deepseek', 'openai']) {
      const res = await send('/discover', 'POST', { preset, key })
      expect(res.json().models).toEqual(['gemini-model'])
      expect(res.body).not.toContain(key)
    }
    expect(calls.map(r => new URL(r.url).hostname)).toEqual([
      'api.anthropic.com', 'generativelanguage.googleapis.com', 'api.deepseek.com', 'api.openai.com'
    ])
    expect(calls[0].headers.get('x-api-key')).toBe(key)
    const center = (await send('', 'GET')).json()
    const account = { id: crypto.randomUUID(), name: 'Demo', protocol: 'openai', preset: 'deepseek', enabled: true, API_KEY: key }
    const payload = { revision: center.revision, defaultModel: null, models: [], providers: [account] }
    const bad = await send('', 'PUT', { ...payload, providers: [{ ...account, API_URL: 'https://wrong.invalid' }] })
    expect(bad.statusCode).toBe(400)
    const ok = await send('', 'PUT', payload)
    expect(ok.statusCode).toBe(200)
    expect(ok.body).not.toContain(key)
    expect((await loader.load(root)).modelCenter?.providers[0].API_URL).toBe('https://api.deepseek.com')
  } finally { await app.close(); await rm(root, { recursive: true, force: true }) }
})

it.each(['google', 'chatgpt'] as const)('recovers %s legacy flags and retries only unauthorized requests once', async service => {
  const root = await mkdtemp(join(tmpdir(), 'studio-reauth-'))
  const id = crypto.randomUUID()
  const config = parseConfig({ ...credentials, auth: { publicOrigin: origin, admin: { username: 'test', passwordHash } },
    modelAuth: { google: { clientId: client, clientSecret: 'client-secret', projectId: 'demo-project' } } })
  const scopes = new URL(begin(config, service, 'host').url).searchParams.get('scope')!.split(' ')
  createVault(root).replace({
    id, owner: 'admin', service, client, subject: 'subject', email: '', expired: true,
    models: [{ slug: service === 'google' ? 'gemini-4-helium' : 'my-model', label: 'Sample' }], grant: {
      access: 'old', refresh: 'keep-me', idToken: 'mock-id', scopes, expires: Date.now() + 3600000
    }
  })
  const { createConnections } = await import('../src/connections')
  const dispatch = () => {
    const personal = createConnections(config, false, root)
    const run = personal.provider('admin', personal.models('admin')[0])
    return () => run({
      model: 'my-model', signal: AbortSignal.timeout(4000), onDelta: () => {}, onRequest: async () => {},
      layers: ['role', { skills: [], tools: [] }, { profile: null, skills: [] }, {
        snapshot: null, roleAnchor: null, messages: [{ role: 'user', id: 'u', text: 'hello' }]
      }]
    })
  }
  let renewals = 0
  let reject = ''
  const attempts: (string | null)[] = []
  const statuses = [403, 429, 401, 401, 401, 401]
  vi.stubGlobal('fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(url, init)
    if (new URL(req.url).pathname.endsWith('/models')) return Response.json({ models: [] })
    if (req.url.endsWith('/token')) {
      renewals++
      if (reject) return Response.json({ error: reject }, { status: 400 })
      return Response.json({ access_token: 'new', expires_in: 3600, token_type: 'Bearer' })
    }
    attempts.push(req.headers.get('authorization'))
    return Response.json({}, { status: statuses.shift() ?? 500 })
  })
  try {
    const run = dispatch()
    const saved = () => createVault(root).find('admin', id)
    await expect(run()).rejects.toMatchObject({ code: 'ACCOUNT_FORBIDDEN' })
    expect(saved().expired).toBe(false)
    await expect(run()).rejects.toMatchObject({ code: 'ACCOUNT_LIMIT' })
    expect(renewals).toBe(0)
    await expect(run()).rejects.toMatchObject({ code: 'ACCOUNT_UNAUTHORIZED' })
    expect(renewals).toBe(1)
    expect(attempts).toEqual(['Bearer old', 'Bearer old', 'Bearer old', 'Bearer new'])
    expect(saved()).toMatchObject({ expired: false, grant: { refresh: 'keep-me' } })
    reject = 'invalid_client'
    await expect(run()).rejects.toMatchObject({ code: 'LOGIN_NOT_CONFIGURED' })
    expect(saved().expired).toBe(false)
    reject = 'invalid_grant'
    await expect(run()).rejects.toMatchObject({ code: 'ACCOUNT_EXPIRED' })
    expect(saved().invalidGrant).toBe(true)
    await expect(dispatch()()).rejects.toMatchObject({ code: 'ACCOUNT_EXPIRED' })
    expect(renewals).toBe(3)
  } finally { await rm(root, { recursive: true, force: true }) }
})

it('retries catalog failures without discarding a working Google login or a cached model list', async () => {
  const { call, start, finish, close, root } = await setup()
  try {
    const url = await start('google')
    const scope = url.searchParams.get('scope')
    const signed = await idToken(url.searchParams.get('nonce')!, true)
    const statuses = [200, 403, 429, 401, 200]
    let renewals = 0
    vi.stubGlobal('fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(url, init)
      if (req.url.endsWith('/token')) {
        if ((await req.text()).includes('grant_type=refresh_token')) {
          renewals++
          return Response.json({ token_type: 'Bearer', access_token: 'fresh', expires_in: 3600 })
        }
        return Response.json({ token_type: 'Bearer', access_token: 'first', expires_in: 3600, refresh_token: 'keep',
          id_token: signed, scope })
      }
      const status = statuses.shift()
      if (status !== 200) return Response.json({}, { status })
      return Response.json({ models: [{ name: 'models/gemini-4-helium', supportedGenerationMethods: ['generateContent'] }] })
    })
    await finish(url, 'google', '')
    const account = async () => (await call('GET', 'connections')).json<Connections>().accounts[0]
    const id = (await account()).id
    const refresh = () => call('POST', 'connections/' + id + '/refresh')
    expect((await refresh()).json().code).toBe('ACCOUNT_FORBIDDEN')
    expect((await refresh()).json().code).toBe('ACCOUNT_LIMIT')
    expect((await account()).status).toBe('connected')
    expect((await account()).models).toHaveLength(1)
    expect((await refresh()).statusCode).toBe(200)
    expect(renewals).toBe(1)
    expect(createVault(root).find('admin', id).grant?.access).toBe('fresh')
  } finally { await close() }
})

it('renews an idle account inside the five-minute window and recovers after an offline tick', async () => {
  const root = await mkdtemp(join(tmpdir(), 'studio-idle-'))
  const id = crypto.randomUUID()
  const config = parseConfig({ ...credentials, auth: { publicOrigin: origin, admin: { username: 'test', passwordHash } } })
  createVault(root).replace({
    id, owner: 'admin', service: 'chatgpt', client, subject: 'subject', email: '', expired: false, models: [],
    grant: { access: 'original', refresh: 'keep', idToken: 'mock-id', expires: Date.now() + 7 * 60000,
      scopes: ['chatgpt.tokens.use.direct', 'resource.invoke'] }
  })
  const fetchToken = vi.fn().mockRejectedValueOnce(new TypeError('offline')).mockResolvedValueOnce(
    Response.json({ access_token: 'renewed', expires_in: 3600, token_type: 'Bearer' }))
  vi.stubGlobal('fetch', fetchToken)
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
  const app = createServer({ config, database: ':memory:', configRoot: root })
  try {
    await app.ready()
    await vi.advanceTimersByTimeAsync(60000)
    expect(fetchToken).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(60000)
    expect(fetchToken).toHaveBeenCalledTimes(1)
    expect(createVault(root).find('admin', id).expired).toBe(false)
    await vi.advanceTimersByTimeAsync(60000)
    expect(createVault(root).find('admin', id).grant?.access).toBe('renewed')
    await vi.advanceTimersByTimeAsync(60000)
    expect(fetchToken).toHaveBeenCalledTimes(2)
  } finally {
    await app.close()
    vi.useRealTimers()
    await rm(root, { recursive: true, force: true })
  }
})

import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, writeFile, stat, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { loader, parseConfig } from '@studio/config'
import type { ModelCenter, Provider } from '@studio/shared'
import { createServer } from '../src'
import { publicAddress } from '../src/models/network'

const input = {
  protocol: 'openai', models: { main: 'test' }, API_KEY: 'test-credential', API_URL: 'https://mock.invalid',
  trace: { enabled: true, logLevel: 'silent' }
}
const account = { id: randomUUID(), name: 'Team', protocol: 'openai', enabled: true }
const secrets = { API_KEY: 'secondary-secret', API_URL: 'https://secondary.invalid/v1' }
const entry = {
  providerId: account.id, modelId: 'real-id', name: 'Assistant', windowTokens: 48000,
  enabled: true, members: [], efforts: ['high']
}
const path = '/api/admin/models'
const headers = { host: '127.0.0.1:4173', origin: 'http://127.0.0.1:4173' }
const initial = (revision: string) => ({ revision, defaultModel: entry.name, providers: [account], models: [entry] })

afterEach(() => vi.unstubAllGlobals())

it('requires admin for model management and enforces the live catalog on cached member runtimes', async () => {
  const calls: string[] = []
  const provider: Provider = async ({ model, onRequest, onDelta }) => {
    calls.push(model)
    await onRequest(JSON.stringify({ model }))
    onDelta('mock')
    return { text: 'mock', calls: [], generation: {
      rawOutput: 'mock', ttftMs: 1, reasoningSummary: null,
      usage: { inputTokens: 1, outputTokens: 1, cacheHit: null, cachedInputTokens: null, estimatedCostUsd: null }
    } }
  }
  const app = createServer({ config: parseConfig(input), database: ':memory:', preview: true, provider })
  async function session(as: 'admin' | 'member') {
    const login = await app.inject({ method: 'POST', url: '/api/auth/preview', headers, payload: { as } })
    const cookie = String(login.headers['set-cookie']).split(';')[0]
    return (method: 'GET' | 'POST' | 'PUT', url: string, payload?: object) =>
      app.inject({ method, url, headers: { ...headers, cookie }, payload })
  }
  try {
    expect((await app.inject({ url: path, headers })).statusCode).toBe(401)
    const admin = await session('admin')
    const member = await session('member')
    const info = (await admin('GET', path)).json<ModelCenter>()
    expect(info.members[0].id).toBe('demo-member')
    expect((await member('GET', path)).statusCode).toBe(403)
    expect((await member('POST', path + '/test', {})).statusCode).toBe(403)
    expect((await member('PUT', path, {})).statusCode).toBe(403)
    const { conversationId } = (await member('POST', '/api/conversations', { role: 'ui', mode: 'workflow' })).json()
    const chat = () => member('POST', '/api/chat', { conversationId, text: 'hello', model: entry.name, effort: 'high' })
    const update = initial(info.revision)
    expect((await admin('PUT', path, { ...update, providers: [{ ...account, ...secrets }] })).statusCode).toBe(400)
    const saved = (await admin('PUT', path, update)).json<ModelCenter>()
    expect(saved.models[0].members).toEqual([])
    expect((await member('GET', '/api/workspace')).json().modelOptions).toEqual([])
    expect((await chat()).statusCode).toBe(400)
    expect((await admin('PUT', path, update)).statusCode).toBe(409)
    const allowed = { ...entry, members: ['demo-member'] }
    const next = await admin('PUT', path, { ...initial(saved.revision), models: [allowed] })
    expect((await member('GET', '/api/workspace')).json().main).toBe(entry.name)
    expect((await chat()).body).toContain('trace.end')
    expect(calls).toEqual(['real-id'])
    const disabled = await admin('PUT', path, {
      ...initial(next.json().revision), defaultModel: null, providers: [{ ...account, enabled: false }], models: [allowed]
    })
    expect(disabled.statusCode).toBe(200)
    expect((await chat()).statusCode).toBe(400)
    expect(calls).toHaveLength(1)
  } finally { await app.close() }
})

it('atomically saves only the catalog, reloads it, routes through the SDK and protects rotated credentials', async () => {
  const root = await mkdtemp(join(tmpdir(), 'model-config-'))
  const file = join(root, 'config.json')
  await writeFile(file, JSON.stringify(input))
  const start = async () => createServer({
    config: await loader.load(root), configRoot: root, database: ':memory:', fixture: true
  })
  let app = await start()
  const read = async () => (await app.inject(path)).json<ModelCenter>()
  const save = (payload: object) => app.inject({ method: 'PUT', url: path, payload })
  const post = (url: string, payload: object) => app.inject({ method: 'POST', url, payload })
  const check = (text: string) => {
    for (const v of [secrets.API_KEY, secrets.API_URL, input.API_KEY, input.API_URL]) expect(text).not.toContain(v)
  }
  const calls: Request[] = []
  vi.stubGlobal('fetch', async (request: Request) => {
    calls.push(request)
    const data = JSON.stringify({ choices: [{ delta: { content: secrets.API_KEY + ' OK' }, finish_reason: 'stop' }] })
    return new Response('data: ' + data + '\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
  })
  try {
    const first = await read()
    expect(first.models[0].name).toBe('test')
    const saved = await save({ ...initial(first.revision), providers: [{ ...account, ...secrets }] })
    expect(saved.statusCode).toBe(200)
    check(saved.body)
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    const { modelCenter, ...rest } = JSON.parse(await readFile(file, 'utf8'))
    expect(rest).toEqual(input)
    expect(modelCenter.providers[0].API_KEY).toBe(secrets.API_KEY)
    await app.close()
    app = await start()
    const revision = (await read()).revision
    const test = await post(path + '/test', { revision, name: entry.name })
    expect(test.statusCode).toBe(200)
    check(test.body)
    expect(calls[0].url).toBe(secrets.API_URL + '/chat/completions')
    expect(calls[0].headers.get('authorization')).toBe('Bearer ' + secrets.API_KEY)
    expect(calls[0].redirect).toBe('error')
    expect(await calls[0].json()).toMatchObject({ model: entry.modelId, max_completion_tokens: 64 })
    const { conversationId } = (await post('/api/conversations', { mode: 'workflow', role: 'frontend' })).json()
    const chat = await post('/api/chat', { conversationId, text: 'hello' })
    expect(chat.body).toContain('trace.end')
    check(chat.body)
    const traceId = JSON.parse(chat.body.split('data: ')[1].split('\n')[0]).traceId
    const trace = await app.inject('/api/traces/' + traceId)
    expect(trace.body).toContain('real-id')
    check(trace.body)
    const redirect = await save({ ...initial(revision), providers: [{ ...account, API_URL: input.API_URL }] })
    expect(redirect.json().code).toBe('KEY_REQUIRED')
    const changed = await save({ ...initial(revision), providers: [{ ...account, API_KEY: 'replaced-credential' }] })
    expect(changed.statusCode).toBe(200)
    expect((await loader.load(root)).modelCenter?.providers[0]).toMatchObject({
      API_URL: secrets.API_URL, API_KEY: 'replaced-credential'
    })
    const external = { ...input, reviewDefault: 'manual' }
    await writeFile(file, JSON.stringify(external))
    expect((await save(initial(changed.json().revision))).statusCode).toBe(409)
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(external)
  } finally {
    await app.close()
    await rm(root, { recursive: true, force: true })
  }
})

it('rejects conflicting aliases, orphaned models, invalid defaults and non-public connection inputs', () => {
  const center = { models: [entry], providers: [{ ...account, ...secrets }], defaultModel: entry.name }
  for (const changes of [{ models: [entry, entry] }, { providers: [] }, { defaultModel: 'missing' },
    { models: [{ ...entry, windowTokens: 32 }] },
    ...['https://localhost', 'https://127.0.0.1', 'http://public.invalid', 'https://[::1]', 'https://user@other.invalid']
      .map(API_URL => ({ providers: [{ ...account, ...secrets, API_URL }] }))]) {
    expect(() => parseConfig({ ...input, modelCenter: { ...center, ...changes } })).toThrow('CONFIG_INVALID')
  }
  for (const ip of ['127.0.0.1', '192.168.0.1', '10.1.1.1', '169.254.1.1', '::1', '::ffff:127.0.0.1', 'fd00::1']) {
    expect(publicAddress(ip)).toBe(false)
  }
  expect(publicAddress('8.8.8.8')).toBe(true)
})

it('sends requests for an Anthropic alias only to its configured account and hides upstream failures', async () => {
  const second = { ...account, ...secrets, protocol: 'anthropic' }
  const config = parseConfig({ ...input, modelCenter: { defaultModel: entry.name, providers: [second], models: [entry] } })
  const requests: Request[] = []
  vi.stubGlobal('fetch', async (request: Request) => {
    requests.push(request)
    if (requests.length > 1) return new Response(secrets.API_KEY, { status: 403 })
    const events = [
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'OK' } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
      { type: 'message_stop' }
    ]
    return new Response(events.map(e => 'event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n').join(''),
      { headers: { 'Content-Type': 'text/event-stream' } })
  })
  const app = createServer({ config, fixture: true, database: ':memory:' })
  try {
    const { revision } = (await app.inject(path)).json()
    const test = () => app.inject({ url: path + '/test', method: 'POST', payload: { revision, name: entry.name } })
    expect((await test()).statusCode).toBe(200)
    expect(requests[0].url).toBe(secrets.API_URL + '/messages')
    expect(requests[0].headers.get('x-api-key')).toBe(secrets.API_KEY)
    expect(await requests[0].json()).toMatchObject({ model: entry.modelId, max_tokens: 64 })
    const failed = await test()
    expect(failed.json()).toEqual({ code: 'MODEL_TEST_FAILED' })
    expect(failed.body).not.toContain(secrets.API_KEY)
  } finally { await app.close() }
})

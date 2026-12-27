import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { parseConfig } from '@studio/config'
import { openDatabase } from '@studio/database'
import type { Bot, BotInput, Provider } from '@studio/shared'
import { createServer } from '../src'

const config = parseConfig({
  protocol: 'openai', models: { main: 'base' }, modelOptions: [{ name: 'specialist' }],
  API_KEY: 'test-bot-credential', API_URL: 'https://bot.invalid', trace: { enabled: true, logLevel: 'silent' }
})
const input: BotInput = {
  name: '小乔', avatar: 'product', title: '产品经理', department: '产品', duties: '核对需求', style: '简洁',
  models: ['specialist'], defaultModel: 'specialist', skills: [], tools: [], projects: [], enabled: true
}

function create(outputs?: string[]) {
  const calls: Parameters<Provider>[0][] = []
  const provider: Provider = async request => {
    calls.push(request)
    await request.onRequest(JSON.stringify({ model: request.model, layers: request.layers }))
    const text = outputs?.shift() ?? 'OK'
    request.onDelta(text)
    return { calls: [], text, generation: {
      rawOutput: text, ttftMs: 2, reasoningSummary: null,
      usage: { inputTokens: 1, outputTokens: 1, cacheHit: false, cachedInputTokens: 0, estimatedCostUsd: null }
    } }
  }
  const settings = outputs ? parseConfig({
    ...config, modelOptions: [...config.modelOptions, { name: 'checker' }]
  }) : config
  const app = createServer({ config: settings, database: ':memory:', preview: true, provider })
  async function session(as: 'admin' | 'member') {
    const headers = { host: '127.0.0.1:4173', origin: 'http://127.0.0.1:4173' }
    const login = await app.inject({ method: 'POST', url: '/api/auth/preview', headers, payload: { as } })
    const cookie = String(login.headers['set-cookie']).split(';')[0]
    return (method: 'GET' | 'POST' | 'PUT', path: string, payload?: object) =>
      app.inject({ method, url: '/api/' + path, headers: { ...headers, cookie }, payload })
  }
  return { app, session, calls }
}

it('isolates project memory, persists bot binding and refuses unauthorized model, skill and project access', async () => {
  const { app, session, calls } = create()
  const dir = await mkdtemp(join(tmpdir(), 'bot-test-'))
  try {
    const admin = await session('admin')
    const member = await session('member')
    const project = async (name: string) => (await admin('POST', 'projects', {
      name, path: await mkdtemp(join(dir, 'project-'))
    })).json().id as string
    const a = await project('A')
    const b = await project('B')
    const c = await project('C')
    const body = { ...input, projects: [{ projectId: a, memory: 'A-only' }, { projectId: b, memory: 'B-only' }] }
    const bot = (await admin('POST', 'bots', body)).json<Bot>()
    expect(bot.revision).toBe(1)
    expect((await member('POST', 'bots', body)).statusCode).toBe(403)
    expect((await member('GET', 'bots')).json().bots).toHaveLength(0)
    expect((await admin('POST', 'bots', { ...body, skills: ['unknown'] })).statusCode).toBe(403)
    expect((await admin('POST', 'bots', { ...body, tools: ['unknown'] })).statusCode).toBe(403)
    expect((await admin('POST', 'bots', { ...body, models: ['missing'], defaultModel: 'missing' })).statusCode).toBe(400)
    const createChat = (projectId: string) => ({ mode: 'project', projectId, role: 'frontend', botId: bot.id })
    expect((await admin('POST', 'conversations', createChat(c))).statusCode).toBe(403)
    expect((await admin('POST', 'conversations', { mode: 'workflow', role: 'ui', botId: bot.id })).statusCode).toBe(400)
    expect((await member('POST', 'conversations', createChat(a))).statusCode).toBe(404)
    await admin('PUT', 'projects/' + a + '/members', { userId: 'demo-member', enabled: true })
    const directory = await member('GET', 'bots')
    expect(directory.json().bots[0].projects).toEqual([body.projects[0]])
    expect(directory.body).not.toContain('B-only')
    const { conversationId } = (await member('POST', 'conversations', createChat(a))).json()
    const chat = { conversationId, text: '整理会议纪要' }
    expect((await member('GET', 'conversations/' + conversationId)).json().botId).toBe(bot.id)
    expect((await member('POST', 'chat', { ...chat, botId: randomUUID() })).statusCode).toBe(400)
    expect((await member('POST', 'chat', { ...chat, model: 'base' })).statusCode).toBe(400)
    expect((await member('POST', 'chat', { ...chat, skill: 'meeting-notes' })).statusCode).toBe(403)
    expect(calls).toHaveLength(0)
    expect((await member('POST', 'chat', chat)).body).toContain('trace.end')
    expect(calls[0].model).toBe('specialist')
    expect(calls[0].layers[1].skills).toEqual([])
    expect(calls[0].layers[2]).toMatchObject({ bot: { title: '产品经理', memory: 'A-only' }, profile: { role: 'frontend' } })
    expect(JSON.stringify(calls[0].layers)).not.toContain('B-only')
    const update = (revision: number, changes: Partial<BotInput>) => admin('PUT', 'bots/' + bot.id, { revision, bot: { ...body, ...changes } })
    expect((await update(1, { skills: ['meeting-notes'] })).statusCode).toBe(200)
    expect((await update(1, { enabled: false })).statusCode).toBe(409)
    const second = await admin('POST', 'conversations', createChat(b))
    await admin('POST', 'chat', { ...chat, conversationId: second.json().conversationId })
    expect(calls[1].layers[0]).toBe(calls[0].layers[0])
    expect(calls[1].layers[2].skills[0].name).toBe('meeting-notes')
    expect(calls[1].layers[2].bot?.memory).toBe('B-only')
    expect(JSON.stringify(calls[1].layers)).not.toContain('A-only')
    const center = (await admin('GET', 'admin/models')).json()
    const restricted = await admin('PUT', 'admin/models', {
      revision: center.revision, providers: [], defaultModel: 'base',
      models: center.models.map((m: { name: string }) => m.name === 'specialist' ? { ...m, members: [] } : m)
    })
    expect(restricted.statusCode).toBe(200)
    expect((await member('GET', 'bots')).json().bots[0].models).toEqual([])
    expect((await member('POST', 'chat', chat)).json().code).toBe('INVALID_MODEL')
    await update(2, { enabled: false })
    expect((await member('POST', 'chat', chat)).statusCode).toBe(403)
    expect((await member('GET', 'conversations/' + conversationId)).json().messages).toHaveLength(2)
    expect(calls).toHaveLength(2)
  } finally {
    await app.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it('restores bot assignments and project memory across restarts without changing ordinary chats', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bot-storage-'))
  const start = () => openDatabase(join(dir, 'test.sqlite'), { details: true, sanitize: v => v })
  let store = start()
  try {
    const { id: projectId } = store.addProject('Project', dir)
    const bot = store.bots.save({ ...input, projects: [{ projectId, memory: 'Use compact tables' }] })
    const binding = { mode: 'project' as const, projectId, botId: bot.id }
    const chat = store.createConversation('ui', binding)
    store.close()
    store = start()
    expect(store.getBinding(chat)).toEqual(binding)
    expect(store.bots.require(bot.id, projectId)).toEqual(bot)
    expect(store.getBinding(store.createConversation('backend'))).not.toHaveProperty('botId')
  } finally {
    store.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it.each([true, false])('delegates to authorized models and publishes only accepted work (passed=%s)', async passed => {
  const reject = JSON.stringify({ passed: false, reason: '请补充边界', worker: 2 })
  const { app, session, calls } = create([
    JSON.stringify({ tasks: ['核对范围', '核对边界'] }), '范围草稿', '边界草稿', reject, '已补充边界',
    passed ? JSON.stringify({ passed: true, reason: '已覆盖', answer: '最终交付' }) : reject
  ])
  const dir = await mkdtemp(join(tmpdir(), 'bot-team-'))
  try {
    const admin = await session('admin')
    const projectId = (await admin('POST', 'projects', { name: 'Team', path: dir })).json().id
    const bot = (await admin('POST', 'bots', {
      ...input, models: ['specialist', 'base', 'checker'], collaboration: { criteria: '覆盖边界' },
      projects: [{ projectId, memory: 'private-project' }]
    })).json<Bot>()
    expect(bot.revision).toBe(1)
    const { conversationId } = (await admin('POST', 'conversations', {
      projectId, botId: bot.id, mode: 'project', role: 'frontend'
    })).json()
    const chat = { conversationId, text: '整理需求' }
    expect((await admin('POST', 'chat', { ...chat, model: 'base' })).statusCode).toBe(400)
    const reply = await admin('POST', 'chat', chat)
    expect(calls.map(c => c.model)).toEqual(['specialist', 'base', 'checker', 'specialist', 'checker', 'specialist'])
    expect(reply.body).not.toContain('草稿')
    expect(reply.body).toContain(passed ? '最终交付' : 'BOT_REJECTED')
    for (const i of [1, 2, 4]) {
      expect(calls[i].layers[1].tools).toEqual([])
      expect(JSON.stringify(calls[i].layers)).not.toContain('private-project')
    }
    expect(JSON.stringify(calls[4].layers)).toContain('请补充边界')
    expect(JSON.stringify(calls[5].layers)).toContain('已补充边界')
    const traceId = JSON.parse(reply.body.split('data: ')[1].split('\n')[0]).traceId
    const trace = await admin('GET', 'traces/' + traceId)
    expect(trace.body).toContain('复验')
    const history = (await admin('GET', 'conversations/' + conversationId)).json().messages
    expect(history).toHaveLength(passed ? 2 : 1)
  } finally {
    await app.close()
    await rm(dir, { recursive: true, force: true })
  }
})

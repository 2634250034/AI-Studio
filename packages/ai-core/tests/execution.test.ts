import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { parseConfig } from '@studio/config'
import { openDatabase } from '@studio/database'
import type { AgentEvent, Provider, RunInput, Store, Tool, ToolCall } from '@studio/shared'
import { createRuntime } from '../src/runtime'

let store: Store
let conversationId: string
beforeEach(() => {
  store = openDatabase(':memory:', { details: true, sanitize: x => x })
  conversationId = store.createConversation('ui', { mode: 'workflow', projectId: null })
})
afterEach(() => store.close())

const call: ToolCall = { callId: 'call', name: 'lookup', arguments: { key: 'item' } }
const usage = { inputTokens: 10, outputTokens: 2, cacheHit: false, cachedInputTokens: 0, estimatedCostUsd: null }

function fixture(calls: ToolCall[] = [call], timeoutMs = 5000) {
  const events: AgentEvent[] = []
  const controller = new AbortController()
  const execute = vi.fn(async () => 'ok')
  const tool: Tool = {
    name: 'lookup', source: 'mcp', description: 'read',
    input: z.strictObject({ key: z.string() }), output: z.string(), execute
  }
  const requests: Parameters<Provider>[0][] = []
  const provider: Provider = async input => {
    requests.push(input)
    await input.onRequest(JSON.stringify({ model: input.model, effort: input.effort }))
    return {
      text: 'ok', calls: requests.length === 1 ? calls : [],
      generation: { ttftMs: 3, reasoningSummary: 'public summary', rawOutput: 'ok', usage }
    }
  }
  const config = parseConfig({
    protocol: 'openai', models: { main: 'normal' }, API_KEY: 'dummy', API_URL: 'https://example.invalid',
    modelOptions: [{ name: 'reasoner', efforts: ['high'], windowTokens: 8192 }],
    agent: { maxSteps: 3, timeoutMs }, reviewDefault: 'manual'
  })
  const { run, review } = createRuntime({ config, store, tools: [tool], provider })
  const start = (options: Partial<RunInput> = {}) => run({
    conversationId, text: 'ask', signal: controller.signal, emit: event => events.push(event), ...options
  })
  async function request(index = 0) {
    return vi.waitFor(() => {
      const item = events.filter(e => e.type === 'review.requested')[index]
      if (!item) throw new Error('missing review request')
      return item
    }, { interval: 2, timeout: 1000 })
  }
  return { start, request, review, events, requests, execute, controller }
}

it('validates model, effort and binding before appending any user turn', async () => {
  const app = fixture([])
  await expect(app.start({ model: 'other' })).rejects.toThrow('INVALID_MODEL')
  await expect(app.start({ effort: 'high' })).rejects.toThrow('INVALID_EFFORT')
  await expect(app.start({ model: 'reasoner', effort: 'low' })).rejects.toThrow('INVALID_EFFORT')
  vi.spyOn(store, 'getBinding').mockReturnValueOnce({ mode: 'legacy', projectId: null })
  await expect(app.start()).rejects.toThrow('PROJECT_REQUIRED')
  expect(store.history(conversationId)).toEqual([])
  expect(app.requests).toHaveLength(0)
})

it('applies selected limits to the assembled prompt and emits summary and skill events', async () => {
  const app = fixture([])
  await app.start({ model: 'reasoner', effort: 'high', skill: 'meeting-notes' })
  expect(app.requests[0]).toMatchObject({ model: 'reasoner', effort: 'high' })
  const context = app.events.find(e => e.type === 'context.updated')
  expect(context).toMatchObject({ limit: 8192, model: 'reasoner', used: expect.any(Number) })
  expect(app.events.find(e => e.type === 'skill.activated')).toMatchObject({ name: 'meeting-notes' })
  expect(app.events.find(e => e.type === 'reasoning.summary')).toMatchObject({ text: 'public summary' })
  const trace = await store.tracer.read(context!.traceId)
  expect(trace?.spans.find(s => s.kind === 'PromptAssembly')?.data).toMatchObject({
    model: 'reasoner', effort: 'high', context: { used: context!.used, limit: 8192 }
  })
  const id = store.createConversation('ui', { mode: 'workflow', projectId: null })
  await app.start({ model: 'reasoner', conversationId: id, text: 'a '.repeat(7000) })
  expect(app.events.at(-1)).toMatchObject({ type: 'error', code: 'CONTEXT_OVERFLOW' })
  expect(app.requests).toHaveLength(1)
})

it('authorizes one validated call only after an explicit decision, never exposing its nonce in storage', async () => {
  const app = fixture([call, { ...call, callId: 'second' }])
  const done = app.start()
  const first = await app.request()
  expect(first).toMatchObject({ arguments: call.arguments, name: 'lookup', source: 'mcp' })
  expect(app.execute).not.toHaveBeenCalled()
  expect(app.review('other', first.requestId, true)).toBe(false)
  expect(app.review(first.traceId, first.requestId, true)).toBe(true)
  expect(app.review(first.traceId, first.requestId, true)).toBe(false)
  const second = await app.request(1)
  expect(second.requestId).not.toBe(first.requestId)
  expect(app.execute).toHaveBeenCalledTimes(1)
  expect(app.review(second.traceId, second.requestId, false)).toBe(true)
  await done
  expect(app.execute).toHaveBeenCalledTimes(1)
  const trace = await store.tracer.read(first.traceId)
  expect(trace?.spans.filter(s => s.kind === 'ToolCall')).toMatchObject([
    { status: 'succeeded', data: { review: 'manual', decision: 'approved', source: 'mcp' } },
    { status: 'failed', data: { review: 'manual', decision: 'rejected' } }
  ])
  expect(JSON.stringify([trace, store.history(conversationId)])).not.toContain(first.requestId)
  expect(app.events.filter(e => e.type === 'tool.start')).toHaveLength(1)
  expect(app.events.filter(e => e.type === 'review.resolved')).toHaveLength(2)
  expect(app.requests[1].layers[3].messages.at(-1)).toMatchObject({ isError: true, result: { code: 'TOOL_REJECTED' } })
})

it('does not prompt for forbidden tools or invalid arguments, even under manual review', async () => {
  const app = fixture([{ ...call, name: 'absent' }, { ...call, callId: 'second', arguments: {} }])
  await app.start()
  expect(app.events.some(e => e.type === 'review.requested')).toBe(false)
  expect(app.execute).not.toHaveBeenCalled()
  expect(app.requests[1].layers[3].messages.slice(-2)).toMatchObject([
    { result: { code: 'TOOL_FORBIDDEN' } }, { result: { code: 'INVALID_TOOL_INPUT' } }
  ])
})

it('allows automatic execution only after validation', async () => {
  const app = fixture([call, { ...call, callId: 'bad', arguments: {} }])
  await app.start({ review: 'auto' })
  expect(app.execute).toHaveBeenCalledTimes(1)
  expect(app.events.some(e => e.type === 'review.requested')).toBe(false)
  expect(app.events.find(e => e.type === 'tool.start')).toMatchObject({ source: 'mcp', name: 'lookup' })
})

it.each(['cancel', 'expire'])('clears pending approvals on %s', async action => {
  const app = fixture([call], action === 'expire' ? 150 : 3000)
  const done = app.start()
  const pending = await app.request()
  if (action === 'cancel') app.controller.abort()
  await done
  expect(app.review(pending.traceId, pending.requestId, true)).toBe(false)
  expect(app.execute).not.toHaveBeenCalled()
  expect(app.events.at(-1)).toMatchObject({ type: 'error', code: action === 'cancel' ? 'AGENT_CANCELLED' : 'AGENT_TIMEOUT' })
  const trace = await store.tracer.read(pending.traceId)
  expect(trace?.spans.every(s => s.status !== 'running')).toBe(true)
})

it('does not execute a bot tool when an administrator revokes access during manual review', async () => {
  const project = store.addProject('Bot test', '/sample')
  const input = {
    name: '审查员', avatar: 'review' as const, title: '代码审查员', department: '', style: '', duties: '检查变更',
    enabled: true, models: ['normal'], defaultModel: 'normal', tools: ['lookup'], skills: [],
    projects: [{ projectId: project.id, memory: 'Only inspect' }]
  }
  const bot = store.bots.save(input)
  const id = store.createConversation('frontend', { mode: 'project', projectId: project.id, botId: bot.id })
  const app = fixture()
  const done = app.start({ conversationId: id })
  const review = await app.request()
  store.bots.save({ ...input, tools: [] }, bot)
  expect(app.review(review.traceId, review.requestId, true)).toBe(true)
  await done
  expect(app.execute).not.toHaveBeenCalled()
  expect(app.events.at(-1)).toMatchObject({ type: 'error', code: 'BOT_UNAVAILABLE' })
  const next = fixture()
  await next.start({ conversationId: id, review: 'auto' })
  expect(next.requests[0].layers[1].tools).toEqual([])
  expect(next.execute).not.toHaveBeenCalled()
})

it('requires fresh tool approval when regenerating even if automatic review is selected', async () => {
  const first = fixture([])
  await first.start()
  const last = store.listTraces(conversationId)[0]
  const replay = fixture()
  const pending = replay.start({ review: 'auto', followUp: { action: 'regenerate', traceId: last.traceId } })
  const request = await replay.request()
  expect(replay.execute).not.toHaveBeenCalled()
  expect(replay.review(request.traceId, request.requestId, false)).toBe(true)
  await pending
  expect(replay.execute).not.toHaveBeenCalled()
})

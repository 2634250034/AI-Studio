import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { parseConfig } from '@studio/config'
import { openDatabase } from '@studio/database'
import { StudioError, type AgentEvent, type Layers, type Provider, type RunInput, type Store, type Tool, type ToolCall } from '@studio/shared'
import { createRuntime } from '../src/runtime'

let store: Store
let conversationId: string
beforeEach(() => {
  store = openDatabase(':memory:', { details: true, sanitize: x => x })
  conversationId = store.createConversation('frontend')
})
afterEach(() => store.close())

const tool: Tool = {
  name: 'double', description: 'Double an integer',
  input: z.strictObject({ n: z.int() }), output: z.int(),
  execute: async value => (value as { n: number }).n * 2
}
const call: ToolCall = { name: tool.name, arguments: { n: 3 }, callId: 'a' }
const usage = { inputTokens: 20, outputTokens: 10, cacheHit: null, cachedInputTokens: null, estimatedCostUsd: null }
const slots = { rules: ['safe'], facts: ['fact'], progress: ['doing'], todos: ['next'] }

function setup(
  reply: (request: Parameters<Provider>[0]) => Promise<{ text: string; calls?: ToolCall[] }>,
  overrides = {}, tools = [tool]
) {
  const config = parseConfig({
    API_KEY: 'fake', API_URL: 'https://example.invalid', protocol: 'openai',
    models: { main: 'main', compressor: 'small' }, ...overrides
  })
  const layers: Layers[] = []
  const events: AgentEvent[] = []
  const provider: Provider = async request => {
    layers.push(request.layers)
    await request.onRequest(JSON.stringify(request.layers))
    const { text, calls = [] } = await reply(request)
    if (text) request.onDelta(text)
    return { text, calls, generation: { usage, ttftMs: 3, reasoningSummary: null, rawOutput: text } }
  }
  const runtime = createRuntime({ config, store, provider, tools })
  const controller = new AbortController()
  const run = (text = 'question', id = conversationId, followUp?: RunInput['followUp']) =>
    runtime.run({ conversationId: id, text, followUp, signal: controller.signal, emit: event => events.push(event) })
  const spans = async () => {
    const trace = await store.tracer.read(store.listTraces(conversationId)[0].traceId)
    expect(trace?.spans.every(span => span.status !== 'running')).toBe(true)
    return trace!.spans
  }
  return { controller, run, spans, layers, events }
}

it('keeps the static prefix stable and isolates role-specific histories', async () => {
  const { run, layers } = setup(async () => ({ text: 'ok' }))
  await run()
  await run('other', store.createConversation('ui'))
  expect(layers[0][0]).toBe(layers[1][0])
  expect(layers[0][2].profile?.role).toBe('frontend')
  expect(layers[1][2].profile?.role).toBe('ui')
  expect(layers[1][3].messages).toMatchObject([{ role: 'user', text: 'other' }])
})

it('returns typed errors and all sibling tool results before requesting the next decision', async () => {
  let step = 0
  const { run, spans, layers, events } = setup(async () => {
    if (++step === 1) return { text: '', calls: [
      { ...call, arguments: { n: 'wrong' } }, { ...call, name: 'forbidden', callId: 'b' }
    ] }
    if (step === 2) return { text: '', calls: [{ ...call, callId: 'c' }] }
    return { text: 'done' }
  })
  await run()
  expect(layers[1][3].messages.slice(-2)).toMatchObject([
    { role: 'tool', callId: 'a', result: { code: 'INVALID_TOOL_INPUT', paths: ['n'] } },
    { role: 'tool', callId: 'b', result: { code: 'TOOL_FORBIDDEN' } }
  ])
  expect(layers[2][3].messages.at(-1)).toMatchObject({ role: 'tool', result: 6, callId: 'c' })
  expect((await spans()).filter(x => x.kind === 'ToolCall').map(s => s.status)).toEqual(['failed', 'failed', 'succeeded'])
  expect(events.at(-1)?.type).toBe('trace.end')
})

it('isolates compressor input, validates four slots and reattaches the role', async () => {
  const { run, layers, events, spans } = setup(async ({ model }) =>
    ({ text: model === 'small' ? JSON.stringify(slots) : 'done' }), {
    context: { compressionThresholdTokens: 1, windowTokens: 8000, outputReserveTokens: 500 }
  })
  await run('first')
  await run('second')
  expect(layers).toHaveLength(3)
  expect(layers[1][1].tools).toHaveLength(0)
  expect(layers[1][2].profile).toBeNull()
  expect(JSON.stringify(layers[1])).not.toContain('second')
  expect(layers[2][3]).toMatchObject({ snapshot: slots, roleAnchor: 'frontend', messages: [{ text: 'second' }] })
  expect(store.getSnapshot(conversationId, 1)).toEqual({ throughSeq: 2, slots })
  expect(events.filter(e => e.type === 'message.delta')).toHaveLength(2)
  expect((await spans()).filter(s => s.kind === 'LLMGeneration')).toHaveLength(2)
})

it('preserves prior messages if the compressor returns invalid slots', async () => {
  const { run, layers, spans } = setup(async () => ({ text: '{}' }), {
    context: { compressionThresholdTokens: 1, windowTokens: 8000, outputReserveTokens: 500 }
  })
  await run()
  await run()
  expect(store.getSnapshot(conversationId, 1)).toBeNull()
  expect(layers.at(-1)?.[3].messages).toHaveLength(3)
  expect(await spans()).toContainEqual(expect.objectContaining({ kind: 'LLMGeneration', code: 'INVALID_SNAPSHOT' }))
})

it('compresses only complete turns that fit in the compressor window', async () => {
  for (const text of ['a', 'b']) {
    store.append(conversationId, { role: 'user', id: randomUUID(), text: (text + ' ').repeat(850) })
    store.append(conversationId, { role: 'assistant', id: randomUUID(), text: 'ok', calls: [] })
  }
  const { run, layers, events } = setup(async ({ model }) =>
    ({ text: model === 'small' ? JSON.stringify(slots) : 'done' }), {
    context: { compressionThresholdTokens: 1000, windowTokens: 1750, outputReserveTokens: 250 }
  })
  await run('live')
  expect(store.getSnapshot(conversationId, 1)?.throughSeq).toBe(2)
  expect(layers[1][3].messages.map(m => m.role)).toEqual(['user', 'assistant', 'user'])
  expect(events.at(-1)?.type).toBe('trace.end')
})

it('retries once before output with independent request and generation spans', async () => {
  let attempts = 0
  const { run, spans } = setup(async () => {
    if (++attempts === 1) throw new StudioError('PROVIDER_ERROR', true)
    return { text: 'done' }
  })
  await run()
  const nodes = await spans()
  expect(nodes.filter(n => n.kind === 'PromptAssembly')).toHaveLength(2)
  expect(nodes.filter(n => n.kind === 'LLMGeneration').map(s => s.status)).toEqual(['failed', 'succeeded'])
})

it('never retries after partial output', async () => {
  const { run, events, spans } = setup(async ({ onDelta }) => {
    onDelta('partial')
    throw new StudioError('PROVIDER_ERROR', true)
  })
  await run()
  expect((await spans()).filter(s => s.kind === 'LLMGeneration')).toHaveLength(1)
  expect(events.at(-1)).toMatchObject({ type: 'error', code: 'PROVIDER_ERROR' })
})

it('bounds repeated tool failures without leaking exceptions', async () => {
  const { run, spans, events } = setup(async () => ({ text: '', calls: [call] }),
    { agent: { maxSteps: 2, timeoutMs: 5000 } }, [
      { ...tool, execute: async () => { throw new Error('hidden-test') } }
    ])
  await run()
  const nodes = await spans()
  expect(nodes.filter(s => s.kind === 'ToolCall')).toHaveLength(2)
  expect(JSON.stringify([nodes, store.history(conversationId), events])).not.toContain('hidden-test')
  expect(events.at(-1)).toMatchObject({ type: 'error', code: 'MAX_STEPS' })
})

it('aborts an uncooperative tool and skips incomplete exchanges in the next turn', async () => {
  let first = true
  const { run, events, spans, layers } = setup(async () => {
    if (!first) return { text: 'next' }
    first = false
    return { text: '', calls: [call] }
  }, { agent: { maxSteps: 2, timeoutMs: 100 } }, [
    { ...tool, execute: () => new Promise(() => {}) }
  ])
  await run()
  expect(events.at(-1)).toMatchObject({ type: 'error', code: 'AGENT_TIMEOUT' })
  expect((await spans()).find(n => n.kind === 'ToolCall')?.status).toBe('failed')
  await run('new')
  expect(layers.at(-1)?.[3].messages.every(m => m.role === 'user')).toBe(true)
})

it('rejects concurrent turns, emits one cancellation, and ignores late provider output', async () => {
  let finish!: () => void
  const { run, controller, spans, events } = setup(async () => {
    await new Promise<void>(resolve => { finish = resolve })
    return { text: 'late' }
  })
  const active = run()
  await expect(run()).rejects.toMatchObject({ code: 'CONVERSATION_BUSY' })
  await vi.waitFor(() => expect(finish).toBeDefined())
  controller.abort()
  await active
  finish()
  await Promise.resolve()
  expect((await spans()).find(n => n.kind === 'LLMGeneration')?.status).toBe('cancelled')
  expect(events.map(e => e.type)).toEqual(['trace.start', 'context.updated', 'error'])
  expect(store.history(conversationId)).toHaveLength(1)
})

it('rejects an over-budget input before calling the provider', async () => {
  const { run, layers, events, spans } = setup(async () => ({ text: 'unused' }))
  await run('x '.repeat(16000))
  expect(layers).toHaveLength(0)
  expect(events.at(-1)).toMatchObject({ type: 'error', code: 'CONTEXT_OVERFLOW' })
  await spans()
  await run('new')
  expect(layers[0][3].messages).toMatchObject([{ role: 'user', text: 'new' }])
  expect(events.at(-1)?.type).toBe('trace.end')
})

it('uses the selected input cap for compression without applying the small fallback window to larger models', async () => {
  for (const name of ['small-window', 'large-window']) {
    const id = store.createConversation('frontend')
    store.append(id, { role: 'user', id: randomUUID(), text: 'word '.repeat(900) })
    store.append(id, { role: 'assistant', id: randomUUID(), text: 'ok', calls: [] })
    const { run, layers } = setup(async ({ model }) =>
      ({ text: model === 'small' ? JSON.stringify(slots) : 'done' }), {
      models: { main: name, compressor: 'small' },
      modelOptions: [{ name, windowTokens: 20000, maxInputTokens: name === 'small-window' ? 1300 : 16000 }],
      context: { windowTokens: 4000, outputReserveTokens: 500, compressionThresholdRatio: 0.65 }
    })
    await run('ask', id)
    expect(layers.length).toBe(name === 'small-window' ? 2 : 1)
    expect(layers.at(-1)?.[3].snapshot).toEqual(name === 'small-window' ? slots : null)
  }
})

it('calibrates the next input using only the previous input plus new visible messages', async () => {
  const { run, events } = setup(async () => ({ text: 'OK' }))
  await run('old '.repeat(500))
  await run('Hi')
  const prompts = events.filter(e => e.type === 'context.updated')
  const usages = events.filter(e => e.type === 'usage.updated')
  expect(prompts.map(p => p.requestId)).toEqual(usages.map(u => u.requestId))
  expect(prompts[0].used).toBeGreaterThan(500)
  expect(prompts[1].used).toBe(usage.inputTokens + 2 * (4 + 1))
})

it('retains stopped public text, excludes unfinished answers normally and resumes them only on request', async () => {
  for (const resume of [false, true]) {
    const id = store.createConversation('frontend')
    const active = setup(async ({ onDelta }) => {
      onDelta('已经收到的正文')
      active.controller.abort()
      return { text: 'late' }
    })
    await active.run('question', id)
    const last = store.listTraces(id)[0]
    expect(last.status).toBe('cancelled')
    expect(store.history(id).at(-1)?.message).toMatchObject({
      role: 'assistant', partial: true, text: '已经收到的正文', calls: []
    })
    const next = setup(async () => ({ text: 'done' }))
    await next.run('next', id, resume ? { traceId: last.traceId, action: 'continue' } : undefined)
    const messages = next.layers[0][3].messages
    expect(messages.map(m => m.role)).toEqual(resume ? ['user', 'assistant', 'user'] : ['user'])
  }
})

it('regenerates the last turn without duplicating its prompt or erasing its original answer', async () => {
  const { run, layers } = setup(async () => ({ text: 'version' }))
  await run('prior')
  await run('retry this')
  const ref = { traceId: store.listTraces(conversationId)[0].traceId, action: 'regenerate' as const }
  await run('retry this', conversationId, ref)
  expect(layers[2][3].messages.map(m => m.role)).toEqual(['user', 'assistant', 'user'])
  expect(store.history(conversationId)).toHaveLength(6)
  await expect(run('retry this', conversationId, ref)).rejects.toThrow('VERSION_CONFLICT')
})

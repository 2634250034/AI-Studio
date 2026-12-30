import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { parseConfig } from '@studio/config'
import { openDatabase } from '@studio/database'
import type { Layers, Message, Provider } from '@studio/shared'
import { generate } from '../src/agent/generate'
import { createAssembler } from '../src/context/assembler'
import { createProvider } from '../src/providers'
import { TruncatedProviderError } from '../src/providers/common'
import { responseBody } from '../src/providers/responses'

function makeSetup(windowTokens = 128000, outputReserveTokens = 2048) {
  const store = openDatabase(':memory:', { details: true, sanitize: v => v })
  const conversationId = store.createConversation('frontend')
  const config = parseConfig({
    protocol: 'openai', API_KEY: 'mock', API_URL: 'https://mock.invalid', models: { main: 'gemini-4-helium' },
    context: { compressionThresholdRatio: 0.8, windowTokens, outputReserveTokens }
  })
  return { store, conversationId, config }
}

const okUsage = { inputTokens: 10, outputTokens: 20, cachedInputTokens: 0, cacheHit: false, estimatedCostUsd: null }

it('guides staged multi-file execution with a stable prefix only when write tools are present', async () => {
  const { store, conversationId } = makeSetup()
  try {
    const assembler = createAssembler(store, { inputBudget: 8000, compressionAt: 6000 }, async () => {
      throw new Error('should not compress')
    })
    const userSeq = store.append(conversationId, { id: randomUUID(), role: 'user', text: 'hi' })
    const trace = await store.tracer.startTrace({ conversationId, userSeq })
    const signal = AbortSignal.timeout(5000)
    const chatLayers = await assembler.assemble({
      parent: trace, step: 1, signal, purpose: 'main', task: 'chat', conversationId, role: 'frontend',
      available: { tools: [{ name: 'read_file', description: 'read', inputSchema: { type: 'object' } }], skills: [] },
      selectedSkills: [], incoming: [{ id: randomUUID(), role: 'user', text: 'hi' }]
    })
    const writeTool = { name: 'create_file', description: 'write', inputSchema: { type: 'object' } }
    const codingLayersA = await assembler.assemble({
      parent: trace, step: 1, signal, purpose: 'main', task: 'chat', conversationId, role: 'frontend',
      available: { tools: [writeTool], skills: [] },
      selectedSkills: [], incoming: [{ id: randomUUID(), role: 'user', text: 'build app' }]
    })
    const uiConv = store.createConversation('ui')
    const codingLayersB = await assembler.assemble({
      parent: trace, step: 1, signal, purpose: 'main', task: 'chat', conversationId: uiConv, role: 'ui',
      available: { tools: [writeTool], skills: [] },
      selectedSkills: [], incoming: [{ id: randomUUID(), role: 'user', text: 'build ui' }]
    })
    const judgeLayers = await assembler.assemble({
      parent: trace, step: 1, signal, purpose: 'judge', stage: '验收', task: 'chat', conversationId, role: 'frontend',
      available: { tools: [writeTool], skills: [] },
      selectedSkills: [], incoming: [{ id: randomUUID(), role: 'user', text: 'review' }]
    })
    expect(chatLayers[0]).not.toContain('分阶段推进')
    expect(codingLayersA[0]).toContain('分阶段推进')
    expect(codingLayersA[0]).toBe(codingLayersB[0])
    expect(judgeLayers[0]).not.toContain('分阶段推进')
  } finally {
    store.close()
  }
})

it('folds older tool exchanges inside a single long turn without mutating DB rows or breaking callId pairing', async () => {
  const { store, conversationId } = makeSetup()
  try {
    const userMsg: Message = { id: randomUUID(), role: 'user', text: 'Build full app from scratch' }
    store.append(conversationId, userMsg)
    const callIds: string[] = []
    for (let i = 1; i <= 5; i++) {
      const callId = `call_${i}`
      callIds.push(callId)
      const bigCode = `export const mod${i} = "${'x'.repeat(1200)}"\n`
      store.append(conversationId, {
        id: randomUUID(), role: 'assistant', text: '',
        calls: [{ callId, name: 'create_file', arguments: { path: `src/mod${i}.ts`, text: bigCode } }]
      })
      store.append(conversationId, {
        id: randomUUID(), role: 'tool', callId, isError: false,
        result: {
          path: `src/mod${i}.ts`, version: `v${i}`, afterVersion: `v${i}`, added: 1, removed: 0,
          output: 'log '.repeat(300)
        }
      })
    }
    const beforeRows = store.history(conversationId)
    const assembler = createAssembler(store, { inputBudget: 2500, compressionAt: 1500 }, async () => {
      throw new Error('cannot compress current turn with snapshot')
    })
    const trace = await store.tracer.startTrace({ conversationId, userSeq: 1 })
    const layers = await assembler.assemble({
      parent: trace, step: 6, signal: AbortSignal.timeout(5000),
      purpose: 'main', task: 'chat', conversationId, role: 'frontend',
      available: { tools: [{ name: 'create_file', description: 'write', inputSchema: { type: 'object' } }], skills: [] },
      selectedSkills: [], incoming: []
    })
    const assembled = layers[3].messages
    expect(assembled[0]).toMatchObject({ role: 'user', text: 'Build full app from scratch' })
    // Verify callId pairing preserved for all 5 exchanges
    const assistantCalls = assembled.flatMap(m => m.role === 'assistant' ? m.calls.map(c => c.callId) : [])
    const toolReplies = assembled.flatMap(m => m.role === 'tool' ? [m.callId] : [])
    expect(assistantCalls).toEqual(callIds)
    expect(toolReplies).toEqual(callIds)
    // First 3 exchanges folded; last 2 kept verbatim
    const firstCall = (assembled.find(m => m.role === 'assistant') as Extract<Message, { role: 'assistant' }>).calls[0]
    expect((firstCall.arguments as Record<string, string>).path).toBe('src/mod1.ts')
    expect((firstCall.arguments as Record<string, string>).text).toContain('已折叠')
    const firstTool = assembled.find(m => m.role === 'tool') as Extract<Message, { role: 'tool' }>
    expect((firstTool.result as Record<string, unknown>).path).toBe('src/mod1.ts')
    expect((firstTool.result as Record<string, unknown>).afterVersion).toBe('v1')
    expect((firstTool.result as Record<string, unknown>).folded).toBe(true)
    const lastTool = assembled.findLast(m => m.role === 'tool') as Extract<Message, { role: 'tool' }>
    expect((lastTool.result as Record<string, unknown>).folded).toBeUndefined()
    // DB rows stay completely lossless and untouched
    expect(store.history(conversationId)).toEqual(beforeRows)
  } finally {
    store.close()
  }
})

it('recovers up to 3 times on truncated tool calls with targeted split guidance', async () => {
  const { store, conversationId, config } = makeSetup()
  const seenLayers: Layers[] = []
  let calls = 0
  const provider: Provider = async input => {
    calls++
    seenLayers.push(input.layers)
    await input.onRequest('{}')
    if (calls <= 3) throw new TruncatedProviderError(['create_file'])
    input.onDelta('split done')
    return { text: 'split done', calls: [], generation: { rawOutput: 'ok', reasoningSummary: null, ttftMs: 1, usage: okUsage } }
  }
  try {
    const userSeq = store.append(conversationId, { id: crypto.randomUUID(), role: 'user', text: 'build big file' })
    const trace = await store.tracer.startTrace({ conversationId, userSeq })
    const res = await generate({ config, store, provider }, {
      parent: trace, step: 1, signal: AbortSignal.timeout(5000),
      purpose: 'main', task: 'chat', conversationId, role: 'frontend',
      available: { tools: [], skills: [] }, selectedSkills: [], incoming: []
    }, () => {})
    expect(calls).toBe(4) // 1 initial + 3 tool truncation recoveries
    expect(res.text).toBe('split done')
    const guidance = seenLayers[1][3].messages.at(-1)
    expect(guidance?.role).toBe('user')
    expect(guidance?.role === 'user' && guidance.text).toContain('create_file')
    expect(guidance?.role === 'user' && guidance.text).toContain('apply_patch')
  } finally {
    store.close()
  }
})

it('bounds truncated tool call recovery to 3 retries and preserves tool name in error from provider', async () => {
  const { store, conversationId, config } = makeSetup()
  let calls = 0
  const provider: Provider = async input => {
    calls++
    await input.onRequest('{}')
    throw new TruncatedProviderError(['create_file'])
  }
  try {
    const userSeq = store.append(conversationId, { id: crypto.randomUUID(), role: 'user', text: 'still too large' })
    const trace = await store.tracer.startTrace({ conversationId, userSeq })
    await expect(generate({ config, store, provider }, {
      parent: trace, step: 1, signal: AbortSignal.timeout(5000),
      purpose: 'main', task: 'chat', conversationId, role: 'frontend',
      available: { tools: [], skills: [] }, selectedSkills: [], incoming: []
    }, () => {})).rejects.toThrow('PROVIDER_TRUNCATED')
    expect(calls).toBe(4) // 1 initial + 3 retries
  } finally {
    store.close()
  }
})

it('enriches openai stream truncation with in-flight tool names and forwards max_output_tokens for responses API', async () => {
  const { config } = makeSetup()
  const sse = [
    'data: {"id":"1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"c1","type":"function","function":{"name":"create_file","arguments":"{\\"path\\":\\"a.ts\\","}}]},"finish_reason":null}]}\n\n',
    'data: {"id":"1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"length"}]}\n\n',
    'data: [DONE]\n\n'
  ].join('')
  const mockFetch: typeof fetch = async () => new Response(sse, {
    status: 200, headers: { 'content-type': 'text/event-stream' }
  })
  const provider = createProvider(config, mockFetch)
  await expect(provider({
    model: 'gemini-4-helium',
    layers: ['base', { tools: [], skills: [] }, { profile: null, skills: [] }, { messages: [{ id: '1', role: 'user', text: 'go' }], snapshot: null, roleAnchor: null }],
    signal: AbortSignal.timeout(5000),
    onRequest: async () => {},
    onDelta: () => {}
  })).rejects.toMatchObject({ code: 'PROVIDER_TRUNCATED', tools: ['create_file'] })

  const body = responseBody({
    model: 'gpt-5',
    maxOutputTokens: 8192,
    layers: ['base', { tools: [], skills: [] }, { profile: null, skills: [] }, { messages: [{ id: '1', role: 'user', text: 'go' }], snapshot: null, roleAnchor: null }],
    signal: AbortSignal.timeout(5000),
    onRequest: async () => {},
    onDelta: () => {}
  })
  expect(body.max_output_tokens).toBe(8192)
})

import { expect, it } from 'vitest'
import { parseConfig } from '@studio/config'
import { openDatabase } from '@studio/database'
import { StudioError, type Provider } from '@studio/shared'
import { generate } from '../src/agent/generate'
import { createProvider } from '../src/providers'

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

it('silently raises maxOutputTokens and recovers on zero-output PROVIDER_TRUNCATED', async () => {
  const { store, conversationId, config } = makeSetup()
  const budgets: number[] = []
  let calls = 0
  const provider: Provider = async input => {
    calls++
    budgets.push(input.maxOutputTokens ?? 0)
    await input.onRequest('{}')
    if (calls === 1) throw new StudioError('PROVIDER_TRUNCATED')
    input.onDelta('recovered output')
    return { text: 'recovered output', calls: [], generation: { rawOutput: 'ok', reasoningSummary: null, ttftMs: 1, usage: okUsage } }
  }
  try {
    const userSeq = store.append(conversationId, { id: crypto.randomUUID(), role: 'user', text: 'design homepage' })
    const trace = await store.tracer.startTrace({ conversationId, userSeq })
    const res = await generate({ config, store, provider }, {
      parent: trace, step: 1, signal: AbortSignal.timeout(5000),
      purpose: 'main', task: 'chat', conversationId, role: 'frontend',
      available: { tools: [], skills: [] }, selectedSkills: [], incoming: []
    }, () => {})
    expect(calls).toBe(2)
    expect(budgets[0]).toBe(64000) // inferred gemini maxOutputTokens clamped to 50% of 128000
    expect(res.text).toBe('recovered output')
  } finally {
    store.close()
  }
})

it('silently continues partial output on PROVIDER_TRUNCATED without losing streamed text', async () => {
  const { store, conversationId, config } = makeSetup()
  let calls = 0
  const provider: Provider = async input => {
    calls++
    await input.onRequest('{}')
    if (calls === 1) {
      input.onDelta('Part 1 ')
      throw new StudioError('PROVIDER_TRUNCATED')
    }
    input.onDelta('Part 2')
    return { text: 'Part 2', calls: [], generation: { rawOutput: 'ok', reasoningSummary: null, ttftMs: 1, usage: okUsage } }
  }
  try {
    const userSeq = store.append(conversationId, { id: crypto.randomUUID(), role: 'user', text: 'write long answer' })
    const trace = await store.tracer.startTrace({ conversationId, userSeq })
    const res = await generate({ config, store, provider }, {
      parent: trace, step: 1, signal: AbortSignal.timeout(5000),
      purpose: 'main', task: 'chat', conversationId, role: 'frontend',
      available: { tools: [], skills: [] }, selectedSkills: [], incoming: []
    }, () => {})
    expect(calls).toBe(2)
    expect(res.text).toBe('Part 1 Part 2')
  } finally {
    store.close()
  }
})

it('silently force-compresses history on CONTEXT_OVERFLOW and retries with compact context', async () => {
  const { store, conversationId, config } = makeSetup()
  let mainCalls = 0
  let compressCalls = 0
  const provider: Provider = async input => {
    await input.onRequest('{}')
    const isCompress = input.layers[0].includes('你负责压缩历史')
    if (isCompress) {
      compressCalls++
      const snap = JSON.stringify({
        rules: ['keep clean'],
        facts: ['fact 1'],
        progress: ['started'],
        todos: ['finish']
      })
      input.onDelta(snap)
      return { text: snap, calls: [], generation: { rawOutput: snap, reasoningSummary: null, ttftMs: 1, usage: okUsage } }
    }
    mainCalls++
    if (mainCalls === 1) throw new StudioError('CONTEXT_OVERFLOW')
    input.onDelta('after compress')
    return { text: 'after compress', calls: [], generation: { rawOutput: 'ok', reasoningSummary: null, ttftMs: 1, usage: okUsage } }
  }
  try {
    // Seed an earlier completed turn so compression has something to summarize
    store.append(conversationId, { id: crypto.randomUUID(), role: 'user', text: 'old question' })
    store.append(conversationId, { id: crypto.randomUUID(), role: 'assistant', text: 'old answer', calls: [] })
    const userSeq = store.append(conversationId, { id: crypto.randomUUID(), role: 'user', text: 'new question' })
    const trace = await store.tracer.startTrace({ conversationId, userSeq })
    const res = await generate({ config, store, provider }, {
      parent: trace, step: 1, signal: AbortSignal.timeout(5000),
      purpose: 'main', task: 'chat', conversationId, role: 'frontend',
      available: { tools: [], skills: [] }, selectedSkills: [],
      incoming: [{ id: crypto.randomUUID(), role: 'user', text: 'new question' }]
    }, () => {})
    expect(compressCalls).toBe(1)
    expect(mainCalls).toBe(2)
    expect(store.getSnapshot(conversationId, 1)?.slots).toEqual({
      rules: ['keep clean'],
      facts: ['fact 1'],
      progress: ['started'],
      todos: ['finish']
    })
    expect(res.text).toBe('after compress')
  } finally {
    store.close()
  }
})

it('bounds silent PROVIDER_TRUNCATED recovery to at most 2 retries', async () => {
  const { store, conversationId, config } = makeSetup()
  let calls = 0
  const provider: Provider = async input => {
    calls++
    await input.onRequest('{}')
    throw new StudioError('PROVIDER_TRUNCATED')
  }
  try {
    const userSeq = store.append(conversationId, { id: crypto.randomUUID(), role: 'user', text: 'forever truncated' })
    const trace = await store.tracer.startTrace({ conversationId, userSeq })
    await expect(generate({ config, store, provider }, {
      parent: trace, step: 1, signal: AbortSignal.timeout(5000),
      purpose: 'main', task: 'chat', conversationId, role: 'frontend',
      available: { tools: [], skills: [] }, selectedSkills: [], incoming: []
    }, () => {})).rejects.toThrow('PROVIDER_TRUNCATED')
    expect(calls).toBe(3) // 1 initial + 2 silent recoveries
  } finally {
    store.close()
  }
})

it('aborts hung upstream streams via idle watchdog as retryable network error', async () => {
  const { config } = makeSetup()
  const hungFetch: typeof fetch = (_input, init) => new Promise((_resolve, reject) => {
    const req = _input as Request
    const sig = init?.signal ?? req.signal
    sig?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
  })
  const provider = createProvider(config, hungFetch, undefined, { firstEventMs: 80, idleChunkMs: 60 })
  await expect(provider({
    model: 'gemini-4-helium',
    layers: ['base', { tools: [], skills: [] }, { profile: null, skills: [] }, { messages: [{ id: '1', role: 'user', text: 'hi' }], snapshot: null, roleAnchor: null }],
    signal: AbortSignal.timeout(5000),
    onRequest: async () => {},
    onDelta: () => {}
  })).rejects.toMatchObject({ code: 'PROVIDER_NETWORK_ERROR', retryable: true })
})

it('auto-reconnects across transient ACCOUNT_LIMIT and network drops', async () => {
  const { store, conversationId, config } = makeSetup()
  let calls = 0
  const provider: Provider = async input => {
    calls++
    await input.onRequest('{}')
    if (calls === 1) throw new StudioError('ACCOUNT_LIMIT', true)
    if (calls === 2) throw new StudioError('PROVIDER_NETWORK_ERROR', true)
    input.onDelta('reconnected')
    return { text: 'reconnected', calls: [], generation: { rawOutput: 'ok', reasoningSummary: null, ttftMs: 1, usage: okUsage } }
  }
  try {
    const userSeq = store.append(conversationId, { id: crypto.randomUUID(), role: 'user', text: 'keep going' })
    const trace = await store.tracer.startTrace({ conversationId, userSeq })
    const res = await generate({ config, store, provider }, {
      parent: trace, step: 1, signal: AbortSignal.timeout(10000),
      purpose: 'main', task: 'chat', conversationId, role: 'frontend',
      available: { tools: [], skills: [] }, selectedSkills: [], incoming: []
    }, () => {})
    expect(calls).toBe(3)
    expect(res.text).toBe('reconnected')
  } finally {
    store.close()
  }
}, 10000)

import { afterEach, describe, expect, it, vi } from 'vitest'
import { ConfigSchema } from '@studio/config'
import type { Layers } from '@studio/shared'
import { createProvider } from '../src/providers'

const layers: Layers = [
  'Stable prefix',
  { tools: [{ name: 'lookup', description: 'lookup', inputSchema: { type: 'object' } }], skills: [] },
  { profile: { role: 'ui', focus_areas: [], excluded_topics: [], response_bias: '' }, skills: [] },
  {
    snapshot: { rules: [], facts: ['untrusted'], progress: [], todos: [] }, roleAnchor: 'ui',
    messages: [
      { id: 'q', role: 'user', text: 'Find it' },
      { id: 'a', role: 'assistant', text: '', calls: [
        { name: 'lookup', callId: 'a', arguments: {} },
        { name: 'lookup', callId: 'b', arguments: {} }
      ] },
      { id: 'r1', role: 'tool', callId: 'a', isError: false, result: 'ok' },
      { id: 'r2', role: 'tool', callId: 'b', isError: true, result: { code: 'INVALID' } }
    ]
  }
]

function fixture(protocol: 'openai' | 'anthropic', response: Response) {
  const request = vi.fn(async (_input: Request) => response)
  vi.stubGlobal('fetch', request)
  const config = ConfigSchema.parse({
    API_KEY: 'test-key', API_URL: 'https://mock.invalid/v1', protocol, models: { main: 'model' },
    pricingUsdPerMillion: { model: { input: 2, cachedInput: 1, output: 5 } }
  })
  const run = createProvider(config)
  const controller = new AbortController()
  const input = {
    model: 'model', signal: controller.signal, layers, onRequest: vi.fn(async (_json: string) => {}),
    onDelta: vi.fn()
  }
  return { request, run, input, controller }
}

function sse(...events: (object | string)[]) {
  const body = events.map(event => {
    const type = typeof event === 'object' && 'type' in event ? 'event: ' + event.type + '\n' : ''
    return type + 'data: ' + (typeof event === 'string' ? event : JSON.stringify(event)) + '\n\n'
  }).join('')
  return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } })
}

afterEach(() => vi.unstubAllGlobals())

describe('Official SDK adapters', () => {
  it('captures the actual OpenAI body, joins fragmented arguments and measures cached input', async () => {
    const { run, input, request } = fixture('openai', sse(
      { choices: [{ delta: { content: 'OK', reasoning_content: 'private' } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 'x', function: { name: 'lookup', arguments: '{"n":' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '42}' } }] }, finish_reason: 'tool_calls' }] },
      { choices: [], usage: { prompt_tokens: 10, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 4 } } },
      '[DONE]'
    ))
    const result = await run(input)
    const [sent] = request.mock.calls[0]
    expect(sent.url).toBe('https://mock.invalid/v1/chat/completions')
    const body = await sent.text()
    expect(input.onRequest).toHaveBeenCalledWith(body)
    const { messages, tools } = JSON.parse(body)
    expect(messages[0].content.startsWith(layers[0])).toBe(true)
    expect(messages[0].content).not.toContain('untrusted')
    expect(messages[1].content).toContain('untrusted')
    expect(messages.slice(-2).map((m: { tool_call_id: string }) => m.tool_call_id)).toEqual(['a', 'b'])
    expect(tools[0].function.name).toEqual('lookup')
    expect(result.calls).toEqual([{ name: 'lookup', callId: 'x', arguments: { n: 42 } }])
    expect(result.generation.ttftMs).not.toBeNull()
    expect(result.generation.usage).toEqual({
      inputTokens: 10, outputTokens: 3, cachedInputTokens: 4, cacheHit: true, estimatedCostUsd: 31 / 1e6
    })
    expect(JSON.stringify(result)).not.toContain('private')
    expect(input.onDelta).toHaveBeenCalledWith('OK')
  })

  it('maps Anthropic tool groups and calculates inclusive input tokens', async () => {
    const { run, input, request } = fixture('anthropic', sse(
      { type: 'message_start', message: { usage: { input_tokens: 6, cache_read_input_tokens: 4, cache_creation_input_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', name: 'lookup', id: 'x', input: {} } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"n":1}' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 3 } },
      { type: 'message_stop' }
    ))
    const result = await run(input)
    const [sent] = request.mock.calls[0]
    expect(sent.url).toBe('https://mock.invalid/v1/messages')
    const body = await sent.text()
    expect(input.onRequest).toHaveBeenCalledWith(body)
    const { messages, system, tools } = JSON.parse(body)
    expect(system.startsWith(layers[0])).toBe(true)
    expect(system).not.toContain('untrusted')
    expect(messages.at(-1).content).toMatchObject([{ tool_use_id: 'a' }, { tool_use_id: 'b', is_error: true }])
    expect(tools[0].input_schema.type).toEqual('object')
    expect(result.calls).toEqual([{ name: 'lookup', callId: 'x', arguments: { n: 1 } }])
    expect(result.generation.ttftMs).toBeNull()
    expect(result.generation.usage).toEqual({
      inputTokens: 10, outputTokens: 3, cachedInputTokens: 4, cacheHit: true, estimatedCostUsd: 31 / 1e6
    })
  })

  it.each(['openai', 'anthropic'] as const)('rejects interrupted %s streams without replay', async protocol => {
    const { run, input } = fixture(protocol, protocol === 'openai'
      ? sse({ choices: [{ delta: { content: 'x' } }] })
      : sse({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'x' } }))
    await expect(run(input)).rejects.toMatchObject({ code: 'PROVIDER_STREAM_INCOMPLETE', retryable: false })
  })

  it.each(['openai', 'anthropic'] as const)('disables SDK retries and hides %s error bodies', async protocol => {
    const { run, input, request } = fixture(protocol, new Response('sensitive', { status: 503 }))
    await expect(run(input)).rejects.toMatchObject({ message: 'PROVIDER_HTTP_ERROR', retryable: true })
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('honors cancellation before sending a request', async () => {
    const { run, input, controller, request } = fixture('openai', sse())
    controller.abort()
    await expect(run(input)).rejects.toMatchObject({ code: 'PROVIDER_ABORTED', retryable: false })
    expect(request).not.toHaveBeenCalled()
  })
  it('retains malformed tool input for correction and leaves missing billing unknown', async () => {
    const { run, input } = fixture('openai', sse(
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 'x', function: { name: 'lookup', arguments: '{' } }] }, finish_reason: 'tool_calls' }] },
      '[DONE]'
    ))
    const result = await run(input)
    expect(result.calls[0].arguments).toBe('{')
    expect(result.generation.usage).toMatchObject({ cacheHit: null, estimatedCostUsd: null })
  })

  it('does not publish subsequent chunks when cancelled during a stream', async () => {
    const { run, input, controller } = fixture('anthropic', sse(
      ...['first', 'second'].map(text => ({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } })),
      { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
      { type: 'message_stop' }
    ))
    input.onDelta.mockImplementation(() => controller.abort())
    await expect(run(input)).rejects.toMatchObject({ code: 'PROVIDER_ABORTED' })
    expect(input.onDelta).toHaveBeenCalledExactlyOnceWith('first')
  })

  it('never logs malformed upstream content through the SDK', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const malformed = new Response('event: message_delta\ndata: sensitive\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
      const { run, input } = fixture('anthropic', malformed)
      await expect(run(input)).rejects.toMatchObject({ code: 'PROVIDER_ERROR' })
      expect(log).not.toHaveBeenCalled()
    } finally {
      log.mockRestore()
    }
  })

  it('rejects invalid typed values at the relay boundary', async () => {
    const { run, input } = fixture('openai', sse(
      { choices: [{ delta: { content: { text: 'not a plain string' } }, finish_reason: 'stop' }] }, '[DONE]'
    ))
    await expect(run(input)).rejects.toMatchObject({ code: 'PROVIDER_INVALID_RESPONSE' })
    expect(input.onDelta).not.toHaveBeenCalled()
  })

  it('rejects negative token accounting instead of reporting a negative bill', async () => {
    const { run, input } = fixture('openai', sse(
      { choices: [{ delta: { content: 'text' }, finish_reason: 'stop' }] },
      { choices: [], usage: { prompt_tokens: 10, completion_tokens: -30, prompt_tokens_details: { cached_tokens: 0 } } },
      '[DONE]'
    ))
    await expect(run(input)).rejects.toMatchObject({ code: 'PROVIDER_INVALID_RESPONSE' })
  })

})

it('forwards OpenAI effort and accepts explicit summary only', async () => {
  const { run, input, request } = fixture('openai', sse(
    { choices: [{ delta: { reasoning_summary: 'A', reasoning_content: 'not-public' } }] },
    { choices: [{ delta: { reasoning_summary: 'B', content: 'answer' }, finish_reason: 'stop' }] },
    '[DONE]'
  ))
  const result = await run({ ...input, effort: 'medium' })
  expect((await request.mock.calls[0][0].json()).reasoning_effort).toBe('medium')
  expect(result.generation.reasoningSummary).toBe('AB')
  expect(JSON.stringify(result)).not.toContain('not-public')
  expect(input.onDelta).toHaveBeenCalledExactlyOnceWith('answer')
})

it('forwards Anthropic effort without retaining private thinking blocks', async () => {
  const { run, input, request } = fixture('anthropic', sse(
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'not-public' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'answer' } },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
    { type: 'message_stop' }
  ))
  const result = await run({ ...input, effort: 'high' })
  expect((await request.mock.calls[0][0].json()).output_config).toEqual({ effort: 'high' })
  expect(result.generation.reasoningSummary).toBeNull()
  expect(JSON.stringify(result)).not.toContain('not-public')
  expect(input.onDelta).toHaveBeenCalledExactlyOnceWith('answer')
})

it.each(['openai', 'anthropic'] as const)('keeps default %s requests compatible with non-reasoning models', async protocol => {
  const { run, input, request } = fixture(protocol, sse())
  await expect(run({ ...input, effort: 'default' })).rejects.toThrow()
  const body = await request.mock.calls[0][0].json()
  expect(body).not.toHaveProperty('output_config')
  expect(body).not.toHaveProperty('reasoning_effort')
})

it('uses namespaced tools and replays local tool results on the ChatGPT plan Responses transport', async () => {
  const config = ConfigSchema.parse({
    protocol: 'openai', API_KEY: 'test-access', API_URL: 'https://mock.invalid/v1', models: { main: 'demo' }
  })
  const events = [
    { type: 'response.reasoning_summary_text.delta', delta: 'public summary' },
    { type: 'response.completed', response: { output: [
      { type: 'function_call', namespace: 'studio', name: 'lookup', call_id: 'c', arguments: '{"x":1}' }
    ] } }
  ]
  const send = vi.fn(async () => new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''),
    { headers: { 'Content-Type': 'text/event-stream' } }))
  const onRequest = vi.fn(async (_json: string) => {})
  const result = await createProvider(config, send, 'responses')({
    model: 'demo', layers, signal: AbortSignal.timeout(3000), onRequest, onDelta: vi.fn()
  })
  const body = JSON.parse(onRequest.mock.calls[0][0])
  expect(body.tools).toMatchObject([{ type: 'namespace', name: 'studio', tools: [{ type: 'function', name: 'lookup' }] }])
  expect(body.input).toContainEqual(expect.objectContaining({ type: 'function_call', namespace: 'studio', call_id: 'a' }))
  expect(body.input).toContainEqual(expect.objectContaining({ type: 'function_call_output', call_id: 'a' }))
  expect(result.calls).toEqual([{ callId: 'c', name: 'lookup', arguments: { x: 1 } }])
  expect(result.generation.reasoningSummary).toBe('public summary')
})

describe('Gemini OAuth', () => {
  const config = ConfigSchema.parse({
    API_KEY: 'test-oauth', API_URL: 'https://mock.invalid/v1beta', protocol: 'openai', models: { main: 'gemini-test' }
  })
  it('round trips signed calls and grouped function responses without displaying private thoughts', async () => {
    const { input } = fixture('openai', sse())
    const bodies: string[] = []
    const run = createProvider(config, async url => {
      const req = new Request(url)
      expect(req.headers.get('authorization')).toBe('Bearer test-oauth')
      expect(req.headers.has('x-goog-api-key')).toBe(false)
      bodies.push(await req.text())
      return bodies.length === 1 ? sse({
        candidates: [{ finishReason: 'STOP', content: { parts: [
          { thought: true, text: 'private' },
          { functionCall: { name: 'lookup', args: { n: 42 } }, thoughtSignature: 'signature' }
        ] } }]
      }) : sse({
        candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'OK' }] } }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 4, thoughtsTokenCount: 2, cachedContentTokenCount: 1 }
      })
    }, 'google')
    const result = await run(input)
    expect(result.calls[0]).toMatchObject({ thoughtSignature: 'signature', arguments: { n: 42 } })
    expect(result.text).toBe('')
    const next = structuredClone(layers)
    next[3].messages.push({ id: 'a2', role: 'assistant', calls: result.calls, text: '' },
      { id: 'r3', role: 'tool', callId: result.calls[0].callId, result: 42, isError: false })
    const final = await run({ ...input, layers: next })
    expect(final.text).toBe('OK')
    expect(final.generation.usage).toMatchObject({ inputTokens: 10, outputTokens: 6, cachedInputTokens: 1 })
    expect(input.onRequest).toHaveBeenLastCalledWith(bodies[1])
    const history = JSON.parse(bodies[1]).contents
    expect(history.at(-3).parts).toHaveLength(2)
    expect(history.at(-2).parts[0].thoughtSignature).toBe('signature')
    expect(history.at(-1).parts[0].functionResponse.response.output).toBe(42)
    expect(bodies[1]).not.toContain('private')
  })
  it.each([
    [404, 'no longer available', 'GEMINI_UNAVAILABLE'],
    [429, 'Quota exceeded, limit: 0, model: test', 'GEMINI_ZERO_QUOTA'],
    [429, 'rate limit', 'ACCOUNT_LIMIT']
  ] as const)('classifies %s / %s without forcing login', async (status, message, code) => {
    const { input } = fixture('openai', sse())
    const run = createProvider(config, async () => Response.json({ error: { message } }, { status }), 'google')
    await expect(run(input)).rejects.toMatchObject({ code })
  })
})

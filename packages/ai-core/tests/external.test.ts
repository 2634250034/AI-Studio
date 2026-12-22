import { afterEach, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { parseConfig } from '@studio/config'
import { createToolset } from '../src/agent/tools'
import { connectTools } from '../src/tools'
import { compileSchema } from '../src/tools/schema'

const base = {
  protocol: 'openai', models: { main: 'model' }, API_KEY: 'synthetic-key', API_URL: 'https://example.invalid'
}
const inputSchema = {
  type: 'object', additionalProperties: false, required: ['query'],
  properties: { query: { type: 'string', minLength: 1 } }
}
const outputSchema = {
  type: 'object', additionalProperties: false, required: ['total'],
  properties: { total: { type: 'integer', minimum: 0 } }
}
const endpoint = {
  name: 'demo', url: 'https://tools.invalid/search', enabled: true, timeoutMs: 1000,
  headers: { Authorization: 'Bearer fixture' }
}
const remote = { ...endpoint, transport: 'http' }
const http = { ...endpoint, method: 'POST', description: 'test', inputSchema, outputSchema }
const signal = () => new AbortController().signal
const config = (tools: unknown[], mcpServers: unknown[] = []) => parseConfig({ ...base, tools, mcpServers })
afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

it('does not contact disabled servers or register inactive tools', async () => {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  const registry = await connectTools(config([{ ...http, enabled: false }], [
    { ...remote, name: 'other', enabled: false }
  ]))
  expect(registry.tools).toEqual([])
  expect(fetch).not.toHaveBeenCalled()
  await registry.close()
})

it('keeps supported constraints in Zod and in the schema offered to the model', () => {
  const schema = compileSchema({
    type: 'object', additionalProperties: false, required: ['labels'],
    properties: {
      labels: { type: 'array', items: { type: 'string', enum: ['a', 'b'] }, minItems: 1, maxItems: 2 },
      emoji: { type: 'string', minLength: 1, maxLength: 1 }
    }
  }, true)
  expect(schema.safeParse({ labels: ['a'], emoji: '🌿' }).success).toBe(true)
  for (const bad of [{}, { labels: [] }, { labels: ['c'] }, { labels: ['a'], extra: 2 }]) {
    expect(schema.safeParse(bad).success).toBe(false)
  }
  expect(z.json().parse(z.toJSONSchema(schema, { io: 'input' }))).toMatchObject({
    properties: { labels: { items: { enum: ['a', 'b'] } }, emoji: { maxLength: 1 } }
  })
})

it.each([
  { $ref: 'https://untrusted.invalid/definition' },
  { ...inputSchema, $schema: 'custom' },
  { ...inputSchema, properties: { query: { type: 'string', pattern: '.*' } } },
  { ...inputSchema, additionalProperties: { type: 'boolean' } },
  { ...inputSchema, required: ['missing'] },
  { ...inputSchema, anyOf: [] },
  { ...inputSchema, properties: { query: { type: 'array', items: { type: 'object', unknown: true } } } }
])('rejects untrusted and unsupported schemas %#', async bad => {
  await expect(connectTools(config([{ ...http, inputSchema: bad }]))).rejects.toThrow('UNSUPPORTED_TOOL_SCHEMA')
})

it.each(['GET', 'POST'])('executes %s with a fixed destination, headers and no redirects', async method => {
  const fetch = vi.fn(async (_url: URL, _init: RequestInit) => Response.json({ total: 4 }))
  vi.stubGlobal('fetch', fetch)
  const registry = await connectTools(config([{ ...http, method }]))
  const [tool] = registry.tools
  expect(createToolset(registry.tools).index[0].name).toBe('demo')
  expect(tool.input.safeParse({ query: 'a', url: 'https://bad.invalid' }).success).toBe(false)
  expect(tool.output.safeParse({ total: -1 }).success).toBe(false)
  const arg = { query: 'a&b=c' }
  await expect(tool.execute(arg, signal())).resolves.toEqual({ total: 4 })
  const [url, init] = fetch.mock.calls[0]
  expect(url.origin + url.pathname).toBe(endpoint.url)
  expect(init.redirect).toBe('error')
  expect(new Headers(init.headers).get('authorization')).toBe(endpoint.headers.Authorization)
  if (method === 'POST') expect(JSON.parse(String(init.body))).toEqual(arg)
  else expect([...url.searchParams]).toEqual([['query', 'a&b=c']])
  await registry.close()
  await expect(tool.execute(arg, signal())).rejects.toThrow('TOOL_CANCELLED')
  expect(fetch).toHaveBeenCalledTimes(1)
})

it('bounds hanging HTTP requests with both tool timeout and caller cancellation', async () => {
  const fetch = vi.fn((_url: URL, _init: RequestInit) => new Promise<Response>(() => {}))
  vi.stubGlobal('fetch', fetch)
  const registry = await connectTools(config([{ ...http, timeoutMs: 30 }]))
  const [tool] = registry.tools
  await expect(tool.execute({}, signal())).rejects.toThrow('TOOL_TIMEOUT')
  const controller = new AbortController()
  const pending = tool.execute({}, controller.signal)
  controller.abort()
  await expect(pending).rejects.toThrow('TOOL_CANCELLED')
  expect(fetch.mock.calls.every(([, init]) => init.signal?.aborted)).toBe(true)
  await registry.close()
})

function mockMcp(options: { cycle?: boolean; missing?: boolean; error?: boolean; stall?: boolean } = {}) {
  const methods: string[] = []
  const fetch = vi.fn(async (url: URL, init: RequestInit) => {
    expect(String(url)).toBe(endpoint.url)
    expect(init.redirect).toBe('error')
    expect(new Headers(init.headers).get('authorization')).toBe(endpoint.headers.Authorization)
    if (init.method !== 'POST') {
      methods.push(String(init.method))
      return new Response(null, { status: 405 })
    }
    const { method, id, params } = JSON.parse(String(init.body))
    methods.push(method)
    const rpc = (result: unknown) => Response.json({ id, jsonrpc: '2.0', result }, {
      headers: { 'mcp-session-id': 'test-session' }
    })
    if (method === 'initialize') return rpc({
      protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '1' }
    })
    if (method === 'tools/list') return rpc({
      tools: [{ name: params.cursor ? 'second' : 'first', inputSchema, outputSchema: options.missing ? undefined : outputSchema }],
      nextCursor: !params.cursor || options.cycle ? 'page2' : undefined
    })
    if (method === 'tools/call') {
      if (options.error) throw new Error('private remote details')
      if (options.stall) return new Promise<Response>((_, reject) => {
        init.signal?.addEventListener('abort', () => reject(new Error('aborted')))
      })
      return rpc({ content: [], structuredContent: { total: params.name === 'first' ? 1 : 2 } })
    }
    return new Response(null, { status: 202 })
  })
  vi.stubGlobal('fetch', fetch)
  return methods
}

it('discovers paginated MCP tools, calls the original name and closes the session once', async () => {
  const methods = mockMcp()
  const registry = await connectTools(config([], [remote]))
  expect(registry.tools.map(t => t.name)).toEqual(['demo__first', 'demo__second'])
  await expect(registry.tools[0].execute({ query: 'x' }, signal())).resolves.toEqual({ total: 1 })
  await registry.close()
  await registry.close()
  expect(methods.filter(m => m === 'DELETE')).toHaveLength(1)
  expect(methods).not.toContain('notifications/cancelled')
})

it('can fill missing MCP contracts from the local config and hides disconnect details', async () => {
  mockMcp({ missing: true, error: true })
  const registry = await connectTools(config([], [
    { ...remote, outputSchemas: { first: outputSchema, second: outputSchema } }
  ]))
  await expect(registry.tools[1].execute({ query: 'a' }, signal())).rejects.toThrow(/^EXTERNAL_TOOL_ERROR$/)
  await registry.close()
})

it.each([
  { missing: true, reason: 'MISSING_OUTPUT_SCHEMA' },
  { cycle: true, reason: 'MCP_PAGINATION_CYCLE' },
  { duplicate: true, reason: 'DUPLICATE_TOOL' }
])('closes sessions on invalid discovery %#', async options => {
  const methods = mockMcp({ missing: 'missing' in options, cycle: 'cycle' in options })
  const tools = 'duplicate' in options ? [{ ...http, name: 'demo__second' }] : []
  await expect(connectTools(config(tools, [remote]))).rejects.toThrow(options.reason)
  expect(methods).toContain('DELETE')
})

it('uses real stdio without inheriting arbitrary secrets or interpreting args as shell', async () => {
  vi.stubEnv('PRIVATE_STUDIO_TEST', 'hidden-value')
  const source = `
    const input = require('node:readline').createInterface({ input: process.stdin })
    input.on('line', line => {
      const { method, id, params } = JSON.parse(line)
      if (id === undefined) return
      let result
      if (method === 'initialize') result = {
        protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' }
      }
      if (method === 'tools/list') result = {
        tools: [{ name: 'test', inputSchema: { type: 'object' } }]
      }
      if (method === 'tools/call') result = { content: [{ type: 'text', text: JSON.stringify({
        total: process.env.PRIVATE_STUDIO_TEST === undefined && process.env.ALLOWED === 'yes' && process.argv[1] === '$HOME' ? 5 : -1
      }) }] }
      console.log(JSON.stringify({ id, jsonrpc:'2.0', result }))
    })
  `
  const registry = await connectTools(config([], [{
    name: 'local', enabled: true, transport: 'stdio', timeoutMs: 3000, command: process.execPath,
    args: ['-e', source, '$HOME'], env: { ALLOWED: 'yes' }, outputSchemas: { test: outputSchema }
  }]))
  try {
    await expect(registry.tools[0].execute({}, signal())).resolves.toEqual({ total: 5 })
  } finally {
    await registry.close()
  }
})

it('cancels a stalled MCP invocation and closes its session', async () => {
  const methods = mockMcp({ stall: true })
  const registry = await connectTools(config([], [remote]))
  const controller = new AbortController()
  const pending = registry.tools[0].execute({ query: 'x' }, controller.signal)
  await vi.waitFor(() => expect(methods).toContain('tools/call'))
  controller.abort()
  await expect(pending).rejects.toThrow('TOOL_CANCELLED')
  await vi.waitFor(() => expect(methods).toContain('notifications/cancelled'))
  await registry.close()
  expect(methods).toContain('DELETE')
})

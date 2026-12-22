import assert from 'node:assert/strict'
import Fastify from 'fastify'
import { parseConfig } from '@studio/config'
import type { Fact, Role, Trace } from '@studio/shared'
import { createConfiguredServer } from '../src'

const mock = Fastify({ forceCloseConnections: true })
const calls: string[] = []
const inputSchema = { type: 'object', properties: {}, additionalProperties: false }
const outputSchema = {
  type: 'object', additionalProperties: false, required: ['value'], properties: { value: { type: 'integer' } }
}
mock.post('/counter', () => {
  calls.push('http')
  return { value: 3 }
})
mock.get('/mcp', (_req, reply) => reply.code(405).send())
mock.delete('/mcp', (_req, reply) => {
  calls.push('close')
  return reply.code(204).send()
})
mock.post('/mcp', (req, reply) => {
  const { id, method, params } = req.body as { id: number; method: string; params: { protocolVersion: string } }
  const send = (result: unknown) => reply.header('Mcp-Session-Id', 'demo').send({ id, result, jsonrpc: '2.0' })
  if (method === 'initialize') return send({
    capabilities: { tools: {} }, serverInfo: { name: 'demo', version: '1' }, protocolVersion: params.protocolVersion
  })
  if (method === 'tools/list') return send({ tools: [{ name: 'value', inputSchema, outputSchema }] })
  if (method === 'tools/call') {
    calls.push('mcp')
    return send({ content: [], structuredContent: { value: 4 } })
  }
  return reply.code(202).send()
})

const roles: Role[] = ['frontend', 'ui', 'backend']
const facts: Fact[] = [
  { id: 'f1', text: '周五上线', source: '周五上线', target_roles: roles },
  { id: 'f2', text: '前端接入', source: '前端接入', target_roles: ['frontend'] },
  { id: 'f3', text: '交付图标', source: '交付图标', target_roles: ['frontend', 'ui'] },
  { id: 'f4', text: '整理慢查询', source: '整理慢查询', target_roles: ['backend'] }
]
const rawMinutes = facts.map(f => f.source).join('。')
let generations = 0
mock.post('/v1/chat/completions', (req, reply) => {
  const { messages, tools } = req.body as {
    messages: { content: string; role: string }[]
    tools?: { function: { name: string } }[]
  }
  const last = messages.at(-1)!
  function frame(delta: object, finish_reason = 'stop') {
    const event = JSON.stringify({ choices: [{ delta, finish_reason }] })
    return reply.type('text/event-stream').send('data: ' + event + '\n\ndata: [DONE]\n\n')
  }
  if (tools) {
    if (last.role === 'tool') {
      assert.deepEqual(messages.slice(-2).map(m => JSON.parse(m.content).value), [3, 4])
      return frame({ content: '3 + 4 = 7' })
    }
    return frame({ tool_calls: tools.map((tool, index) => ({
      index, type: 'function', id: 'call' + index, function: { name: tool.function.name, arguments: '{}' }
    })) }, 'tool_calls')
  }
  generations++
  const input = JSON.parse(last.content)
  if (input.rawMinutes) return frame({ content: JSON.stringify({ facts }) })
  const actions = input.facts.map((f: Fact) => ({ text: f.text, factIds: [f.id] }))
  return frame({ content: JSON.stringify({ actions, decisions: [], dependencies: [] }) })
})

const url = await mock.listen({ host: '127.0.0.1', port: 0 })
const config = parseConfig({
  protocol: 'openai', API_KEY: 'local-test-only', API_URL: url + '/v1', models: { main: 'fixture' },
  trace: { enabled: true, logLevel: 'silent' },
  tools: [{ name: 'counter', description: 'test', method: 'POST', url: url + '/counter',
    enabled: true, timeoutMs: 2000, inputSchema, outputSchema }],
  mcpServers: [{ name: 'remote', transport: 'http', enabled: true, timeoutMs: 3000, url: url + '/mcp' }]
})
try {
  const app = await createConfiguredServer({ fixture: true, config, database: ':memory:' })
  try {
    const post = (path: string, payload?: object) => app.inject({ method: 'POST', url: '/api/' + path, payload })
    const { conversationId } = (await post('conversations', { role: 'ui', mode: 'workflow' })).json()
    const chat = await post('chat', { conversationId, text: '计算' })
    assert.match(chat.body, /3 \+ 4 = 7/)
    const created = await post('meetings', { title: '例会', rawMinutes })
    assert.equal(created.statusCode, 201, created.body)
    const { id } = created.json().meeting
    for (const role of [...roles, 'frontend'] as const) {
      const response = await post('meetings/' + id + '/summaries/' + role)
      assert.equal(response.statusCode, 200, response.body)
      const { summary, traceId, source } = response.json()
      const trace: Trace = (await app.inject('/api/traces/' + traceId)).json()
      assert.equal(trace.status, 'succeeded')
      assert.equal(trace.spans.some(s => s.kind === 'ToolCall'), false)
      assert.deepEqual(summary.actions.map((a: { text: string }) => a.text),
        facts.filter(f => f.target_roles.includes(role)).map(f => f.text))
      console.log(role, source, summary.actions.map((item: {text: string}) => item.text).join('、'))
    }
    assert.equal(generations, 4)
  } finally { await app.close() }
  assert.deepEqual(calls, ['http', 'mcp', 'close'])
  console.log('HTTP and MCP calls, session cleanup, role filtering and cache verified.')
} finally { await mock.close() }

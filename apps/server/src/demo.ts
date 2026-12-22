import Fastify from 'fastify'
import { z } from 'zod'
import { parseConfig } from '@studio/config'
import type { Trace, Tool } from '@studio/shared'
import { createServer } from './index'

// The local endpoint chooses its next action from the actual tool feedback.
const mock = Fastify()
const bodies: string[] = []
mock.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
  bodies.push(String(body))
  done(null, JSON.parse(String(body)))
})
mock.post('/v1/chat/completions', async (req, reply) => {
  const messages = (req.body as { messages: {role: string; content: string}[] }).messages
  const last = messages.at(-1)!
  const first = last.role === 'user'
  const result = first ? null : JSON.parse(last.content)
  const call = first || result?.code === 'INVALID_TOOL_INPUT'
  const delta = call ? { tool_calls: [{
    index: 0, id: first ? 'invalid' : 'fixed', type: 'function',
    function: { name: 'double', arguments: JSON.stringify({ n: first ? 'six' : 6 }) }
  }] } : { content: '结果是 ' + result }
  const frames = [
    { choices: [{ delta, finish_reason: call ? 'tool_calls' : 'stop' }] },
    { choices: [], usage: { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 0 } } }
  ]
  return reply.type('text/event-stream').send(frames.map(x => 'data: ' + JSON.stringify(x) + '\n\n').join('') + 'data: [DONE]\n\n')
})

const double: Tool = {
  name: 'double', description: '将整数乘二', input: z.strictObject({ n: z.int() }), output: z.int(),
  async execute(input) { return z.object({ n: z.int() }).parse(input).n * 2 }
}
const endpoint = await mock.listen({ host: '127.0.0.1', port: 0 })
const config = parseConfig({
  protocol: 'openai', API_URL: endpoint + '/v1', API_KEY: 'offline-demo-credential',
  models: { main: 'local-demo' }, trace: { enabled: true, logLevel: 'silent' }
})
const app = createServer({ fixture: true, config, database: ':memory:', tools: [double] })
try {
  const url = await app.listen({ host: '127.0.0.1', port: 0 })
  const post = (path: string, body: unknown) => fetch(url + path, {
    method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' }
  })
  const { conversationId } = await (await post('/api/conversations', { mode: 'workflow', role: 'frontend' })).json()
  const events = await (await post('/api/chat', { conversationId, text: '请用工具将 6 乘二。' })).text()
  const id = (await (await fetch(url + '/api/conversations/' + conversationId)).json()).traces[0].traceId
  const trace: Trace = await (await fetch(url + '/api/traces/' + id)).json()
  const requests = trace.spans.flatMap(s => s.kind === 'PromptAssembly' ? [s.data?.requestJson] : [])
  if (trace.status !== 'succeeded' || !events.includes('结果是 12') || bodies.length !== 3 ||
      JSON.stringify(requests) !== JSON.stringify(bodies)) throw new Error('DEMO_MISMATCH')
  console.log(JSON.stringify({ source: 'offline', events: events.split('\n').filter(line => line.startsWith('data: '))
    .map(line => JSON.parse(line.slice(6))), trace }, null, 2))
} finally {
  await app.close()
  await mock.close()
}

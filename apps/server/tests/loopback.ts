import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import Fastify from 'fastify'
import { parseConfig } from '@studio/config'
import type { Trace } from '@studio/shared'
import { createServer } from '../src'

let sent = ''
let disconnected = false
const mock = Fastify({ forceCloseConnections: true })
mock.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
  sent = String(body)
  done(null, JSON.parse(sent))
})
mock.post('/v1/messages', async (_req, reply) => {
  const frames = [
    { type: 'message_start', message: { usage: { input_tokens: 12, output_tokens: 0 } } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '[收到] Token 用量与代码 {' } },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } },
    { type: 'message_stop' }
  ]
  reply.hijack()
  reply.raw.writeHead(200, { 'Content-Type': 'text/event-stream' })
  for (const frame of frames) {
    reply.raw.write('event: ' + frame.type + '\ndata: ' + JSON.stringify(frame) + '\n\n')
    if (sent.includes('disconnect') && frame.type === 'content_block_delta') {
      reply.raw.on('close', () => { disconnected = true })
      return
    }
  }
  reply.raw.end()
})

const endpoint = await mock.listen({ host: '127.0.0.1', port: 0 })
const config = parseConfig({
  protocol: 'anthropic', API_URL: endpoint, API_KEY: 'local-fake-credential', models: { main: 'test' },
  trace: { enabled: true, logLevel: 'silent' }, agent: { timeoutMs: 5000, maxSteps: 2 }
})
const server = createServer({ fixture: true, config, database: ':memory:' })
try {
  const url = await server.listen({ host: '127.0.0.1', port: 0 })
  const post = (path: string, body: unknown, signal?: AbortSignal) => fetch(url + path, {
    method: 'POST', body: JSON.stringify(body), signal, headers: { 'content-type': 'application/json' }
  })
  const { conversationId } = await (await post('/api/conversations', { mode: 'workflow', role: 'ui' })).json()
  const latest = async (): Promise<Trace> => {
    const { traces } = await (await fetch(url + '/api/conversations/' + conversationId)).json()
    return (await fetch(url + '/api/traces/' + traces[0].traceId)).json()
  }
  const success = await (await post('/api/chat', { conversationId, text: 'hi' })).text()
  assert.match(success, /收到/)
  const prompt = (await latest()).spans.find(s => s.kind === 'PromptAssembly')
  assert.equal(prompt?.data?.requestJson, sent)
  const controller = new AbortController()
  const pending = await post('/api/chat', { conversationId, text: 'disconnect' }, controller.signal)
  const reader = pending.body!.pipeThrough(new TextDecoderStream()).getReader()
  let body = ''
  while (!body.includes('收到')) {
    const part = await reader.read()
    assert(!part.done)
    body += part.value
  }
  assert.equal((await post('/api/chat', { conversationId, text: 'busy' })).status, 409)
  controller.abort()
  for (let i = 0; i < 100 && (!disconnected || (await latest()).status === 'running'); i++) await sleep(20)
  const cancelled = await latest()
  assert.equal(cancelled.status, 'cancelled')
  assert(cancelled.spans.every(s => s.status !== 'running'))
  const saved = await (await fetch(url + '/api/conversations/' + conversationId)).json()
  assert.equal(saved.messages.at(-1).message.partial, true)
  assert.equal(saved.messages.at(-1).message.text, '[收到] Token 用量与代码 {')
  assert(disconnected, 'upstream connection still open')
  console.log('Anthropic loopback: exact body, streamed text, busy rejection, disconnect and cancellation passed')
} finally {
  server.server.closeAllConnections()
  await server.close()
  await mock.close()
}

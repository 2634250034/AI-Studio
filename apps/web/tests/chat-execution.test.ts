import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { it, expect } from 'vitest'
import type { Trace } from '@studio/shared'
import { advance, traceExecution, type Execution } from '../src/features/chat/execution'
import { ExecutionSteps } from '../src/features/chat/ExecutionSteps'
import { contextReading } from '../src/features/chat/ContextMeter'
import { readChatStream } from '../src/features/chat/stream'

const request = {
  traceId: 't', seq: 4, type: 'review.requested', callId: 'c', requestId: 'r', source: 'mcp',
  name: 'demo__status', arguments: { text: '<script>unsafe</script>' }
} as const

function render(info: Execution) {
  return renderToStaticMarkup(createElement(QueryClientProvider, { client: new QueryClient() },
    createElement(ExecutionSteps, { traceId: 't', live: info })))
}

it('shows an escaped actionable approval, tied to a single request and isolated from unrelated decisions', () => {
  const pending = advance({ steps: [] }, request)
  const html = render(pending)
  expect(html).toContain('MCP · demo__status')
  expect(html).toContain('仅允许本次')
  expect(html).not.toContain('<script>')
  const deny = { traceId: 't', seq: 5, type: 'review.resolved', approved: false } as const
  expect(advance(pending, { ...deny, requestId: 'wrong' })).toBe(pending)
  const decided = advance(pending, { ...deny, requestId: request.requestId })
  expect(render(decided)).not.toContain('仅允许本次')
  expect(render(decided)).toContain('已拒绝')
})

it('parses and merges real-time model, skill, approval, tool and summary events', async () => {
  const events = [
    { type: 'trace.start' },
    { type: 'context.updated', used: 1450, limit: 8192, model: 'Demo' },
    { type: 'skill.activated', name: 'plan' },
    request,
    { type: 'review.resolved', requestId: 'r', approved: true },
    { type: 'tool.start', source: 'mcp', callId: 'c', name: 'demo__status' },
    { type: 'tool.end', source: 'mcp', callId: 'c', name: 'demo__status', isError: false },
    { type: 'tool.end', source: 'http', callId: 'c2', name: 'failed', isError: true },
    { type: 'reasoning.summary', text: '已整理数据' },
    { type: 'trace.end' }
  ]
  const stream = events.map((event, i) =>
    'data: ' + JSON.stringify({ ...event, traceId: 't', seq: i + 1 }) + '\n\n').join('')
  let current: Execution = { steps: [] }
  await readChatStream(new Response(stream).body!, event => { current = advance(current, event) })
  expect(current.context).toEqual({ used: 1450, limit: 8192, model: 'Demo' })
  expect(current.steps.map(step => step.text)).toEqual([
    'Demo', 'Skill · plan', '本次调用已允许', 'MCP · demo__status', 'HTTP · failed', '推理摘要'
  ])
  expect(current.steps.at(-2)).toMatchObject({ failed: true })
  expect(current.steps.at(-1)?.detail).toEqual('已整理数据')
  expect(current.review).toBeUndefined()
})

it('replays only public summaries, authorized labels and statuses from a stored trace', () => {
  const trace = { spans: [
    { kind: 'PromptAssembly', data: { context: { used: 20, limit: 90 } } },
    { kind: 'SkillActivation', data: { name: 'tags', injectedContent: 'private' } },
    { kind: 'LLMGeneration', data: { model: 'Demo', effort: 'high', reasoningSummary: '已核验', rawOutput: 'private' } },
    { kind: 'ToolCall', status: 'failed', data: { name: 'test', source: 'mcp', decision: 'rejected', rawResult: 'private' } },
    { kind: 'ToolCall', status: 'succeeded', data: null, omitted: 'disabled' }
  ] } as unknown as Trace
  const info = traceExecution(trace)
  expect(info.context?.used).toBe(20)
  expect(JSON.stringify(info)).not.toContain('private')
  expect(info.steps.map(step => step.detail)).toContain('已拒绝')
  expect(info.steps.map(step => step.detail)).toContain('已核验')
})

it('calibrates only the latest matching request in both stream and trace, excluding billed reasoning and earlier steps', async () => {
  const context = { used: 270, limit: 10000 }
  const main = { ...context, model: 'Demo', requestId: 'final' }
  const usage = { inputTokens: 148, outputTokens: 900, cachedInputTokens: 128 }
  const events = [
    { type: 'trace.start' },
    { type: 'context.updated', ...main, requestId: 'previous' },
    { type: 'usage.updated', requestId: 'previous', usage: { inputTokens: 80 } },
    { type: 'context.updated', ...main },
    { type: 'usage.updated', requestId: 'final', usage },
    { type: 'usage.updated', requestId: 'compress', usage: { inputTokens: 999 } },
    { type: 'trace.end' }
  ]
  let live: Execution = { steps: [] }
  const stream = events.map((event, i) =>
    'data: ' + JSON.stringify({ ...event, traceId: 't', seq: i + 1 }) + '\n\n').join('')
  await readChatStream(new Response(stream).body!, event => { live = advance(live, event) })
  const trace = { spans: [
    { kind: 'PromptAssembly', data: { ...main, context } },
    { kind: 'LLMGeneration', status: 'succeeded', data: { ...main, usage } },
    { kind: 'LLMGeneration', status: 'succeeded', data: { purpose: 'compressor', requestId: 'compress', usage: { inputTokens: 999 } } }
  ] } as unknown as Trace
  expect(live.context).toEqual({ ...main, inputTokens: 148 })
  expect(traceExecution(trace).context).toEqual(live.context)
  const model = { name: 'Demo', windowTokens: 10000, efforts: [] }
  expect(contextReading({ model, context: live.context }, 4, 1)).toMatchObject({ used: 153, input: 148 })
  expect(contextReading({ model, context }, 4, 1)).toMatchObject({ used: 275, input: 270 })
  expect(contextReading({ model }, 4, 0).used).toBe(4)
})

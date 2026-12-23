import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { DebugPanel } from '../src/features/debug'
import { Requests, Usage } from '../src/features/debug/TraceDetails'
import { expect, it } from 'vitest'
import type { Trace } from '@studio/shared'
import { cost, inspect, pretty, time } from '../src/features/debug/inspect'

function fixture(): Trace {
  return JSON.parse(readFileSync(new URL('../../../docs/02-demo.json', import.meta.url), 'utf8')).trace
}

it('accounts for all three real SDK attempts and preserves failed tool entries', () => {
  const trace = fixture()
  const { root, children, generations, prompts, input, output, tokens, firstTextMs, cost } = inspect(trace)
  expect(children.get(root!.spanId)).toHaveLength(8)
  expect(children.get(root!.spanId)?.filter(s => s.kind === 'ToolCall').map(s => s.status))
    .toEqual(['failed', 'succeeded'])
  expect(prompts.map(s => s.data!.requestId)).toEqual(generations.map(s => s.data!.requestId))
  expect(JSON.parse(prompts[2].data!.requestJson!).messages.at(-1).content).toBe('12')
  expect(firstTextMs).toBe(generations[2].data!.ttftMs)
  expect({ input, output, tokens, cost }).toEqual({ input: 300, output: 30, tokens: 330, cost: null })
})

it('does not invent totals for suppressed, incomplete or cached traces', () => {
  const trace = fixture()
  const { generations } = inspect(trace)
  for (const node of generations) node.data!.usage.estimatedCostUsd = 0.1
  expect(inspect(trace).cost).toBeCloseTo(0.3)
  generations[0].data!.usage.outputTokens = null
  expect(inspect(trace)).toMatchObject({ tokens: null, output: null, input: 300, cached: 0 })
  trace.spans = trace.spans.map(span => ({ ...span, omitted: 'disabled', data: null }))
  expect(inspect(trace)).toMatchObject({ tokens: null, firstTextMs: null, cost: null })
  trace.spans = trace.spans.slice(0, 1)
  expect(inspect(trace)).toMatchObject({ cost: null, tokens: null, prompts: [], generations: [] })
})

it('uses actual parent IDs even for interleaved steps and skips compressor TTFT', () => {
  const trace = fixture()
  const { generations, prompts } = inspect(trace)
  generations[0].data!.purpose = 'compressor'
  generations[0].data!.ttftMs = 14
  generations[1].data!.ttftMs = 0
  generations[0].parentSpanId = prompts[1].spanId
  const model = inspect(trace)
  expect(model.children.get(prompts[1].spanId)).toEqual([generations[0]])
  expect(model.firstTextMs).toBe(0)
})

it('formats zero and unavailable measurements distinctly without mutating requests', () => {
  expect(time(0)).toBe('0 ms')
  expect(time(1280)).toBe('1.28 s')
  expect(time(null)).toBe('未提供')
  expect(cost(null)).toBe('未提供')
  expect(cost(0)).toBe('$0.000000')
  expect(cost(1e-9)).toBe('< $0.000001')
  const raw = '{ "id": 2, "nested": ["a"] }'
  expect(JSON.parse(pretty(raw))).toEqual(JSON.parse(raw))
  expect(pretty('invalid')).toBe('invalid')
})

function renderPanel(trace?: Trace) {
  const client = new QueryClient()
  if (trace) client.setQueryData(['trace', trace.traceId], trace)
  const panel = createElement(DebugPanel, { traceId: trace?.traceId ?? null, onClose: () => {} })
  return renderToStaticMarkup(createElement(QueryClientProvider, { client }, panel))
}

it('renders a nested trace and the selected real request body as escaped text', () => {
  const trace = fixture()
  const html = renderPanel(trace)
  expect(html).toContain(trace.traceId)
  expect(html).toContain('失败')
  expect(html.match(/调用工具/g)).toHaveLength(2)
  const model = inspect(trace)
  const { prompts } = model
  prompts[1].data!.requestJson = '{"content":"<script>unsafe</script>"}'
  const requests = renderToStaticMarkup(createElement(Requests, {
    prompts, selected: prompts[1].spanId, onSelect: () => {}
  }))
  expect(requests).toContain('&lt;script&gt;unsafe&lt;/script&gt;')
  expect(requests).not.toContain('<script>')
  expect(prompts).toHaveLength(3)
  for (const [index, prompt] of prompts.entries()) {
    const selection = renderToStaticMarkup(createElement(Requests, { prompts, selected: prompt.spanId, onSelect: () => {} }))
    expect(selection).toContain('请求记录 · ' + (index + 1) + ' · 第 ' + prompt.step + ' 步')
    expect(selection).toContain(prompt.data!.requestId)
    expect(selection).not.toContain('<select')
  }
  const billing = renderToStaticMarkup(createElement(Usage, { model }))
  expect(billing).toContain('330')
  expect(billing).toContain('未提供')
})

it('shows explicit guidance for empty, shared, cached and suppressed traces', () => {
  expect(renderPanel()).toContain('尚未选择运行记录')
  const trace = fixture()
  const root = inspect(trace).root!
  trace.spans = [root]
  root.data!.result = 'cache'
  expect(renderPanel(trace)).toContain('命中已保存的总结')
  root.data!.result = 'shared'
  root.data!.sharedTraceId = 'another-trace'
  expect(renderPanel(trace)).toContain('查看原始生成')
  trace.spans = [{ ...root, data: null, omitted: 'disabled' }]
  expect(renderPanel(trace)).toContain('详细追踪已关闭')
})

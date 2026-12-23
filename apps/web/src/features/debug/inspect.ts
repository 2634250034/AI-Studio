import type { Span, Trace, Usage } from '@studio/shared'

type Generation = Extract<Span, { kind: 'LLMGeneration' }>

export const unavailable = '未提供'

function sum(items: Generation[], key: Exclude<keyof Usage, 'cacheHit'>) {
  if (!items.length) return null
  let total = 0
  for (const item of items) {
    const value = item.data?.usage?.[key]
    if (value == null) return null
    total += value
  }
  return total
}

export function inspect(trace: Trace) {
  const children = new Map<string | null, Span[]>()
  for (const span of trace.spans) {
    const list = children.get(span.parentSpanId) ?? []
    list.push(span)
    children.set(span.parentSpanId, list)
  }
  const root = trace.spans.find(span => span.kind === 'AgentRun')
  const prompts = trace.spans.filter(span => span.kind === 'PromptAssembly')
  const generations = trace.spans.filter(span => span.kind === 'LLMGeneration')
  const firstText = generations.find(span => span.data?.purpose !== 'compressor' && span.data?.ttftMs != null)
  const input = sum(generations, 'inputTokens')
  const output = sum(generations, 'outputTokens')
  return {
    root, children, prompts, generations, input, output,
    firstTextMs: firstText?.data?.ttftMs ?? null,
    tokens: input === null || output === null ? null : input + output,
    cost: sum(generations, 'estimatedCostUsd'),
    cached: sum(generations, 'cachedInputTokens')
  }
}

export type Inspection = ReturnType<typeof inspect>

export function time(ms: number | null) {
  if (ms === null) return unavailable
  return ms < 1000 ? ms + ' ms' : (ms / 1000).toFixed(2) + ' s'
}

export function cost(usd: number | null) {
  if (usd === null) return unavailable
  if (usd > 0 && usd < 0.000001) return '< $0.000001'
  return '$' + usd.toFixed(6)
}

export function pretty(text: string) {
  try {
    return JSON.stringify(JSON.parse(text), null, 2)
  } catch {
    return text
  }
}

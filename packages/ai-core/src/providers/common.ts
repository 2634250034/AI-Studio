import { z } from 'zod'
import type { RuntimeConfig } from '@studio/config'
import { StudioError, type Json, type Layers, type Provider, type Usage } from '@studio/shared'

export type Input = Parameters<Provider>[0] & {
  onActivity?: (kind: 'thought' | 'chunk') => void
  onToolDraft?: (name: string) => void
}

export class TruncatedProviderError extends StudioError {
  constructor(readonly tools: string[]) {
    super('PROVIDER_TRUNCATED')
  }
}

const tokens = z.int().nonnegative()
export const generationSchema = z.object({
  calls: z.array(z.object({
    thoughtSignature: z.string().optional(), callId: z.string().min(1), name: z.string().min(1), arguments: z.json()
  })),
  stop: z.string(),
  inputTokens: tokens.nullable(),
  outputTokens: tokens.nullable(),
  cached: tokens.nullable(),
  created: tokens.optional(),
  reasoningSummary: z.string().optional()
}).refine(({ cached, inputTokens }) => cached === null || inputTokens === null || cached <= inputTokens)

export type Generation = z.infer<typeof generationSchema>

export function context([base, index, dynamic, history]: Layers) {
  const system = [
    base,
    JSON.stringify({ tools: index.tools.map(t => t.name), skills: index.skills }),
    JSON.stringify(dynamic)
  ].join('\n\n')
  const messages = [...history.messages]
  if (history.snapshot) {
    const text = JSON.stringify({ snapshot: history.snapshot, roleAnchor: history.roleAnchor })
    messages.unshift({ id: 'snapshot', role: 'user', text })
  }
  return { system, messages }
}

export function toolSchema(value: Json) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.type !== 'object') {
    throw new StudioError('INVALID_TOOL_SCHEMA')
  }
  return { ...value, type: 'object' as const }
}

export function parseArguments(raw: string): Json {
  try {
    return JSON.parse(raw)
  } catch {
    // Preserve malformed input so the tool validator can report a field error.
    return raw
  }
}

export function measure(
  { inputTokens, outputTokens, cached, created }: Generation,
  price: RuntimeConfig['pricingUsdPerMillion'][string] | undefined
): Usage {
  let estimatedCostUsd: number | null = null
  if (price && !created && inputTokens !== null && outputTokens !== null &&
      cached !== null && (cached === 0 || price.cachedInput !== undefined)) {
    estimatedCostUsd = ((inputTokens - cached) * price.input + cached * (price.cachedInput ?? 0)
      + outputTokens * price.output) / 1e6
  }
  return {
    inputTokens, outputTokens, cachedInputTokens: cached,
    cacheHit: cached === null ? null : cached > 0, estimatedCostUsd
  }
}

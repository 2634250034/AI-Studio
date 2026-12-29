import { z } from 'zod'
import { ApiPreset, defaultModelLimits, StudioError } from '@studio/shared'

// Credentials for a preset are only sent to that vendor's fixed API origin.
export const endpoints = {
  openai: 'https://api.openai.com/v1',
  claude: 'https://api.anthropic.com',
  gemini: 'https://generativelanguage.googleapis.com/v1beta/openai',
  deepseek: 'https://api.deepseek.com'
}

export interface DiscoveredLimits {
  windowTokens: number
  maxOutputTokens: number
}

const positiveInt = z.number().int().positive().max(100_000_000)
const rawModel = z.object({
  id: z.string(),
  context_length: positiveInt.optional(),
  context_window: positiveInt.optional(),
  max_context_tokens: positiveInt.optional(),
  inputTokenLimit: positiveInt.optional(),
  max_output_tokens: positiveInt.optional(),
  max_completion_tokens: positiveInt.optional(),
  outputTokenLimit: positiveInt.optional(),
  top_provider: z.object({
    context_length: positiveInt.optional(),
    max_completion_tokens: positiveInt.optional()
  }).optional()
})

function extractLimits(entry: z.infer<typeof rawModel>, id: string): DiscoveredLimits {
  const fallback = defaultModelLimits(id)
  const windowTokens = entry.context_length
    ?? entry.context_window
    ?? entry.max_context_tokens
    ?? entry.inputTokenLimit
    ?? entry.top_provider?.context_length
    ?? fallback.windowTokens
  const rawMaxOutput = entry.max_output_tokens
    ?? entry.max_completion_tokens
    ?? entry.outputTokenLimit
    ?? entry.top_provider?.max_completion_tokens
    ?? fallback.maxOutputTokens
  const maxOutputTokens = Math.min(rawMaxOutput, Math.max(1024, Math.floor(windowTokens * 0.5)))
  return { windowTokens, maxOutputTokens }
}

export const discovery = z.strictObject({ preset: ApiPreset, key: z.string().min(8).max(4096).optional(), id: z.uuid().optional() })
export async function discoverWithLimits(preset: ApiPreset, key: string, send: typeof fetch) {
  const claude = preset === 'claude'
  const headers = new Headers()
  if (claude) {
    headers.set('x-api-key', key)
    headers.set('anthropic-version', '2023-06-01')
  } else headers.set('Authorization', 'Bearer ' + key)
  try {
    const result = await send(endpoints[preset] + (claude ? '/v1/models' : '/models'), {
      headers, redirect: 'error', signal: AbortSignal.timeout(12000)
    })
    if (!result.ok) throw new Error()
    const list = z.object({ data: z.array(rawModel) }).parse(await result.json())
    const models: string[] = []
    const limits: Record<string, DiscoveredLimits> = {}
    for (const entry of list.data) {
      const id = entry.id.replace(/^models\//, '')
      if (!/^[a-zA-Z0-9_.:/-]{1,128}$/.test(id)) continue
      if (preset === 'gemini' && !id.startsWith('gemini-')) continue
      if (id.includes(key)) continue
      models.push(id)
      limits[id] = extractLimits(entry, id)
      if (models.length >= 300) break
    }
    return { models, limits }
  } catch { throw new StudioError('MODEL_LIST_FAILED') }
}

export async function discover(preset: ApiPreset, key: string, send: typeof fetch) {
  return (await discoverWithLimits(preset, key, send)).models
}

import { z } from 'zod'
import { ApiPreset, StudioError } from '@studio/shared'

// Credentials for a preset are only sent to that vendor's fixed API origin.
export const endpoints = {
  openai: 'https://api.openai.com/v1',
  claude: 'https://api.anthropic.com',
  gemini: 'https://generativelanguage.googleapis.com/v1beta/openai',
  deepseek: 'https://api.deepseek.com'
}

export const discovery = z.strictObject({ preset: ApiPreset, key: z.string().min(8).max(4096).optional(), id: z.uuid().optional() })
export async function discover(preset: ApiPreset, key: string, send: typeof fetch) {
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
    const list = z.object({ data: z.array(z.object({ id: z.string() })) }).parse(await result.json())
    return list.data.map(m => m.id.replace(/^models\//, '')).filter(id => /^[a-zA-Z0-9_.:/-]{1,128}$/.test(id)
      && (preset !== 'gemini' || id.startsWith('gemini-')) && !id.includes(key)).slice(0, 300)
  } catch { throw new StudioError('MODEL_LIST_FAILED') }
}

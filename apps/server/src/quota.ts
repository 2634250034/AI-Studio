import type { RuntimeConfig } from '@studio/config'
import type { Quota, Store } from '@studio/shared'

type Source = NonNullable<RuntimeConfig['quota']['provider']>

async function balance(source: Source): Promise<Quota['provider']> {
  const { unit, headers, url, field, timeoutMs } = source
  try {
    const response = await fetch(url, {
      headers, signal: AbortSignal.timeout(timeoutMs), redirect: 'error'
    })
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error()
    }
    let value: unknown = await response.json()
    for (const key of field.split('.')) {
      if (!value || typeof value !== 'object' || !Object.hasOwn(value, key)) throw new Error()
      value = (value as Record<string, unknown>)[key]
    }
    if (typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value)) value = Number(value)
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error()
    return { status: 'available', remaining: value, unit }
  } catch {
    return { status: 'unavailable', remaining: null, unit }
  }
}

export function createQuotaReader(store: Store, { monthlyTokens: budget, provider }: RuntimeConfig['quota']) {
  let cached: { at: number; result: Promise<Quota['provider']> } | undefined
  return async (): Promise<Quota> => {
    const now = new Date()
    const start = new Date(now.getFullYear(), now.getMonth(), 1).getTime()
    const resetsAt = new Date(now.getFullYear(), now.getMonth() + 1, 1).getTime()
    const { used, unknown } = store.tokenUsage(start, resetsAt)
    if (provider && (!cached || now.getTime() - cached.at >= 30000)) {
      cached = { at: now.getTime(), result: balance(provider) }
    }
    return {
      local: { used, unknown, budget, remaining: budget === null ? null : Math.max(0, budget - used), resetsAt },
      provider: cached ? await cached.result : { status: 'unconfigured', remaining: null, unit: '' },
      asOf: cached?.at ?? now.getTime()
    }
  }
}

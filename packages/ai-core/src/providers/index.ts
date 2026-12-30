import type { RuntimeConfig } from '@studio/config'
import { StudioError, type Provider } from '@studio/shared'
import { anthropic } from './anthropic'
import { gemini } from './gemini'
import { openai } from './openai'
import { responses } from './responses'
import { generationSchema, measure, redactTraceBody, resolveAttachments, TruncatedProviderError } from './common'

const FIRST_EVENT_TIMEOUT_MS = 90_000
const IDLE_CHUNK_TIMEOUT_MS = 45_000

export interface ProviderTimeouts {
  firstEventMs?: number
  idleChunkMs?: number
}

export function createProvider(
  config: RuntimeConfig,
  send: typeof fetch = fetch,
  mode?: 'responses' | 'google',
  timeouts?: ProviderTimeouts
): Provider {
  const firstEventMs = timeouts?.firstEventMs ?? FIRST_EVENT_TIMEOUT_MS
  const idleChunkMs = timeouts?.idleChunkMs ?? IDLE_CHUNK_TIMEOUT_MS
  const generate = mode === 'google' ? gemini : mode === 'responses' ? responses : config.protocol === 'openai' ? openai : anthropic
  return async input => {
    if (config.personalOnly) throw new StudioError('SYSTEM_MODEL_REQUIRED')
    const { signal, model, onRequest, onDelta } = input
    let startedAt = 0
    let ttftMs: number | null = null
    let text = ''
    let failure: StudioError | undefined
    let stalled = false
    const toolDrafts = new Set<string>()
    const watchdogController = new AbortController()
    let watchdogTimer: ReturnType<typeof setTimeout> | undefined
    const armWatchdog = (ms: number) => {
      if (watchdogTimer) clearTimeout(watchdogTimer)
      watchdogTimer = setTimeout(() => {
        stalled = true
        watchdogController.abort(new StudioError('PROVIDER_NETWORK_ERROR', true))
      }, ms)
      watchdogTimer.unref?.()
    }
    const clearWatchdog = () => {
      if (watchdogTimer) { clearTimeout(watchdogTimer); watchdogTimer = undefined }
    }
    const combinedSignal = AbortSignal.any([signal, watchdogController.signal])

    const transport: typeof fetch = async (url, init) => {
      const request = new Request(url, { ...init, redirect: 'error' })
      try {
        await onRequest(redactTraceBody(await request.clone().text()))
      } catch {
        failure = new StudioError('REQUEST_CAPTURE_FAILED')
        throw failure
      }
      signal.throwIfAborted()
      startedAt = performance.now()
      armWatchdog(firstEventMs)
      try {
        const response = await send(request)
        armWatchdog(idleChunkMs)
        if (!response.ok) {
          clearWatchdog()
          const transient = [408, 429, 500, 502, 503, 504].includes(response.status)
          const bodyText = response.status === 400 || response.status === 413 || (mode === 'google' && response.status === 429)
            ? await response.clone().text().catch(() => '') : ''
          const overflow = (response.status === 400 || response.status === 413) &&
            /context[_\s-]?length|maximum context|too many tokens|prompt is too long|exceeds.*token.*limit|input token count.*exceed/i.test(bodyText)
          failure = overflow ? new StudioError('CONTEXT_OVERFLOW')
            : mode === 'google' && response.status === 404 ? new StudioError('GEMINI_UNAVAILABLE')
            : mode === 'google' && response.status === 429 && /limit:\s*0\b/i.test(bodyText)
              ? new StudioError('GEMINI_ZERO_QUOTA')
            : mode && response.status === 429 ? new StudioError('ACCOUNT_LIMIT', true)
            : mode && response.status === 401 ? new StudioError('ACCOUNT_UNAUTHORIZED')
            : mode && response.status === 403 ? new StudioError('ACCOUNT_FORBIDDEN')
            : new StudioError('PROVIDER_HTTP_ERROR', transient)
        }
        return response
      } catch {
        clearWatchdog()
        failure = new StudioError('PROVIDER_NETWORK_ERROR', true)
        throw failure
      }
    }
    function onActivity() {
      armWatchdog(idleChunkMs)
    }
    function onToolDraft(name: string) {
      if (name) toolDrafts.add(name)
    }
    function emit(delta: string) {
      signal.throwIfAborted()
      if (typeof delta !== 'string') throw new StudioError('PROVIDER_INVALID_RESPONSE')
      if (!delta) return
      armWatchdog(idleChunkMs)
      ttftMs ??= Math.round(performance.now() - startedAt)
      text += delta
      onDelta(delta)
    }

    try {
      signal.throwIfAborted()
      const resolvedAttachments = await resolveAttachments(input.layers, input.resolveAttachment)
      const result = await generate(config, { ...input, signal: combinedSignal, onDelta: emit, onActivity, onToolDraft, resolvedAttachments }, transport)
      clearWatchdog()
      signal.throwIfAborted()
      if (!generationSchema.safeParse(result).success) throw new StudioError('PROVIDER_INVALID_RESPONSE')
      const { calls, stop } = result
      if ((!calls.length && !text) || new Set(calls.map(c => c.callId)).size !== calls.length) {
        throw new StudioError('PROVIDER_INVALID_RESPONSE')
      }
      const usage = measure(result, config.pricingUsdPerMillion[model])
      // Persist only public output. Combining deltas also allows cross-chunk redaction.
      const rawOutput = { text, calls: calls.map(c => ({ ...c })), stop, usage: { ...usage } }
      return { text, calls, generation: { rawOutput, reasoningSummary: result.reasoningSummary || null, ttftMs, usage } }
    } catch (error) {
      clearWatchdog()
      if (signal.aborted) throw new StudioError('PROVIDER_ABORTED')
      if (stalled) throw new StudioError('PROVIDER_NETWORK_ERROR', true)
      if (failure) throw failure
      if (error instanceof StudioError) {
        if (error.code === 'PROVIDER_TRUNCATED' && toolDrafts.size && !(error instanceof TruncatedProviderError)) {
          throw new TruncatedProviderError([...toolDrafts])
        }
        throw error
      }
      throw new StudioError('PROVIDER_ERROR')
    }
  }
}

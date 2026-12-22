import { randomUUID } from 'node:crypto'
import type { RuntimeConfig } from '@studio/config'
import { StudioError, type AssemblyInput, type Provider, type RunInput, type Snapshot,
  type SpanData, type SpanHandle, type Store } from '@studio/shared'
import { createAssembler, parseSnapshot } from '../context/assembler'
import { failure, interruptible } from './control'

export interface ModelDependencies {
  config: RuntimeConfig
  store: Store
  provider: Provider
}

export async function generate(
  { config, store, provider }: ModelDependencies, input: AssemblyInput, emit: RunInput['emit']
) {
  const { tracer } = store
  let compressionAttempted = false
  const assembler = createAssembler(store, config.context, async (request) => {
    if (compressionAttempted) throw new StudioError('COMPRESSION_ALREADY_ATTEMPTED')
    compressionAttempted = true
    const result = await invoke(request)
    if (!result.snapshot) throw new StudioError('INVALID_SNAPSHOT')
    return result.snapshot
  })

  async function invoke(request: AssemblyInput) {
    const { step, purpose, parent, signal } = request
    const { traceId } = parent
    const model = config.models[purpose] ?? config.models.main
    const compressing = request.task === 'compress'
    for (let attempt = 1; ; attempt++) {
      signal.throwIfAborted()
      const ref = { requestId: randomUUID(), purpose, model, attempt }
      const prompt = await tracer.startSpan(parent, 'PromptAssembly', step, { ...ref, requestJson: null })
      let requestJson: string | null = null
      let generation: SpanHandle<'LLMGeneration'> | undefined
      let payload: SpanData['LLMGeneration'] = {
        ...ref, rawOutput: null, reasoningSummary: null, ttftMs: null,
        usage: { inputTokens: null, outputTokens: null, cachedInputTokens: null, cacheHit: null, estimatedCostUsd: null }
      }
      let partial = ''
      try {
        const layers = await assembler.assemble({ ...request, parent: prompt })
        const result = await interruptible(signal, () => provider({
          model, layers, signal,
          async onRequest(body) {
            signal.throwIfAborted()
            requestJson = body
            await prompt.finish({ status: 'succeeded' }, { ...ref, requestJson })
            generation = await tracer.startSpan(parent, 'LLMGeneration', step, payload)
          },
          onDelta(text) {
            if (signal.aborted) return
            partial += text
            if (!compressing) emit({ type: 'message.delta', traceId, text })
          }
        }))
        if (!generation) throw new StudioError('MISSING_REQUEST_CAPTURE')
        payload = { ...ref, ...result.generation }
        emit({ type: 'usage.updated', traceId, usage: payload.usage })
        let snapshot: Snapshot | undefined
        if (compressing) {
          if (result.calls.length) throw new StudioError('INVALID_SNAPSHOT')
          snapshot = parseSnapshot(result.text)
        }
        await generation.finish({ status: 'succeeded' }, payload)
        return { text: result.text, calls: result.calls, snapshot }
      } catch (error) {
        const outcome = failure(error, signal)
        if (generation) {
          await generation.finish(outcome, { ...payload, rawOutput: payload.rawOutput ?? (partial || null) })
        } else {
          await prompt.finish(outcome, { ...ref, requestJson })
        }
        signal.throwIfAborted()
        if (attempt > 1 || partial || !(error instanceof StudioError && error.retryable)) throw error
      }
    }
  }
  return invoke(input)
}

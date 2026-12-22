import { randomUUID } from 'node:crypto'
import type { RuntimeConfig } from '@studio/config'
import { StudioError, type AssemblyInput, type Effort, type Provider, type RunInput, type Snapshot,
  type SpanData, type SpanHandle, type Store } from '@studio/shared'
import { createAssembler, estimateTokens, parseSnapshot } from '../context/assembler'
import { failure, interruptible } from './control'
import type { SkillRegistry } from '../skills'

export interface ModelDependencies {
  config: RuntimeConfig
  store: Store
  provider: Provider
  skills?: SkillRegistry
}

export async function generate(
  { config, store, provider, skills }: ModelDependencies, input: AssemblyInput, emit: RunInput['emit'],
  selection?: { model: string; effort: Effort }
) {
  const { tracer } = store
  const selected = input.task === 'chat' ? selection : undefined
  const modelName = selected?.model ?? config.models[input.purpose] ?? config.models.main
  const compressor = config.models.compressor ?? config.models.main
  const windowFor = (model: string) =>
    config.modelOptions.find(item => item.name === model)?.windowTokens ?? config.context.windowTokens
  const limits = { ...config.context, windowTokens: windowFor(modelName) }
  const compressorWindow = windowFor(compressor)
  let compressionAttempted = false
  const assembler = createAssembler(store, limits, async (request) => {
    if (compressionAttempted) throw new StudioError('COMPRESSION_ALREADY_ATTEMPTED')
    compressionAttempted = true
    const result = await invoke(request)
    if (!result.snapshot) throw new StudioError('INVALID_SNAPSHOT')
    return result.snapshot
  }, skills, compressorWindow)

  async function invoke(request: AssemblyInput) {
    const { step, purpose, parent, signal } = request
    const { traceId } = parent
    const chat = request.task === 'chat'
    const compressing = request.task === 'compress'
    const model = compressing ? compressor : modelName
    const effort = chat && selected ? selected.effort : 'default'
    for (let attempt = 1; ; attempt++) {
      signal.throwIfAborted()
      const ref = { requestId: randomUUID(), purpose, model, attempt, effort }
      const prompt = await tracer.startSpan(parent, 'PromptAssembly', step, { ...ref, requestJson: null })
      let requestJson: string | null = null
      let context: SpanData['PromptAssembly']['context']
      let generation: SpanHandle<'LLMGeneration'> | undefined
      let payload: SpanData['LLMGeneration'] = {
        ...ref, rawOutput: null, reasoningSummary: null, ttftMs: null,
        usage: { inputTokens: null, outputTokens: null, cachedInputTokens: null, cacheHit: null, estimatedCostUsd: null }
      }
      let partial = ''
      try {
        const layers = await assembler.assemble({ ...request, parent: prompt })
        context = { used: estimateTokens(layers), limit: compressing ? compressorWindow : limits.windowTokens }
        if (chat) emit({ type: 'context.updated', traceId, model, ...context })
        for (const skill of layers[2].skills) {
          if (chat) emit({ type: 'skill.activated', traceId, name: skill.name })
          const activation = { name: skill.name, injectedContent: JSON.stringify(skill) }
          const span = await tracer.startSpan(prompt, 'SkillActivation', step, activation)
          await span.finish({ status: 'succeeded' }, activation)
        }
        const result = await interruptible(signal, () => provider({
          model, layers, signal, effort,
          async onRequest(body) {
            signal.throwIfAborted()
            requestJson = body
            await prompt.finish({ status: 'succeeded' }, { ...ref, requestJson, context })
            generation = await tracer.startSpan(parent, 'LLMGeneration', step, payload)
          },
          onDelta(text) {
            if (signal.aborted) return
            partial += text
            if (request.task === 'chat') emit({ type: 'message.delta', traceId, text })
          }
        }))
        if (!generation) throw new StudioError('MISSING_REQUEST_CAPTURE')
        payload = { ...ref, ...result.generation }
        if (chat && payload.reasoningSummary) emit({ type: 'reasoning.summary', traceId, text: payload.reasoningSummary })
        emit({ type: 'usage.updated', traceId, usage: payload.usage })
        if ((request.task === 'extract' || request.task === 'project') && result.calls.length) {
          throw new StudioError('TOOL_FORBIDDEN')
        }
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
          await prompt.finish(outcome, { ...ref, requestJson, context })
        }
        signal.throwIfAborted()
        if (attempt > 1 || partial || !(error instanceof StudioError && error.retryable)) throw error
      }
    }
  }
  return invoke(input)
}

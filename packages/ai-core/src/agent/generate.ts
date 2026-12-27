import { randomUUID } from 'node:crypto'
import { contextBudget, type RuntimeConfig } from '@studio/config'
import { StudioError, type AssemblyInput, type Effort, type Layers, type Provider, type RunInput, type Snapshot,
  type SpanData, type SpanHandle, type Store } from '@studio/shared'
import { createRedactor } from '../guardrails/redactor'
import { createCalibration, estimateTokens } from '../context/tokens'
import { createAssembler, parseSnapshot } from '../context/assembler'
import { failure, interruptible } from './control'
import type { SkillRegistry } from '../skills'

export interface ModelDependencies {
  config: RuntimeConfig
  store: Store
  provider: Provider
  skills?: SkillRegistry
  calibration?: ReturnType<typeof createCalibration>
}

export async function generate(
  { config, store, provider, skills, calibration }: ModelDependencies, input: AssemblyInput, emit: RunInput['emit'],
  selection?: { model: string; effort: Effort }
) {
  const { tracer } = store
  const selected = input.task === 'chat' ? selection : undefined
  const modelName = selected?.model ?? config.models[input.purpose] ?? config.models.main
  const compressor = config.models.compressor ?? config.models.main
  const limitsFor = (model: string) => {
    const option = config.modelOptions.find(item => item.name === model) ?? config.context
    return { ...config.context, windowTokens: option.windowTokens, ...contextBudget(config.context, option) }
  }
  const limits = limitsFor(modelName)
  const compression = limitsFor(compressor)
  const counts = new WeakMap<Layers, number>()
  function count(layers: Layers) {
    const cached = counts.get(layers)
    if (cached !== undefined) return cached
    const used = calibration && input.conversationId && layers[2].profile
      ? calibration.estimate(input.conversationId, modelName, layers) : estimateTokens(layers)
    counts.set(layers, used)
    return used
  }
  let compressionAttempted = false
  const assembler = createAssembler(store, limits, async (request) => {
    if (compressionAttempted) throw new StudioError('COMPRESSION_ALREADY_ATTEMPTED')
    compressionAttempted = true
    const result = await invoke(request)
    if (!result.snapshot) throw new StudioError('INVALID_SNAPSHOT')
    return result.snapshot
  }, skills, compression.inputBudget, count)

  async function invoke(request: AssemblyInput) {
    const { step, purpose, parent, signal } = request
    const { traceId } = parent
    const chat = request.task === 'chat'
    const compressing = request.task === 'compress'
    const model = compressing ? compressor : modelName
    const effort = chat && selected ? selected.effort : 'default'
    for (let attempt = 1; ; attempt++) {
      signal.throwIfAborted()
      const ref = { ...(request.stage && { stage: request.stage }), requestId: randomUUID(), purpose, model, attempt, effort }
      const start = Date.now()
      let modelStart = start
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
        context = { used: count(layers), limit: compressing ? compression.windowTokens : limits.windowTokens }
        if (chat) emit({
          type: 'context.updated', stage: request.stage, requestId: ref.requestId, traceId, model, attempt, effort,
          durationMs: Math.max(0, Date.now() - start), ...context
        })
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
            modelStart = Date.now()
            generation = await tracer.startSpan(parent, 'LLMGeneration', step, payload)
          },
          onDelta(text) {
            if (signal.aborted) return
            partial += text
            if (request.task === 'chat' && !request.stage) emit({ type: 'message.delta', traceId, requestId: ref.requestId, text })
          }
        }))
        if (!generation) throw new StudioError('MISSING_REQUEST_CAPTURE')
        payload = { ...ref, ...result.generation }
        if (chat && !request.stage && payload.reasoningSummary) emit({ type: 'reasoning.summary', traceId, text: payload.reasoningSummary })
        emit({
          type: 'usage.updated', requestId: ref.requestId, traceId, usage: payload.usage,
          ttftMs: payload.ttftMs, durationMs: Math.max(0, Date.now() - modelStart)
        })
        const judging = request.stage === '验收' || request.stage === '复验'
        const isolated = (request.stage === '协作' || request.stage === '返工') && !request.available.tools.length
        if ((judging || isolated || request.task === 'extract' || request.task === 'project') && result.calls.length) {
          throw new StudioError('TOOL_FORBIDDEN')
        }
        let snapshot: Snapshot | undefined
        if (compressing) {
          if (result.calls.length) throw new StudioError('INVALID_SNAPSHOT')
          snapshot = parseSnapshot(result.text)
        }
        await generation.finish({ status: 'succeeded' }, payload)
        if (chat && !request.stage && request.conversationId) {
          calibration?.record(request.conversationId, model, layers, payload.usage.inputTokens)
        }
        return { text: result.text, calls: result.calls, snapshot }
      } catch (error) {
        const outcome = failure(error, signal)
        const retained = partial && createRedactor(config).partial(partial)
        if (generation) {
          await generation.finish(outcome, { ...payload, rawOutput: payload.rawOutput ?? (retained || null) })
        } else {
          await prompt.finish(outcome, { ...ref, requestJson, context })
        }
        if (chat && !request.stage && retained && request.conversationId) {
          store.append(request.conversationId, { id: randomUUID(), role: 'assistant', text: retained, calls: [], partial: true })
        }
        signal.throwIfAborted()
        if (attempt > 1 || partial || !(error instanceof StudioError && error.retryable)) throw error
      }
    }
  }
  return invoke(input)
}

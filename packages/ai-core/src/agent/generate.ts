import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { contextBudget, type RuntimeConfig } from '@studio/config'
import { defaultModelLimits, modelBrand, StudioError, type AssemblyInput, type AttachmentResolver, type Effort, type Layers, type Provider,
  type RunInput, type Snapshot, type SpanData, type SpanHandle, type Store } from '@studio/shared'
import { createRedactor } from '../guardrails/redactor'
import { createCalibration, estimateTokens } from '../context/tokens'
import { createAssembler, parseSnapshot } from '../context/assembler'
import { failure, interruptible } from './control'
import { TruncatedProviderError } from '../providers/common'
import type { SkillRegistry } from '../skills'

export interface ModelDependencies {
  config: RuntimeConfig
  store: Store
  provider: Provider
  skills?: SkillRegistry
  calibration?: ReturnType<typeof createCalibration>
  resolveAttachment?: AttachmentResolver
}

const MAX_COMPRESSIONS_PER_TURN = 5
const MAX_SILENT_RECOVERIES = 2
const MAX_TOOL_TRUNCATION_RECOVERIES = 3
const RECONNECT_DELAYS_MS = [1000, 2500, 5000] as const

export async function generate(
  { config, store, provider, skills, calibration, resolveAttachment }: ModelDependencies, input: AssemblyInput, emit: RunInput['emit'],
  selection?: { model: string; effort: Effort }
) {
  const { tracer } = store
  const selected = input.task === 'chat' ? selection : undefined
  const modelName = selected?.model ?? config.models[input.purpose] ?? config.models.main
  const compressor = config.models.compressor ?? config.models.main
  const limitsFor = (model: string) => {
    const option = config.modelOptions.find(item => item.name === model)
    const base = option ?? config.context
    const windowTokens = base.windowTokens ?? config.context.windowTokens
    const inferred = modelBrand(model) ? defaultModelLimits(model).maxOutputTokens : config.context.outputReserveTokens
    const rawOutput = option?.maxOutputTokens ?? Math.max(config.context.outputReserveTokens, inferred)
    const maxOutputTokens = Math.min(rawOutput, Math.max(256, Math.floor(windowTokens * 0.5)))
    return {
      ...config.context,
      windowTokens,
      maxOutputTokens,
      ...contextBudget(config.context, { windowTokens, maxInputTokens: option?.maxInputTokens })
    }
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
  let compressionCount = 0
  let activeCompressing = false
  const assembler = createAssembler(store, limits, async (request) => {
    if (activeCompressing || compressionCount >= MAX_COMPRESSIONS_PER_TURN) {
      throw new StudioError('COMPRESSION_ALREADY_ATTEMPTED')
    }
    compressionCount++
    activeCompressing = true
    try {
      const result = await invoke(request)
      if (!result.snapshot) throw new StudioError('INVALID_SNAPSHOT')
      return result.snapshot
    } finally {
      activeCompressing = false
    }
  }, skills, compression.inputBudget, count)

  async function invoke(request: AssemblyInput) {
    const { step, purpose, parent, signal } = request
    const { traceId } = parent
    const chat = request.task === 'chat'
    const compressing = request.task === 'compress'
    const model = compressing ? compressor : modelName
    const effort = chat && selected ? selected.effort : 'default'
    let outputBudget = compressing ? compression.maxOutputTokens : limits.maxOutputTokens
    let recoveryCount = 0
    let toolRecoveryCount = 0
    let reconnectCount = 0
    let forceCompressNext = false
    let accumulated = ''
    let activeIncoming = [...request.incoming]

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
        const layers = await assembler.assemble({
          ...request,
          incoming: activeIncoming,
          forceCompress: forceCompressNext,
          parent: prompt
        })
        forceCompressNext = false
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
          model, layers, signal, effort, maxOutputTokens: outputBudget, resolveAttachment,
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
        const fullText = accumulated ? accumulated + result.text : result.text
        return { text: fullText, calls: result.calls, snapshot }
      } catch (error) {
        const outcome = failure(error, signal)
        const retained = partial && createRedactor(config).partial(partial)
        if (generation) {
          await generation.finish(outcome, { ...payload, rawOutput: payload.rawOutput ?? (retained || null) })
        } else {
          await prompt.finish(outcome, { ...ref, requestJson, context })
        }

        // Silent recovery 1: context overflow -> force background 4-slot compression and retry
        if (!signal.aborted && chat && !compressing && error instanceof StudioError && error.code === 'CONTEXT_OVERFLOW'
            && recoveryCount < MAX_SILENT_RECOVERIES && compressionCount < MAX_COMPRESSIONS_PER_TURN && !partial) {
          recoveryCount++
          forceCompressNext = true
          continue
        }

        // Silent recovery 2: output truncated -> handle tool-call truncation, zero-output thinking truncation, or text continuation
        if (!signal.aborted && chat && !compressing && error instanceof StudioError && error.code === 'PROVIDER_TRUNCATED') {
          const truncatedTools = error instanceof TruncatedProviderError ? error.tools : []
          if (truncatedTools.length > 0 && toolRecoveryCount < MAX_TOOL_TRUNCATION_RECOVERIES) {
            toolRecoveryCount++
            outputBudget = Math.min(
              Math.max(outputBudget * 2, 16384),
              Math.max(256, Math.floor(limits.windowTokens * 0.5))
            )
            if (partial) {
              accumulated += partial
              activeIncoming = [
                ...activeIncoming,
                { id: randomUUID(), role: 'assistant', text: partial, calls: [] }
              ]
            }
            const names = truncatedTools.join('、')
            activeIncoming = [
              ...activeIncoming,
              {
                id: randomUUID(),
                role: 'user',
                text: `刚才调用工具（${names}）的参数超过单次输出上限被截断，未执行。请不要一次性写入全部内容：将大文件拆分为多个更小的模块，或先用 create_file 创建精简骨架，再分多次使用 apply_patch 增量补全。每次只推进 1～2 个小步骤。`
              }
            ]
            continue
          }
          if (truncatedTools.length === 0 && recoveryCount < MAX_SILENT_RECOVERIES) {
            recoveryCount++
            if (!partial) {
              const raised = Math.min(
                Math.max(outputBudget * 2, 16384),
                Math.max(256, Math.floor(limits.windowTokens * 0.5))
              )
              outputBudget = raised
              activeIncoming = [
                ...activeIncoming,
                { id: randomUUID(), role: 'user', text: '刚才思考耗时过多达到输出上限，请直接精简思考并分步给出下一步工具调用或核心内容。' }
              ]
              continue
            }
            accumulated += partial
            activeIncoming = [
              ...activeIncoming,
              { id: randomUUID(), role: 'assistant', text: partial, calls: [] },
              { id: randomUUID(), role: 'user', text: '刚才输出达到长度上限被截断，请紧接着上一句继续输出，不要重复已有内容。' }
            ]
            continue
          }
        }

        if (chat && !request.stage && (accumulated || retained) && request.conversationId) {
          store.append(request.conversationId, {
            id: randomUUID(), role: 'assistant', text: accumulated + (retained || ''), calls: [], partial: true
          })
        }
        signal.throwIfAborted()
        const canReconnect = !partial && !accumulated && error instanceof StudioError &&
          (error.retryable || error.code === 'PROVIDER_STREAM_INCOMPLETE')
        if (!canReconnect || reconnectCount >= RECONNECT_DELAYS_MS.length) throw error
        const waitMs = RECONNECT_DELAYS_MS[reconnectCount++]
        await delay(waitMs, undefined, { signal })
      }
    }
  }
  return invoke(input)
}

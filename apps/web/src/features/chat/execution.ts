import { fileErrorMessage, type Effort, type ToolSource, type Trace } from '@studio/shared'
import { inspect } from '../debug/inspect'
import type { ChatEvent } from './stream'

export const effortNames: Record<Effort, string> = { default: '默认', low: '低', medium: '中', high: '高' }
export const toolNames: Record<ToolSource, string> = { mcp: 'MCP', http: 'HTTP', builtin: '本地工具' }

export interface Step {
  kind: 'context' | 'model' | 'tool' | 'skill' | 'summary' | 'review'
  text: string
  detail?: string
  failed?: boolean
  durationMs?: number
  terminalId?: string
  command?: string
  callId?: string
}

export type PendingReview = Extract<ChatEvent, { type: 'review.requested' }>
export interface Execution {
  steps: Step[]
  startedAt?: number
  firstDeltaAt?: number
  firstWaitMs?: number
  stageAt?: number
  durationMs?: number
  ttftMs?: number
  input?: number | null
  output?: number | null
  rate?: number
  review?: PendingReview
  context?: {
    used: number
    limit: number
    requestId?: string
    model?: string
    inputTokens?: number
  }
}

export function advance(state: Execution, event: ChatEvent): Execution {
  const now = Date.now()
  const next = (step: Step) => ({ ...state, steps: [...state.steps, step] })
  switch (event.type) {
    case 'context.updated':
      return {
        ...state, stageAt: now, firstDeltaAt: undefined,
        steps: [
          ...state.steps,
          ...(event.durationMs == null ? [] : [{ kind: 'context' as const, text: '组装上下文', durationMs: event.durationMs }]),
          { kind: 'model', text: event.model, detail: event.stage ?? ( event.attempt && event.attempt > 1
            ? '第 ' + event.attempt + ' 次尝试' : event.effort && '思考深度 · ' + effortNames[event.effort]) }
        ],
        context: { used: event.used, limit: event.limit, requestId: event.requestId, model: event.model }
      }
    case 'message.delta':
      return state.firstDeltaAt == null ? {
        ...state, firstDeltaAt: now,
        firstWaitMs: state.firstWaitMs ?? Math.max(0, now - (state.startedAt ?? now))
      } : state
    case 'usage.updated': {
      const tokens = event.usage?.inputTokens
      if (!state.context || !event.requestId || event.requestId !== state.context.requestId) return state
      const index = state.steps.findLastIndex(step => step.kind === 'model')
      return {
        ...state,
        steps: state.steps.map((step, i) => i === index ? { ...step, durationMs: event.durationMs } : step),
        ttftMs: state.ttftMs ?? event.ttftMs ?? undefined,
        context: { ...state.context, inputTokens: tokens ?? undefined }
      }
    }
    case 'skill.activated': return next({ kind: 'skill', text: 'Skill · ' + event.name })
    case 'reasoning.summary': return next({ kind: 'summary', text: '推理摘要', detail: event.text })
    case 'tool.start': return {
      ...next({ kind: 'tool', callId: event.callId, terminalId: event.terminalId, command: event.command, text: event.command ?? toolNames[event.source] + ' · ' + event.name, detail: '执行中' }),
      stageAt: now
    }
    case 'tool.end': {
      const index = state.steps.findLastIndex(step => step.callId === event.callId && step.detail === '执行中')
      const step: Step = {
        kind: 'tool', terminalId: event.terminalId, command: event.command, text: event.command ?? toolNames[event.source] + ' · ' + event.name,
        durationMs: event.durationMs, callId: event.callId,
        detail: event.isError ? fileErrorMessage(event.errorCode) ?? '未完成' : event.passed === false ? '未通过' : event.terminalId && event.passed == null ? '已启动后台任务' : '已完成', failed: event.isError || event.passed === false
      }
      return index < 0 ? next(step) : { ...state, steps: state.steps.map((s, i) => i === index ? step : s) }
    }
    case 'review.requested': return { ...state, review: event, stageAt: now }
    case 'review.resolved':
      if (state.review?.requestId !== event.requestId) return state
      return { ...next({ kind: 'review', text: event.approved ? '本次调用已允许' : '本次调用已拒绝' }), review: undefined }
    default: return state
  }
}

export function traceExecution(trace: Trace): Execution {
  const steps: Step[] = []
  let context: Execution['context']
  for (const span of trace.spans) {
    const durationMs = span.endedAtMs == null ? undefined : span.endedAtMs - span.startedAtMs
    const failed = span.status === 'failed' || span.status === 'cancelled'
    if (span.kind === 'PromptAssembly' && span.data && span.data.purpose !== 'compressor') {
      const { model, requestId, context: estimate } = span.data
      steps.push({ kind: 'context', text: '组装上下文', durationMs, failed })
      context = estimate && { ...estimate, model, requestId }
    } else if (span.kind === 'SkillActivation') {
      steps.push({ kind: 'skill', text: 'Skill · ' + (span.data?.name ?? '详情已关闭'), durationMs, failed })
    } else if (span.kind === 'LLMGeneration') {
      if (context && span.status === 'succeeded' && span.data?.requestId === context.requestId &&
          span.data?.purpose !== 'compressor' && span.data?.usage.inputTokens != null) {
        context.inputTokens = span.data.usage.inputTokens
      }
      const effort = span.data?.effort
      const detail = span.data?.purpose === 'compressor' ? '压缩上下文' : effort ? '思考深度 · ' + effortNames[effort] : ''
      steps.push({ kind: 'model', text: span.data?.model ?? '模型生成', detail: span.data?.stage ?? detail, durationMs, failed })
      if (span.data?.reasoningSummary) {
        steps.push({ kind: 'summary', text: '推理摘要', detail: span.data.reasoningSummary })
      }
    } else if (span.kind === 'ToolCall') {
      const { name, source, decision, command, passed } = span.data ?? {}
      const title = source ? toolNames[source] : '工具'
      const issue = failed && source === 'builtin' ? fileErrorMessage(span.code) : undefined
      const detail = decision === 'rejected' ? '已拒绝' : failed ? issue ?? '未完成'
        : span.status === 'running' ? '执行中' : decision === 'approved' ? '已批准并完成' : '已完成'
      steps.push({ kind: 'tool', terminalId: name === 'run_terminal' ? span.spanId : undefined, command, text: command ?? title + ' · ' + (name ?? '详情已关闭'),
        detail: passed === false ? '未通过' : name === 'run_terminal' && !failed && span.status !== 'running' && passed == null ? '已启动后台任务' : detail, failed: failed || passed === false, durationMs })
    }
  }
  const { input, output, firstTextMs, generations } = inspect(trace)
  const durationMs = trace.endedAtMs == null ? undefined : trace.endedAtMs - trace.startedAtMs
  const generationMs = generations.reduce((n, span) => n + ((span.endedAtMs ?? span.startedAtMs) - span.startedAtMs), 0)
  return {
    steps, context, input, output, durationMs, ttftMs: firstTextMs ?? undefined,
    rate: output != null && generationMs > 0 ? output * 1000 / generationMs : undefined
  }
}

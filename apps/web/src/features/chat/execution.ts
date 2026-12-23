import type { Effort, ToolSource, Trace } from '@studio/shared'
import type { ChatEvent } from './stream'

export const effortNames: Record<Effort, string> = { default: '默认', low: '低', medium: '中', high: '高' }
export const toolNames: Record<ToolSource, string> = { mcp: 'MCP', http: 'HTTP', builtin: '本地工具' }

export interface Step {
  kind: 'model' | 'tool' | 'skill' | 'summary' | 'review'
  text: string
  detail?: string
  failed?: boolean
}

export type PendingReview = Extract<ChatEvent, { type: 'review.requested' }>
export interface Execution {
  steps: Step[]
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
  const next = (step: Step) => ({ ...state, steps: [...state.steps, step] })
  switch (event.type) {
    case 'context.updated':
      return {
        ...next({ kind: 'model', text: event.model }),
        context: { used: event.used, limit: event.limit, requestId: event.requestId, model: event.model }
      }
    case 'usage.updated': {
      const tokens = event.usage?.inputTokens
      if (!state.context || !event.requestId || event.requestId !== state.context.requestId || tokens == null) return state
      return { ...state, context: { ...state.context, inputTokens: tokens } }
    }
    case 'skill.activated': return next({ kind: 'skill', text: 'Skill · ' + event.name })
    case 'reasoning.summary': return next({ kind: 'summary', text: '推理摘要', detail: event.text })
    case 'tool.start': return next({ kind: 'tool', text: toolNames[event.source] + ' · ' + event.name, detail: '执行中' })
    case 'tool.end': {
      const last = state.steps.at(-1)
      const step: Step = {
        kind: 'tool', text: toolNames[event.source] + ' · ' + event.name,
        detail: event.isError ? '未完成' : '已完成', failed: event.isError
      }
      return last?.kind === 'tool' && last.detail === '执行中'
        ? { ...state, steps: [...state.steps.slice(0,-1), step] } : next(step)
    }
    case 'review.requested': return { ...state, review: event }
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
    const failed = span.status === 'failed' || span.status === 'cancelled'
    if (span.kind === 'PromptAssembly' && span.data && span.data.purpose !== 'compressor') {
      const { model, requestId, context: estimate } = span.data
      context = estimate && { ...estimate, model, requestId }
    } else if (span.kind === 'SkillActivation') {
      steps.push({ kind: 'skill', text: 'Skill · ' + (span.data?.name ?? '详情已关闭'), failed })
    } else if (span.kind === 'LLMGeneration') {
      if (context && span.status === 'succeeded' && span.data?.requestId === context.requestId &&
          span.data?.purpose !== 'compressor' && span.data?.usage.inputTokens != null) {
        context.inputTokens = span.data.usage.inputTokens
      }
      const effort = span.data?.effort
      const detail = span.data?.purpose === 'compressor' ? '压缩上下文' : effort ? '思考深度 · ' + effortNames[effort] : ''
      steps.push({ kind: 'model', text: span.data?.model ?? '模型生成', detail, failed })
      if (span.data?.reasoningSummary) {
        steps.push({ kind: 'summary', text: '推理摘要', detail: span.data.reasoningSummary })
      }
    } else if (span.kind === 'ToolCall') {
      const { name, source, decision } = span.data ?? {}
      const title = source ? toolNames[source] : '工具'
      const detail = decision === 'rejected' ? '已拒绝' : failed ? '未完成'
        : span.status === 'running' ? '执行中' : decision === 'approved' ? '已批准并完成' : '已完成'
      steps.push({ kind: 'tool', text: title + ' · ' + (name ?? '详情已关闭'), detail, failed })
    }
  }
  return { steps, context }
}

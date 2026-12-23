import { ConversationInput, FactsSchema, SummarySchema, type Fact, type Role } from '@studio/shared'
import { z } from 'zod'
import { api, ApiError } from '../../api'

export const roles = { frontend: '前端', ui: '设计', backend: '后端' } satisfies Record<Role, string>
export const meetingKey = (id: string) => ['meeting', id] as const
export const dateTime = (time: number) => new Intl.DateTimeFormat('zh-CN', {
  month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
}).format(time)

const projectionSchema = z.object({
  meetingId: z.string(), role: ConversationInput.shape.role, traceId: z.string(),
  summary: SummarySchema, facts: FactsSchema, cached: z.boolean(),
  source: z.enum(['generated', 'cache', 'shared', 'empty']),
})

export function projectionOptions(id: string, role: Role, revision: number, profileRevision: number) {
  return {
    queryKey: ['projection', role, id, revision, profileRevision] as const,
    // The POST can start a paid generation. Share its promise even if the view is temporarily unmounted.
    queryFn: async () => {
      const data = projectionSchema.parse(await api(`/api/meetings/${id}/summaries/${role}`, { method: 'POST' }))
      const ids = new Set(data.facts.map(f => f.id))
      if (data.meetingId !== id || data.role !== role || data.facts.some(f => !f.target_roles.includes(role))
        || Object.values(data.summary).flat().some(item => item.factIds.some(ref => !ids.has(ref)))) {
        throw new Error('INVALID_PROJECTION')
      }
      return data
    },
    retry: false, retryOnMount: false, staleTime: Infinity,
    refetchOnMount: false, refetchOnWindowFocus: false, refetchOnReconnect: false,
  }
}

export function draftFor(role: Role, facts: Fact[]) {
  const lines = facts.filter(f => f.target_roles.includes(role)).map(f => '- ' + f.text)
  return ['请整理会议纪要，重点列出' + roles[role] + '的行动项、依赖和截止时间。', '', ...lines].join('\n')
}

const messages: Record<string, string> = {
  SYSTEM_MODEL_REQUIRED: '个人授权模式未配置会议所需的系统模型。请先配置系统连接。',
  VERSION_CONFLICT: '会议或角色偏好已更新，请加载最新版本。',
  FACTS_NOT_READY: '事实底稿尚未就绪，请重新加载会议。',
  AGENT_TIMEOUT: '处理超时，请稍后重试。',
  INVALID_FACTS: '提取结果无法与原文核对，请重试或编辑原文。',
  INVALID_SUMMARY: '总结的引用未通过校验，请重试。',
  CONTEXT_OVERFLOW: '内容超出模型窗口，请缩短会议原文。',
  INVALID_INPUT: '请检查标题和会议原文。',
  NOT_FOUND: '找不到该会议，请返回会议列表。',
}

export function errorText(error: unknown) {
  return error instanceof ApiError && messages[error.code]
    ? messages[error.code] : '操作未完成，请检查服务后重试。'
}

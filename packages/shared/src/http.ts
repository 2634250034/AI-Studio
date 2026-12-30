import { z } from 'zod'
import { MAX_ATTACHMENTS_PER_MESSAGE } from './attachments'
import type { Binding } from './index'

export const ConversationInput = z.strictObject({
  role: z.enum(['frontend', 'ui', 'backend'])
})
export const CreateConversation = z.discriminatedUnion('mode', [
  ConversationInput.extend({ mode: z.literal('project'), projectId: z.uuid(), botId: z.uuid().nullable().optional() }),
  ConversationInput.extend({ mode: z.literal('workflow'), projectId: z.null().default(null) })
])
export const ChatInput = z.strictObject({
  followUp: z.strictObject({ traceId: z.uuid(), action: z.enum(['regenerate', 'continue']) }).optional(),
  model: z.string().trim().min(1).max(256).optional(),
  effort: z.enum(['default', 'low', 'medium', 'high']).optional(),
  review: z.enum(['auto', 'manual', 'readonly']).optional(),
  conversationId: z.uuid(),
  skill: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/).optional(),
  text: z.string().trim().max(100_000).default(''),
  attachmentIds: z.array(z.uuid()).max(MAX_ATTACHMENTS_PER_MESSAGE).optional()
}).refine(({ text, attachmentIds }) => text.length > 0 || (attachmentIds?.length ?? 0) > 0, {
  message: '消息或附件至少提供一项'
})
export const IdParam = z.object({ id: z.uuid() })
export const HistoryPage = z.strictObject({
  after: z.coerce.number().int().nonnegative().default(0),
  limit: z.coerce.number().int().min(1).max(100).default(50)
})

export const ConversationPage = z.strictObject({
  projectId: z.uuid().optional(),
  mode: z.enum(['workflow', 'legacy']).optional(),
  offset: z.coerce.number().int().nonnegative().default(0),
  limit: z.coerce.number().int().min(1).max(100).default(30)
}).refine(({ projectId, mode }) => !(projectId && mode))
export interface ConversationListItem extends Binding {
  id: string
  title: string
  role: z.infer<typeof ConversationInput>['role']
  updatedAt: number
}
export interface ConversationList {
  items: ConversationListItem[]
  nextOffset: number | null
}

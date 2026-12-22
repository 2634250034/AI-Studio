import { z } from 'zod'

export const ConversationInput = z.strictObject({
  role: z.enum(['frontend', 'ui', 'backend'])
})
export const ChatInput = z.strictObject({
  conversationId: z.uuid(),
  text: z.string().trim().min(1).max(100_000)
})
export const IdParam = z.object({ id: z.uuid() })
export const HistoryPage = z.strictObject({
  after: z.coerce.number().int().nonnegative().default(0),
  limit: z.coerce.number().int().min(1).max(100).default(50)
})

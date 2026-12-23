import { z } from 'zod'
import type { User } from './collaboration'

const label = z.string().trim().min(1).max(256).refine(s => !/[\u0000-\u001f]/.test(s))
const providerId = z.union([z.uuid(), z.literal('system')])
export const AccountInfo = z.strictObject({
  id: z.uuid(), name: label, protocol: z.enum(['openai', 'anthropic']), enabled: z.boolean()
})
export const ModelEntry = z.strictObject({
  providerId, name: label, modelId: label, enabled: z.boolean(),
  windowTokens: z.int().positive().max(100_000_000),
  efforts: z.array(z.enum(['low', 'medium', 'high'])).max(3),
  // null grants all members access; an empty list reserves the model for admins.
  members: z.array(label).max(1000).nullable(),
  price: z.strictObject({
    input: z.number().nonnegative(), output: z.number().nonnegative(), cachedInput: z.number().nonnegative().optional()
  }).optional()
})

export const Catalog = z.strictObject({
  defaultModel: label.nullable(),
  providers: z.array(AccountInfo).max(64),
  models: z.array(ModelEntry).max(256)
})
export type ModelEntry = z.infer<typeof ModelEntry>
export type AccountInfo = z.infer<typeof AccountInfo>
export type Catalog = z.infer<typeof Catalog>
export interface ModelCenter extends Catalog {
  revision: string
  systemProtocol: AccountInfo['protocol']
  members: User[]
  reserve: number
  preview: boolean
}

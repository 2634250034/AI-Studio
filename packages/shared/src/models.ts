import { z } from 'zod'
import type { User } from './collaboration'

const label = z.string().trim().min(1).max(256).refine(s => !/[\u0000-\u001f]/.test(s))
export const ApiPreset = z.enum(['openai', 'claude', 'gemini', 'deepseek'])
export type ApiPreset = z.infer<typeof ApiPreset>
// OpenAI-compatible gateways can route other vendors. Match actual model IDs, never the wire protocol.
export function modelBrand(name: string): ApiPreset | undefined {
  const id = name.trim().toLowerCase().split('/').at(-1) ?? ''
  if (/^(claude|anthropic)(?:[-_. :]|$)/.test(id)) return 'claude'
  if (/^gemini(?:[-_. :]|$)/.test(id)) return 'gemini'
  if (/^deepseek(?:[-_. :]|$)/.test(id)) return 'deepseek'
  if (/^(openai|chatgpt|gpt|codex|o[1-9])(?:[-_. :]|$)/.test(id)) return 'openai'
  return undefined
}

export function defaultModelLimits(name: string): { windowTokens: number; maxOutputTokens: number } {
  const brand = modelBrand(name)
  if (brand === 'gemini') return { windowTokens: 1_048_576, maxOutputTokens: 65_536 }
  if (brand === 'claude') return { windowTokens: 200_000, maxOutputTokens: 16_384 }
  if (brand === 'deepseek') return { windowTokens: 128_000, maxOutputTokens: 16_384 }
  if (brand === 'openai') return { windowTokens: 200_000, maxOutputTokens: 16_384 }
  return { windowTokens: 128_000, maxOutputTokens: 16_384 }
}

const providerId = z.union([z.uuid(), z.literal('system')])
export const AccountInfo = z.strictObject({
  preset: ApiPreset.optional(), id: z.uuid(), name: label, protocol: z.enum(['openai', 'anthropic']), enabled: z.boolean()
})
export const ModelEntry = z.strictObject({
  providerId, name: label, modelId: label, enabled: z.boolean(),
  maxInputTokens: z.int().positive().max(100_000_000).optional(),
  maxOutputTokens: z.int().positive().max(10_000_000).optional(),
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
  systemDisabled?: boolean
  systemProtocol: AccountInfo['protocol']
  members: User[]
  reserve: number
  preview: boolean
}

export type LoginService = 'chatgpt' | 'google'
export interface PersonalAccount {
  id: string
  service: LoginService
  label: string
  models: { name: string; modelId: string; label: string }[]
  status: 'connected' | 'expired' | 'signedOut'
  expiresAt: number | null
}
export interface Connections {
  preview: boolean
  chatgpt: boolean
  google: boolean
  selected: string | null
  accounts: PersonalAccount[]
}

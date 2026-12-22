import { z } from 'zod'
import { ConversationInput } from './http'
import type { Profile, Role } from './index'

const text = z.string().trim().min(1)
const unique = (values: string[]) => new Set(values).size === values.length
const role = ConversationInput.shape.role

export const MeetingInput = z.strictObject({
  title: text.max(256),
  rawMinutes: z.string().max(100_000).refine(value => value.trim().length > 0),
})

export const ProfileInput = z.strictObject({
  revision: z.int().positive(),
  focus_areas: z.array(text.max(256)).max(100),
  excluded_topics: z.array(text.max(256)).max(100),
  response_bias: z.string().trim().max(2_000),
})

export const FactSchema = z.strictObject({
  id: text.max(128),
  text,
  source: text,
  target_roles: z.array(role).min(1).refine(unique),
})
export const FactsSchema = z.array(FactSchema).refine(facts => unique(facts.map(f => f.id)))

const items = z.array(z.strictObject({
  text,
  factIds: z.array(text.max(128)).min(1).refine(unique),
}))
export const SummarySchema = z.strictObject({ actions: items, dependencies: items, decisions: items })

export type Fact = z.infer<typeof FactSchema>
export type Summary = z.infer<typeof SummarySchema>
export type Meeting = z.infer<typeof MeetingInput> & {
  id: string
  facts: Fact[] | null
  revision: number
  createdAt: number
  updatedAt: number
}
export type MeetingListItem = Omit<Meeting, 'rawMinutes' | 'facts'> & { factsReady: boolean }
export interface ProjectionKey {
  meetingId: string
  role: Role
  meetingRevision: number
  profileRevision: number
  projectionVersion: string
}
export interface MeetingRepository {
  create(input: z.infer<typeof MeetingInput>): Meeting
  get(id: string): Meeting | null
  list(offset: number, limit: number): MeetingListItem[]
  replace(id: string, revision: number, input: z.infer<typeof MeetingInput>): Meeting
  saveFacts(id: string, revision: number, facts: Fact[]): Meeting
  updateProfile(role: Role, input: z.infer<typeof ProfileInput>): Profile & { revision: number }
  cached(key: ProjectionKey): Summary | null
  saveSummary(key: ProjectionKey, summary: Summary): void
}

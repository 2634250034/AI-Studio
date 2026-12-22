import { sql } from 'drizzle-orm'
import {
  check, foreignKey, index, integer, primaryKey, sqliteTable, text, unique, uniqueIndex,
} from 'drizzle-orm/sqlite-core'
import type { Message, Role, Snapshot, SpanKind, Status } from '@studio/shared'

export const profiles = sqliteTable('user_memory_profiles', {
  role: text('role').$type<Role>().primaryKey().notNull(),
  focus_areas: text('focus_areas', { mode: 'json' }).$type<string[]>().notNull(),
  excluded_topics: text('excluded_topics', { mode: 'json' }).$type<string[]>().notNull(),
  response_bias: text('response_bias').notNull(),
  revision: integer('revision').default(1).notNull(),
  updatedAt: integer('updated_at').notNull(),
}, t => [
  check('profile_role', sql`${t.role} IN ('frontend','ui','backend')`),
  check('profile_focus', sql`json_type(${t.focus_areas}) = 'array'`),
  check('profile_exclusions', sql`json_type(${t.excluded_topics}) = 'array'`),
  check('profile_revision', sql`${t.revision} > 0`),
])

export const meetings = sqliteTable('meetings', {
  id: text('id').primaryKey().notNull(),
  title: text('title').notNull(),
  rawMinutes: text('raw_minutes').notNull(),
  facts: text('facts', { mode: 'json' }),
  revision: integer('revision').default(1).notNull(),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
}, t => [
  check('facts_array', sql`${t.facts} IS NULL OR json_type(${t.facts}) = 'array'`),
  check('meeting_revision', sql`${t.revision} > 0`),
])

export const summaries = sqliteTable('meeting_role_summaries', {
  meetingId: text('meeting_id').notNull().references(() => meetings.id, { onDelete: 'cascade' }),
  role: text('role').notNull().references(() => profiles.role, { onDelete: 'cascade' }),
  meetingRevision: integer('meeting_revision').notNull(),
  profileRevision: integer('profile_revision').notNull(),
  projectionVersion: text('projection_version').notNull(),
  summary: text('summary', { mode: 'json' }).notNull(),
  generatedAt: integer('generated_at').notNull(),
}, t => [
  primaryKey({ columns: [t.meetingId, t.role] }),
  check('summary_object', sql`json_type(${t.summary}) = 'object'`),
])

export const conversations = sqliteTable('conversations', {
  id: text('id').primaryKey().notNull(),
  role: text('role').$type<Role>().notNull().references(() => profiles.role),
  title: text('title').notNull(),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
})

export const messages = sqliteTable('messages', {
  id: text('id').primaryKey().notNull(),
  conversationId: text('conversation_id').notNull().references(() => conversations.id, { onDelete: 'cascade' }),
  seq: integer('seq').notNull(),
  role: text('role').notNull(),
  body: text('body', { mode: 'json' }).$type<Message>().notNull(),
  createdAt: integer('created_at').notNull(),
}, t => [
  unique().on(t.conversationId, t.seq),
  check('message_seq', sql`${t.seq} > 0`),
  check('message_role', sql`${t.role} IN ('user','assistant','tool')`),
  check('message_body', sql`json_type(${t.body}) = 'object'`),
])

export const snapshots = sqliteTable('context_snapshots', {
  conversationId: text('conversation_id').notNull(),
  throughSeq: integer('through_seq').notNull(),
  revision: integer('profile_revision').notNull(),
  slots: text('slots', { mode: 'json' }).$type<Snapshot>().notNull(),
  createdAt: integer('created_at').notNull(),
}, t => [
  primaryKey({ columns: [t.conversationId, t.throughSeq, t.revision] }),
  foreignKey({
    columns: [t.conversationId, t.throughSeq],
    foreignColumns: [messages.conversationId, messages.seq],
  }).onDelete('cascade'),
  check('snapshot_slots', sql`
    json_type(${t.slots}, '$.rules') IS 'array' AND
    json_type(${t.slots}, '$.facts') IS 'array' AND
    json_type(${t.slots}, '$.progress') IS 'array' AND
    json_type(${t.slots}, '$.todos') IS 'array'`),
])

const lifecycle = () => ({
  status: text('status').$type<Status>().notNull(),
  startedAtMs: integer('started_at').notNull(),
  endedAtMs: integer('ended_at'),
})

const lifecycleChecks = (name: string) => [
  check(name + '_status', sql`status IN ('running','succeeded','failed','cancelled')`),
  check(name + '_state', sql`(status = 'running') = (ended_at IS NULL)`),
  check(name + '_time', sql`ended_at >= started_at`),
]

export const traces = sqliteTable('traces', {
  traceId: text('trace_id').primaryKey().notNull(),
  conversationId: text('conversation_id'),
  userSeq: integer('user_seq'),
  ...lifecycle(),
}, t => [
  ...lifecycleChecks('trace'),
  foreignKey({
    columns: [t.conversationId, t.userSeq],
    foreignColumns: [messages.conversationId, messages.seq],
  }).onDelete('cascade'),
  check('trace_source', sql`(${t.conversationId} IS NULL) = (${t.userSeq} IS NULL)`),
  index('traces_by_conversation').on(t.conversationId, t.startedAtMs),
])

export const spans = sqliteTable('spans', {
  spanId: text('span_id').primaryKey().notNull(),
  traceId: text('trace_id').notNull().references(() => traces.traceId, { onDelete: 'cascade' }),
  parentSpanId: text('parent_span_id'),
  kind: text('kind').$type<SpanKind>().notNull(),
  payload: text('payload', { mode: 'json' }).notNull(),
  ...lifecycle(),
}, t => [
  ...lifecycleChecks('span'),
  unique().on(t.traceId, t.spanId),
  foreignKey({ columns: [t.traceId, t.parentSpanId], foreignColumns: [t.traceId, t.spanId] }),
  check('span_kind', sql`${t.kind} IN ('AgentRun','PromptAssembly','SkillActivation','ToolCall','LLMGeneration')`),
  check('span_root', sql`(${t.kind} = 'AgentRun') = (${t.parentSpanId} IS NULL)`),
  check('span_acyclic', sql`${t.parentSpanId} <> ${t.spanId}`),
  check('span_payload', sql`json_type(${t.payload}) = 'object'`),
  uniqueIndex('spans_one_root').on(t.traceId).where(sql`${t.parentSpanId} IS NULL`),
  index('spans_timeline').on(t.traceId, t.startedAtMs, t.spanId),
])

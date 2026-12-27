import { sql } from 'drizzle-orm'
import {
  check, foreignKey, index, integer, primaryKey, sqliteTable, text, unique, uniqueIndex,
} from 'drizzle-orm/sqlite-core'
import type { BotInput, Message, ProjectStatus, Role, Snapshot, SpanKind, Status } from '@studio/shared'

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

export const projects = sqliteTable('projects', {
  id: text('id').primaryKey().notNull(),
  name: text('name').notNull(),
  path: text('path').notNull().unique(),
  defaultBotId: text('default_bot_id').references(() => bots.id),
  baselineBranch: text('baseline_branch'),
  protectLargeFiles: integer('protect_large_files', { mode: 'boolean' }).default(true).notNull(),
  executionMode: text('execution_mode', { enum: ['readonly', 'manual', 'auto'] }),
  trusted: integer('trusted', { mode: 'boolean' }).default(false).notNull(),
  createdAt: integer('created_at').notNull(),
  status: text('status').$type<ProjectStatus>().notNull().default('planned'),
  updatedAt: integer('updated_at').notNull().default(0),
}, t => [
  check('project_status', sql`${t.status} IN ('planned','active','paused','blocked','completed')`),
])

export const projectTasks = sqliteTable('project_tasks', {
  id: text('id').primaryKey().notNull(),
  projectId: text('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  title: text('title').notNull(),
  done: integer('done', { mode: 'boolean' }).notNull().default(false),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
}, t => [
  index('tasks_by_project').on(t.projectId, t.createdAt),
  check('task_title', sql`length(trim(${t.title})) BETWEEN 1 AND 256`),
  check('task_done', sql`${t.done} IN (0,1)`),
])

export const bots = sqliteTable('bots', {
  id: text('id').primaryKey().notNull(),
  settings: text('settings', { mode: 'json' }).$type<Omit<BotInput, 'projects'>>().notNull(),
  revision: integer('revision').notNull().default(1),
  updatedAt: integer('updated_at').notNull()
})

export const botProjects = sqliteTable('bot_projects', {
  botId: text('bot_id').notNull().references(() => bots.id, { onDelete: 'cascade' }),
  projectId: text('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  memory: text('memory').notNull()
}, t => [
  primaryKey({ columns: [t.botId, t.projectId] }),
  index('bots_by_project').on(t.projectId)
])

export const conversations = sqliteTable('conversations', {
  id: text('id').primaryKey().notNull(),
  role: text('role').$type<Role>().notNull().references(() => profiles.role),
  projectId: text('project_id').references(() => projects.id),
  botId: text('bot_id').references(() => bots.id),
  mode: text('mode', { enum: ['project', 'workflow', 'legacy'] }).notNull().default('legacy'),
  title: text('title').notNull(),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
}, t => [
  check('conversation_mode', sql`(${t.mode} = 'project' AND ${t.projectId} IS NOT NULL) OR
    (${t.mode} IN ('workflow', 'legacy') AND ${t.projectId} IS NULL)`),
  index('conversations_by_project').on(t.projectId, t.updatedAt),
])

export const tokenLedger = sqliteTable('token_ledger', {
  spanId: text('span_id').primaryKey().notNull(),
  recordedAt: integer('recorded_at').notNull(),
  inputTokens: integer('input_tokens'),
  outputTokens: integer('output_tokens'),
}, t => [
  check('input_nonnegative', sql`${t.inputTokens} >= 0`),
  check('output_nonnegative', sql`${t.outputTokens} >= 0`),
  index('ledger_by_time').on(t.recordedAt),
])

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

export const users = sqliteTable('studio_users', {
  id: text('id').primaryKey().notNull(),
  name: text('name').notNull(),
  provider: text('provider', { enum: ['admin', 'wecom', 'dingtalk', 'feishu'] }).notNull(),
}, t => [
  check('user_provider', sql`(${t.id} = 'admin' AND ${t.provider} = 'admin') OR
    (${t.id} <> 'admin' AND ${t.provider} IN ('wecom','dingtalk','feishu'))`),
])

export const authSessions = sqliteTable('auth_sessions', {
  tokenHash: text('token_hash').primaryKey().notNull(),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  revision: text('revision').notNull(),
  expiresAt: integer('expires_at').notNull(),
  createdAt: integer('created_at').notNull(),
}, t => [index('sessions_by_expiry').on(t.expiresAt)])

export const projectMembers = sqliteTable('project_members', {
  projectId: text('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  userId: text('user_id').notNull().references(() => users.id),
  owner: integer('is_owner', { mode: 'boolean' }).notNull().default(false),
}, t => [
  primaryKey({ columns: [t.projectId, t.userId] }),
  index('members_by_user').on(t.userId, t.projectId),
  uniqueIndex('single_owner').on(t.projectId).where(sql`${t.owner} = 1`),
  check('owner_boolean', sql`${t.owner} IN (0,1)`),
])

export const conversationOwners = sqliteTable('conversation_owners', {
  conversationId: text('conversation_id').primaryKey().notNull().references(() => conversations.id, { onDelete: 'cascade' }),
  userId: text('user_id').notNull().references(() => users.id),
}, t => [index('conversations_by_user').on(t.userId)])

export const projectStages = sqliteTable('project_stages', {
  projectId: text('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  index: integer('stage_index').notNull(),
  start: text('start_date').notNull(),
  end: text('end_date').notNull(),
  completedAt: integer('completed_at'),
  completedBy: text('completed_by'),
  completedUserId: text('completed_user_id').references(() => users.id),
}, t => [
  primaryKey({ columns: [t.projectId, t.index] }),
  check('stage_index', sql`${t.index} BETWEEN 0 AND 4`),
  check('stage_date', sql`${t.start} <= ${t.end} AND date(${t.start}) IS ${t.start} AND date(${t.end}) IS ${t.end}`),
  check('stage_completion', sql`(${t.completedAt} IS NULL) = (${t.completedBy} IS NULL)
    AND (${t.completedAt} IS NULL) = (${t.completedUserId} IS NULL)`),
])

export const fileChanges = sqliteTable('workspace_file_changes', {
  id: text('id').primaryKey().notNull(),
  projectId: text('project_id').notNull().references(() => projects.id),
  conversationId: text('conversation_id').notNull().references(() => conversations.id, { onDelete: 'cascade' }),
  traceId: text('trace_id').notNull(),
  spanId: text('span_id').notNull(),
  path: text('path').notNull(),
  kind: text('kind', { enum: ['create', 'modify', 'delete'] }).notNull(),
  before: text('before_text'),
  after: text('after_text'),
  beforeVersion: text('before_version'),
  afterVersion: text('after_version'),
  beforeMode: integer('before_mode'),
  afterMode: integer('after_mode'),
  revertedAt: integer('reverted_at'),
  added: integer('added').notNull(),
  removed: integer('removed').notNull(),
  status: text('status', { enum: ['pending', 'applied', 'failed'] }).notNull(),
  createdAt: integer('created_at').notNull(),
}, t => [
  foreignKey({ columns: [t.traceId, t.spanId], foreignColumns: [spans.traceId, spans.spanId] }).onDelete('cascade'),
  unique().on(t.spanId),
  index('file_changes_by_trace').on(t.traceId, t.createdAt),
  index('file_changes_by_chat').on(t.conversationId, t.createdAt),
  check('file_change_state', sql`${t.status} IN ('pending','applied','failed')`),
  check('file_change_kind', sql`${t.kind} IN ('create','modify','delete')`),
])

export const generationTasks = sqliteTable('generation_tasks', {
  taskId: text('task_id').primaryKey().notNull(),
  conversationId: text('conversation_id').notNull().references(() => conversations.id, { onDelete: 'cascade' }),
  traceId: text('trace_id'),
  status: text('status', { enum: ['queued', 'running', 'succeeded', 'failed', 'cancelled'] }).notNull(),
  text: text('text').notNull(),
  answer: text('answer').notNull().default(''),
  model: text('model').notNull(),
  events: text('events', { mode: 'json' }).$type<import('@studio/shared').AgentEvent[]>().notNull(),
  errorCode: text('error_code'),
  startedAtMs: integer('started_at').notNull(),
  updatedAtMs: integer('updated_at').notNull(),
  endedAtMs: integer('ended_at'),
}, t => [
  index('tasks_by_conversation').on(t.conversationId, t.updatedAtMs),
  check('task_status', sql`${t.status} IN ('queued','running','succeeded','failed','cancelled')`),
])

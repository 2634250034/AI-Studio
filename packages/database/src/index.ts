import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AttachmentSchema, MAX_ATTACHMENTS_PER_MESSAGE, StudioError, type Message, type Role, type Store, type Tracer, type User } from '@studio/shared'
import Database from 'better-sqlite3'
import { and, desc, eq, gt, gte, lt, sql } from 'drizzle-orm'
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { z } from 'zod'
import { conversations, messages, profiles, snapshots, tokenLedger, traces } from './schema'
import { createAccess, forbidden } from './collaboration'
import { createBotRepository } from './bots'
import { createProgressRepository } from './progress'
import { projectStore } from './projects'
import { createMeetingRepository } from './meetings'
import { createFileJournal } from './fileChanges'
import { createTaskRepository } from './tasks'
import { createAuthSessions } from './authSessions'
import { createTracer, type TraceOptions } from './tracer'

const roles = ['frontend', 'ui', 'backend'] as const satisfies readonly Role[]
const list = z.array(z.string())
const profileSchema = z.object({
  role: z.enum(roles), focus_areas: list, excluded_topics: list, response_bias: z.string(),
  revision: z.int().positive(),
})
const slotsSchema = z.strictObject({ rules: list, facts: list, progress: list, todos: list })
const id = z.string().min(1)
const messageSchema: z.ZodType<Message> = z.discriminatedUnion('role', [
  z.strictObject({
    id, role: z.literal('user'), text: z.string(),
    attachments: z.array(AttachmentSchema).max(MAX_ATTACHMENTS_PER_MESSAGE).optional(),
    action: z.enum(['regenerate', 'continue']).optional()
  }),
  z.strictObject({
    id, role: z.literal('assistant'), text: z.string(), partial: z.literal(true).optional(),
    calls: z.array(z.strictObject({ callId: id, name: z.string(), arguments: z.json(), thoughtSignature: id.optional() })),
  }),
  z.strictObject({ id, role: z.literal('tool'), callId: id, result: z.json(), isError: z.boolean() }),
])

export function openDatabase(path: string, options: TraceOptions): Store {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const client = new Database(path, { timeout: 100 })
  try {
    // Acquire ownership before migrations or interruption recovery can touch a live run.
    client.pragma('locking_mode = EXCLUSIVE')
    client.exec('BEGIN EXCLUSIVE; COMMIT;')
    client.pragma('foreign_keys = ON')
    const db = drizzle(client)
    migrate(db, { migrationsFolder: fileURLToPath(new URL('../migrations/', import.meta.url)) })
    db.insert(profiles).values(roles.map(role => ({
      role, focus_areas: [], excluded_topics: [], response_bias: '', updatedAt: Date.now(),
    }))).onConflictDoNothing().run()
    return createStore(db, options, () => client.close(), createTracer(db, options), { id: 'admin', admin: true, provider: 'admin' })
  } catch (error) {
    client.close()
    throw error
  }
}

function createStore(
  db: BetterSQLite3Database, options: TraceOptions, close: () => void,
  tracer: Tracer, identity: Pick<User, 'id' | 'admin' | 'provider'>,
): Store {
  const { sanitize } = options
  const access = createAccess(db, identity, sanitize)
  const { admin, collaboration, chatFilter, requireChat } = access
  const { journal, byConversation } = createFileJournal(db, access, sanitize)
  const tasks = createTaskRepository(db, access, sanitize)
  const authSessions = createAuthSessions(db)
  const bots = createBotRepository(db, sanitize, access)
  return {
    collaboration, bots, fileChanges: journal, tasks, authSessions,
    forUser(user) {
      if (!admin) forbidden()
      return createStore(db, options, close, tracer, user)
    },
    tracer: {
      async startTrace(input) {
        if (input.conversationId !== null) requireChat(input.conversationId)
        else if (!admin) forbidden()
        return tracer.startTrace(input)
      },
      async startSpan(parent, kind, step, data) {
        if (!collaboration.canReadTrace(parent.traceId)) throw new StudioError('NOT_FOUND')
        return tracer.startSpan(parent, kind, step, data)
      },
      async read(traceId) {
        return collaboration.canReadTrace(traceId) ? tracer.read(traceId) : null
      },
    },
    meetings: admin ? createMeetingRepository(db, sanitize) : {
      create: forbidden, get: forbidden, list: forbidden, replace: forbidden,
      saveFacts: forbidden, updateProfile: forbidden, cached: forbidden, saveSummary: forbidden,
    },
    close: admin ? close : forbidden,
    ...projectStore(db, sanitize, access, bots),
    progress: createProgressRepository(db, sanitize, access),
    tokenUsage(fromMs, toMs) {
      if (!admin) forbidden()
      const { inputTokens, outputTokens, recordedAt } = tokenLedger
      return db.select({
        used: sql<number>`coalesce(sum(${inputTokens}), 0) + coalesce(sum(${outputTokens}), 0)`,
        unknown: sql<number>`count(*) filter (where ${inputTokens} is null or ${outputTokens} is null)`,
      }).from(tokenLedger).where(and(gte(recordedAt, fromMs), lt(recordedAt, toMs))).get()!
    },
    listConversations(offset, limit, filter = {}) {
      const rows = db.select({
        id: conversations.id, role: conversations.role, updatedAt: conversations.updatedAt,
        projectId: conversations.projectId, mode: conversations.mode,
        title: sql<string>`substr(json_extract(${messages.body}, '$.text'), 1, 64)`
      }).from(conversations).innerJoin(messages, and(
        eq(messages.conversationId, conversations.id), eq(messages.seq, 1), eq(messages.role, 'user')
      )).where(and(
        chatFilter,
        filter.projectId ? eq(conversations.projectId, filter.projectId) : undefined,
        filter.mode ? eq(conversations.mode, filter.mode) : undefined,
      )).orderBy(desc(conversations.updatedAt), desc(conversations.id)).limit(limit).offset(offset).all()
      return rows.map(row => ({ ...row, title: sanitize(row.title).replace(/\s+/g, ' ').trim() || '新对话' }))
    },
    getRole(id) {
      return db.select({ role: conversations.role }).from(conversations)
        .where(and(eq(conversations.id, id), chatFilter)).get()?.role ?? null
    },
    getProfile(role) {
      if (!admin) forbidden()
      const row = db.select().from(profiles).where(eq(profiles.role, role)).get()
      return profileSchema.parse(sanitize(row))
    },
    append(conversationId, message) {
      requireChat(conversationId)
      const body = messageSchema.parse(sanitize(message))
      return db.transaction(tx => {
        const now = Date.now()
        const last = tx.select({ seq: messages.seq }).from(messages)
          .where(eq(messages.conversationId, conversationId)).orderBy(desc(messages.seq)).limit(1).get()
        const seq = (last?.seq ?? 0) + 1
        tx.insert(messages).values({
          id: body.id, role: body.role, conversationId, seq, body, createdAt: now,
        }).run()
        tx.update(conversations).set({ updatedAt: now }).where(eq(conversations.id, conversationId)).run()
        return seq
      }, { behavior: 'immediate' })
    },
    history(conversationId, after = 0, limit = -1) {
      requireChat(conversationId)
      return db.select({ seq: messages.seq, body: messages.body }).from(messages)
        .where(and(eq(messages.conversationId, conversationId), gt(messages.seq, after)))
        .orderBy(messages.seq).limit(limit).all()
        .map(({ seq, body }) => ({ seq, message: messageSchema.parse(sanitize(body)) }))
    },
    saveSnapshot(conversationId, revision, throughSeq, slots) {
      requireChat(conversationId)
      db.insert(snapshots).values({
        conversationId, revision, throughSeq, slots: slotsSchema.parse(sanitize(slots)), createdAt: Date.now(),
      }).onConflictDoNothing().run()
    },
    getSnapshot(conversationId, revision) {
      requireChat(conversationId)
      const row = db.select({ throughSeq: snapshots.throughSeq, slots: snapshots.slots }).from(snapshots)
        .where(and(eq(snapshots.conversationId, conversationId), eq(snapshots.revision, revision)))
        .orderBy(desc(snapshots.throughSeq)).limit(1).get()
      if (!row) return null
      const result = slotsSchema.safeParse(sanitize(row.slots))
      return result.success ? { throughSeq: row.throughSeq, slots: result.data } : null
    },
    listTraces(conversationId) {
      requireChat(conversationId)
      const files = byConversation(conversationId)
      return db.select({
        traceId: traces.traceId, userSeq: sql<number>`${traces.userSeq}`, status: traces.status,
      }).from(traces).where(eq(traces.conversationId, conversationId))
        .orderBy(desc(traces.userSeq)).all()
        .map(row => files.has(row.traceId) ? { ...row, changes: files.get(row.traceId) } : row)
    },
  }
}

import { and, desc, eq } from 'drizzle-orm'
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3'
import { StudioError, type AgentEvent, type GenerationTaskRecord, type GenerationTaskStatus, type GenerationTaskSummary, type TaskRepository } from '@studio/shared'
import { generationTasks } from './schema'
import type { createAccess } from './collaboration'

export function createTaskRepository(db: BetterSQLite3Database, access: ReturnType<typeof createAccess>, sanitize: <T>(value: T) => T): TaskRepository {
  const summary = (row: typeof generationTasks.$inferSelect): GenerationTaskSummary => sanitize({
    taskId: row.taskId, conversationId: row.conversationId, traceId: row.traceId,
    status: row.status, text: row.text, answer: row.answer, model: row.model,
    startedAtMs: row.startedAtMs, updatedAtMs: row.updatedAtMs, endedAtMs: row.endedAtMs,
    ...(row.errorCode ? { errorCode: row.errorCode } : {})
  })
  const visible = (conversationId: string) => {
    access.requireChat(conversationId)
    return conversationId
  }
  return {
    create(input) {
      const conversationId = visible(input.conversationId)
      const now = Date.now()
      const row = db.insert(generationTasks).values({
        taskId: input.taskId, conversationId, traceId: null, status: 'queued', text: sanitize(input.text),
        model: sanitize(input.model), answer: '', events: [], startedAtMs: now, updatedAtMs: now, endedAtMs: null, errorCode: null
      }).returning().get()
      return summary(row)
    },
    append(taskId, event) {
      const row = db.select().from(generationTasks).where(eq(generationTasks.taskId, taskId)).get()
      if (!row) throw new StudioError('NOT_FOUND')
      const safeEvent = sanitize(event) as AgentEvent
      const events = [...row.events, safeEvent] as AgentEvent[]
      const next = db.update(generationTasks).set({
        traceId: row.traceId ?? safeEvent.traceId, status: row.status === 'queued' ? 'running' : row.status,
        events: sanitize(events), answer: safeEvent.type === 'message.delta' ? sanitize(row.answer + safeEvent.text) : row.answer, updatedAtMs: Date.now()
      }).where(and(eq(generationTasks.taskId, taskId), eq(generationTasks.status, row.status))).returning().get()
      if (!next) throw new StudioError('VERSION_CONFLICT')
      return { ...summary(next), events: sanitize(events) }
    },
    finish(taskId, status, errorCode) {
      const row = db.update(generationTasks).set({ status, errorCode: errorCode ?? null, endedAtMs: Date.now(), updatedAtMs: Date.now() })
        .where(eq(generationTasks.taskId, taskId)).returning().get()
      if (!row) throw new StudioError('NOT_FOUND')
      return summary(row)
    },
    get(taskId) {
      const row = db.select().from(generationTasks).where(eq(generationTasks.taskId, taskId)).get()
      if (!row) return null
      visible(row.conversationId)
      return { ...summary(row), events: sanitize(row.events) }
    },
    list(conversationId) {
      visible(conversationId)
      return db.select().from(generationTasks).where(eq(generationTasks.conversationId, conversationId))
        .orderBy(desc(generationTasks.updatedAtMs)).limit(8).all().map(summary)
    }
  }
}

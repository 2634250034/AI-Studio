import { and, eq, sql } from 'drizzle-orm'
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3'
import { StudioError, type FileChange, type FileJournal } from '@studio/shared'
import { conversations, fileChanges as files, spans, traces } from './schema'
import { forbidden, type createAccess } from './collaboration'

const summary = {
  id: files.id, revertedAt: files.revertedAt, path: files.path, kind: files.kind, added: files.added, removed: files.removed,
  beforeVersion: files.beforeVersion, afterVersion: files.afterVersion, createdAt: files.createdAt
}

export function createFileJournal(
  db: BetterSQLite3Database, access: ReturnType<typeof createAccess>, sanitize: <T>(value: T) => T
) {
  function allowed(traceId: string) {
    if (!access.admin || !access.collaboration.canReadTrace(traceId)) forbidden()
    return and(eq(files.traceId, traceId), eq(files.status, 'applied'))
  }

  const journal: FileJournal = {
    prepare(snapshot) {
      if (!access.admin) forbidden()
      const { conversationId, projectId, traceId, spanId, path, before, after } = snapshot
      access.requireChat(conversationId)
      const active = db.select({ id: spans.spanId }).from(spans)
        .innerJoin(traces, eq(spans.traceId, traces.traceId))
        .innerJoin(conversations, eq(traces.conversationId, conversations.id))
        .where(and(eq(spans.spanId, spanId), eq(spans.traceId, traceId), eq(spans.kind, 'ToolCall'),
          eq(spans.status, 'running'), eq(traces.status, 'running'), eq(conversations.id, conversationId),
          eq(conversations.projectId, projectId))).get()
      if (!active || [path, before, after].some(text => text !== null && sanitize(text) !== text)) forbidden()
      // Commit the before-image before touching disk. A crash leaves an unconfirmed entry.
      db.insert(files).values({ ...snapshot, status: 'pending' }).run()
      return applied => {
        const result = db.update(files).set({ status: applied ? 'applied' : 'failed' })
          .where(and(eq(files.id, snapshot.id), eq(files.status, 'pending'))).run()
        if (!result.changes) throw new StudioError('VERSION_CONFLICT')
      }
    },
    list(traceId) {
      return sanitize(db.select(summary).from(files).where(allowed(traceId)).orderBy(files.createdAt, sql`rowid`).all())
    },
    revert(traceId, ids, apply) {
      const where = allowed(traceId)
      return db.transaction(tx => {
        const entries = tx.select(summary).from(files).where(where).orderBy(files.createdAt, sql`rowid`).all()
        if (!entries.length || ids.length !== entries.length || entries.some((e, i) => e.id !== ids[i] || e.revertedAt != null)) {
          throw new StudioError('VERSION_CONFLICT')
        }
        const { projectId } = tx.select({ projectId: files.projectId }).from(files).where(where).get()!
        const running = tx.select({ id: traces.traceId }).from(traces)
          .innerJoin(conversations, eq(traces.conversationId, conversations.id))
          .where(and(eq(conversations.projectId, projectId), eq(traces.status, 'running'))).get()
        if (running) throw new StudioError('CONVERSATION_BUSY')
        const pending = tx.select({ id: files.id }).from(files)
          .where(and(eq(files.traceId, traceId), eq(files.status, 'pending'))).get()
        if (pending) throw new StudioError('VERSION_CONFLICT')
        const revertedAt = Date.now()
        tx.update(files).set({ revertedAt }).where(where).run()
        apply()
        return revertedAt
      }, { behavior: 'immediate' })
    },
    snapshot(traceId, id) {
      const row = db.select().from(files).where(and(allowed(traceId), eq(files.id, id))).get()
      if (!row) throw new StudioError('NOT_FOUND')
      const { status: _, ...entry } = row
      if (sanitize(entry.path) !== entry.path || sanitize(entry.before) !== entry.before || sanitize(entry.after) !== entry.after) forbidden()
      return sanitize(entry)
    }
  }

  function byConversation(conversationId: string) {
    const changes = new Map<string, FileChange[]>()
    if (!access.admin) return changes
    access.requireChat(conversationId)
    const rows = db.select({ ...summary, traceId: files.traceId }).from(files)
      .where(and(eq(files.conversationId, conversationId), eq(files.status, 'applied')))
      .orderBy(files.createdAt, sql`rowid`).all()
    for (const { traceId, ...change } of rows) {
      const list = changes.get(traceId) ?? []
      list.push(sanitize(change))
      changes.set(traceId, list)
    }
    return changes
  }
  return { journal, byConversation }
}

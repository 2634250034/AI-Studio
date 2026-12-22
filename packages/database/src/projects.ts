import { randomUUID } from 'node:crypto'
import { StudioError, type Store } from '@studio/shared'
import { and, count, desc, eq } from 'drizzle-orm'
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3'
import { conversations, messages, projects } from './schema'

type ProjectStore = Pick<Store,
  'listProjects' | 'addProject' | 'createConversation' | 'getBinding' | 'bindProject'>

export function projectStore(db: BetterSQLite3Database, sanitize: <T>(value: T) => T): ProjectStore {
  function requireProject(projectId: string) {
    const row = db.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId)).get()
    if (!row) throw new StudioError('NOT_FOUND')
  }

  return {
    listProjects() {
      return db.select({
        id: projects.id, name: projects.name, path: projects.path, createdAt: projects.createdAt,
        conversationCount: count(messages.id),
      }).from(projects)
        .leftJoin(conversations, eq(conversations.projectId, projects.id))
        .leftJoin(messages, and(eq(messages.conversationId, conversations.id), eq(messages.seq, 1), eq(messages.role, 'user')))
        .groupBy(projects.id).orderBy(desc(projects.createdAt), desc(projects.id)).all()
        .map(row => ({ ...row, name: sanitize(row.name), path: sanitize(row.path) }))
    },
    addProject(name, path) {
      if (sanitize(path) !== path) throw new StudioError('INVALID_PROJECT_PATH')
      const row = db.insert(projects).values({ id: randomUUID(), name: sanitize(name), path, createdAt: Date.now() })
        .onConflictDoNothing({ target: projects.path }).returning().get()
      if (!row) throw new StudioError('PROJECT_EXISTS')
      return { id: row.id, name: row.name, path: row.path, createdAt: row.createdAt, conversationCount: 0 }
    },
    createConversation(role, binding = { mode: 'workflow', projectId: null }) {
      const { mode, projectId } = binding
      if (mode === 'project' && projectId) requireProject(projectId)
      else if (mode !== 'workflow' || projectId !== null) throw new StudioError('INVALID_BINDING')
      const id = randomUUID()
      const now = Date.now()
      db.insert(conversations).values({ id, role, mode, projectId, title: '', createdAt: now, updatedAt: now }).run()
      return id
    },
    getBinding(id) {
      return db.select({ mode: conversations.mode, projectId: conversations.projectId })
        .from(conversations).where(eq(conversations.id, id)).get() ?? null
    },
    bindProject(id, projectId) {
      requireProject(projectId)
      const result = db.update(conversations).set({ mode: 'project', projectId, updatedAt: Date.now() })
        .where(and(eq(conversations.id, id), eq(conversations.mode, 'legacy'))).run()
      if (!result.changes) {
        const row = db.select({ id: conversations.id }).from(conversations).where(eq(conversations.id, id)).get()
        throw new StudioError(row ? 'BINDING_LOCKED' : 'NOT_FOUND')
      }
    },
  }
}

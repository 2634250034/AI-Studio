import { randomUUID } from 'node:crypto'
import { stageNames, StudioError, type Store } from '@studio/shared'
import { and, count, desc, eq, sql } from 'drizzle-orm'
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3'
import { forbidden, type Access } from './collaboration'
import { botProjects, bots as botTable, conversationOwners, conversations, messages, projectMembers, projects, projectStages } from './schema'

type ProjectStore = Pick<Store,
  'setExecutionMode' | 'listProjects' | 'addProject' | 'createConversation' | 'getBinding' | 'bindProject'>

export function projectStore(db: BetterSQLite3Database, sanitize: <T>(value: T) => T, scope: Access, bots: Store['bots']): ProjectStore {
  const { userId, requireProject, projectFilter, chatFilter } = scope
  return {
    setExecutionMode(id, mode) {
      if (!scope.admin) forbidden()
      requireProject(id)
      db.update(projects).set({ executionMode: mode }).where(eq(projects.id, id)).run()
    },
    listProjects() {
      return db.select({
        id: projects.id, name: projects.name, path: projects.path, createdAt: projects.createdAt,
        defaultBotId: projects.defaultBotId, baselineBranch: projects.baselineBranch, protectLargeFiles: projects.protectLargeFiles, trusted: projects.trusted, executionMode: projects.executionMode,
        conversationCount: count(messages.id),
      }).from(projects)
        .leftJoin(conversations, and(eq(conversations.projectId, projects.id), chatFilter))
        .leftJoin(messages, and(eq(messages.conversationId, conversations.id), eq(messages.seq, 1), eq(messages.role, 'user')))
        .where(projectFilter).groupBy(projects.id).orderBy(desc(projects.createdAt), desc(projects.id)).all()
        .map(({ executionMode, ...row }) => ({
          ...row, ...(executionMode && { executionMode }), name: sanitize(row.name), path: sanitize(row.path)
        }))
    },
    addProject(name, path, options) {
      if (options?.baselineBranch && sanitize(options.baselineBranch) !== options.baselineBranch) throw new StudioError('INVALID_BRANCH')
      if (sanitize(path) !== path) throw new StudioError('INVALID_PROJECT_PATH')
      return db.transaction(tx => {
        const defaultBotId = options?.defaultBotId ?? null
        if (defaultBotId && !bots.assignable().some(bot => bot.id === defaultBotId)) throw new StudioError('BOT_UNAVAILABLE')
        const row = tx.insert(projects).values({
          id: randomUUID(), name: sanitize(name), path, createdAt: Date.now(), defaultBotId,
          baselineBranch: options?.baselineBranch ?? null, protectLargeFiles: options?.protectLargeFiles ?? true, trusted: options?.trusted ?? false,
          executionMode: scope.admin ? options?.executionMode : null
        })
          .onConflictDoNothing({ target: projects.path }).returning().get()
        if (!row) throw new StudioError('PROJECT_EXISTS')
        if (defaultBotId) {
          tx.insert(botProjects).values({ projectId: row.id, botId: defaultBotId, memory: '' }).run()
          tx.update(botTable).set({ revision: sql`${botTable.revision} + 1` }).where(eq(botTable.id, defaultBotId)).run()
        }
        tx.insert(projectMembers).values({ projectId: row.id, userId, owner: true }).run()
        tx.insert(projectStages).values(stageNames.map((_, index) => {
          const day = sql`date(${row.createdAt} / 1000, 'unixepoch', 'localtime', ${'+' + index + ' days'})`
          return { projectId: row.id, index, start: day, end: day }
        })).run()
        return { id: row.id, name: row.name, path: row.path, createdAt: row.createdAt, conversationCount: 0,
          defaultBotId, baselineBranch: row.baselineBranch, protectLargeFiles: row.protectLargeFiles,
          ...(row.trusted && { trusted: true }), ...(row.executionMode && { executionMode: row.executionMode }) }
      })
    },
    createConversation(role, binding = { mode: 'workflow', projectId: null }) {
      const { mode, projectId, botId } = binding
      if (mode === 'project' && projectId) requireProject(projectId)
      else if (mode !== 'workflow' || projectId !== null) throw new StudioError('INVALID_BINDING')
      if (botId) {
        if (!projectId) throw new StudioError('INVALID_BINDING')
        bots.require(botId, projectId)
      }
      const id = randomUUID()
      const now = Date.now()
      return db.transaction(tx => {
        tx.insert(conversations).values({ id, role, mode, projectId, botId, title: '', createdAt: now, updatedAt: now }).run()
        tx.insert(conversationOwners).values({ userId, conversationId: id }).run()
        return id
      })
    },
    getBinding(id) {
      const row = db.select({ mode: conversations.mode, projectId: conversations.projectId, botId: conversations.botId })
        .from(conversations).where(and(eq(conversations.id, id), chatFilter)).get()
      if (!row) return null
      const { botId, ...binding } = row
      return botId ? { ...binding, botId } : binding
    },
    bindProject(id, projectId) {
      if (!scope.admin) forbidden()
      scope.requireChat(id)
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

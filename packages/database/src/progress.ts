import { randomUUID } from 'node:crypto'
import { StudioError, TaskInput, type ProgressRepository, type ProjectProgress } from '@studio/shared'
import { and, count, desc, eq, max, sql } from 'drizzle-orm'
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3'
import type { Access } from './collaboration'
import { conversations, messages, projects, projectTasks } from './schema'

export function createProgressRepository(
  db: BetterSQLite3Database, sanitize: <T>(value: T) => T, scope: Access,
): ProgressRepository {
  const { projectFilter, chatFilter, requireProject } = scope

  function overview(id?: string): ProjectProgress[] {
    // Aggregate independently to avoid multiplying tasks by conversations.
    const chats = db.select({
      projectId: conversations.projectId,
      n: count().as('chat_count'),
      last: max(conversations.updatedAt).as('last_chat'),
    }).from(conversations).innerJoin(messages, and(
      eq(messages.conversationId, conversations.id), eq(messages.seq, 1), eq(messages.role, 'user')
    )).where(and(eq(conversations.mode, 'project'), chatFilter)).groupBy(conversations.projectId).as('chats')
    const tasks = db.select({
      projectId: projectTasks.projectId,
      total: count().as('task_count'),
      done: sql<number>`sum(${projectTasks.done})`.as('task_done'),
    }).from(projectTasks).groupBy(projectTasks.projectId).as('tasks')
    const lastActivityAt = sql<number>`max(${projects.createdAt}, ${projects.updatedAt}, coalesce(${chats.last}, 0))`
    const rows = db.select({
      id: projects.id, name: projects.name, path: projects.path, createdAt: projects.createdAt,
      defaultBotId: projects.defaultBotId, baselineBranch: projects.baselineBranch, protectLargeFiles: projects.protectLargeFiles,
      status: projects.status, executionMode: projects.executionMode, lastActivityAt,
      conversationCount: sql<number>`coalesce(${chats.n}, 0)`,
      total: sql<number>`coalesce(${tasks.total}, 0)`,
      done: sql<number>`coalesce(${tasks.done}, 0)`,
    }).from(projects)
      .leftJoin(chats, eq(chats.projectId, projects.id))
      .leftJoin(tasks, eq(tasks.projectId, projects.id))
      .where(and(projectFilter, id ? eq(projects.id, id) : undefined))
      .orderBy(desc(lastActivityAt), desc(projects.id)).all()
    return rows.map(({ executionMode, ...row }) => ({
      ...row, ...(executionMode && { executionMode }), name: sanitize(row.name), path: sanitize(row.path),
      percent: row.total ? Math.round(row.done * 100 / row.total) : null,
    }))
  }

  const belongsTo = (projectId: string, taskId: string) =>
    and(eq(projectTasks.projectId, projectId), eq(projectTasks.id, taskId))

  function editTasks<T>(projectId: string, edit: (tx: BetterSQLite3Database, now: number) => T) {
    requireProject(projectId)
    return db.transaction(tx => {
      const now = Date.now()
      const updated = tx.update(projects).set({ updatedAt: now }).where(eq(projects.id, projectId)).run()
      if (!updated.changes) throw new StudioError('NOT_FOUND')
      return edit(tx, now)
    })
  }

  return {
    overview,
    setStatus(projectId, status) {
      requireProject(projectId)
      const result = db.update(projects).set({ status, updatedAt: Date.now() }).where(eq(projects.id, projectId)).run()
      if (!result.changes) throw new StudioError('NOT_FOUND')
      return overview(projectId)[0]
    },
    listTasks(projectId) {
      requireProject(projectId)
      return db.select().from(projectTasks).where(eq(projectTasks.projectId, projectId))
        .orderBy(projectTasks.createdAt, sql`rowid`).all().map(row => ({ ...row, title: sanitize(row.title) }))
    },
    addTask(projectId, title) {
      const task = TaskInput.parse({ title: sanitize(title) })
      return editTasks(projectId, (tx, now) =>
        tx.insert(projectTasks).values({
          id: randomUUID(), projectId, title: task.title, createdAt: now, updatedAt: now,
        }).returning().get())
    },
    updateTask(projectId, taskId, changes) {
      return editTasks(projectId, (tx, now) => {
        const title = changes.title === undefined ? undefined : TaskInput.parse({ title: sanitize(changes.title) }).title
        const updated = tx.update(projectTasks).set({ title, done: changes.done, updatedAt: now })
          .where(belongsTo(projectId, taskId)).returning().get()
        if (!updated) throw new StudioError('NOT_FOUND')
        return { ...updated, title: sanitize(updated.title) }
      })
    },
    deleteTask(projectId, taskId) {
      editTasks(projectId, tx => {
        const result = tx.delete(projectTasks).where(belongsTo(projectId, taskId)).run()
        if (!result.changes) throw new StudioError('NOT_FOUND')
      })
    },
  }
}

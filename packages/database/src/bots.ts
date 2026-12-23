import { randomUUID } from 'node:crypto'
import { BotInput, StudioError, type Bot, type BotRepository } from '@studio/shared'
import { and, desc, eq } from 'drizzle-orm'
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3'
import { forbidden, type Access } from './collaboration'
import { botProjects, bots, projects } from './schema'

export function createBotRepository(
  db: BetterSQLite3Database, sanitize: <T>(value: T) => T, scope: Access
): BotRepository {
  function require(id: string, projectId: string): Bot {
    scope.requireProject(projectId)
    const row = db.select({ settings: bots.settings, revision: bots.revision, memory: botProjects.memory })
      .from(bots).innerJoin(botProjects, eq(botProjects.botId, bots.id))
      .where(and(eq(bots.id, id), eq(botProjects.projectId, projectId))).get()
    if (!row?.settings.enabled) throw new StudioError('BOT_UNAVAILABLE')
    return sanitize({ id, revision: row.revision, ...row.settings, projects: [{ projectId, memory: row.memory }] })
  }

  return {
    require,
    assignable() {
      return db.select().from(bots).orderBy(desc(bots.updatedAt)).all()
        .filter(({ settings }) => settings.enabled && (scope.admin || settings.allowNewProjects))
        .map(({ id, settings: { name, title, avatar, models } }) => sanitize({ id, name, title, avatar, models }))
    },
    list() {
      const grants = db.select({ botId: botProjects.botId, projectId: botProjects.projectId, memory: botProjects.memory })
        .from(botProjects).innerJoin(projects, eq(projects.id, botProjects.projectId))
        .where(scope.projectFilter).all()
      const byBot = new Map<string, Bot['projects']>()
      for (const { botId, projectId, memory } of grants) {
        const list = byBot.get(botId) ?? []
        list.push({ projectId, memory })
        byBot.set(botId, list)
      }
      return db.select().from(bots).orderBy(desc(bots.updatedAt), bots.id).all()
        .filter(row => scope.admin || (row.settings.enabled && byBot.has(row.id)))
        .map(({ id, revision, settings }) => sanitize({ id, revision, ...settings, projects: byBot.get(id) ?? [] }))
    },
    save(input, update) {
      if (!scope.admin) forbidden()
      const { projects: grants, ...settings } = BotInput.parse(sanitize(input))
      for (const grant of grants) scope.requireProject(grant.projectId)
      const id = update?.id ?? randomUUID()
      const revision = (update?.revision ?? 0) + 1
      return db.transaction(tx => {
        const values = { settings, revision, updatedAt: Date.now() }
        if (update) {
          const result = tx.update(bots).set(values)
            .where(and(eq(bots.id, id), eq(bots.revision, update.revision))).run()
          if (!result.changes) throw new StudioError('VERSION_CONFLICT')
          const retained = new Set(grants.map(grant => grant.projectId))
          const defaults = tx.select({ id: projects.id }).from(projects).where(eq(projects.defaultBotId, id)).all()
          for (const project of defaults) {
            if (!settings.enabled || !retained.has(project.id)) {
              tx.update(projects).set({ defaultBotId: null }).where(eq(projects.id, project.id)).run()
            }
          }
          tx.delete(botProjects).where(eq(botProjects.botId, id)).run()
        } else tx.insert(bots).values({ id, ...values }).run()
        if (grants.length) tx.insert(botProjects).values(grants.map(g => ({ botId: id, ...g }))).run()
        return { id, revision, ...settings, projects: grants }
      }, { behavior: 'immediate' })
    }
  }
}

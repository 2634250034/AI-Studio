import { stageNames, StudioError, type CollaborationRepository, type User } from '@studio/shared'
import { and, desc, eq, inArray, isNull, ne, or } from 'drizzle-orm'
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3'
import { z } from 'zod'
import { conversationOwners, conversations, projectMembers, projects, projectStages, traces, users } from './schema'

type UserRow = typeof users.$inferSelect
const date = z.iso.date()
const validIndex = (index: number) => Number.isInteger(index) && index >= 0 && index < stageNames.length

export function forbidden(): never {
  throw new StudioError('FORBIDDEN')
}

export function createAccess(
  db: BetterSQLite3Database, identity: Pick<User, 'id' | 'admin' | 'provider'>, sanitize: <T>(value: T) => T,
) {
  const { id: userId, admin, provider } = identity
  const actor = db.select().from(users).where(eq(users.id, userId)).get()
  if (!actor || actor.provider !== provider || admin !== (actor.provider === 'admin')) return forbidden()
  const memberships = db.select({ id: projectMembers.projectId }).from(projectMembers)
    .where(eq(projectMembers.userId, userId))
  const ownChats = db.select({ id: conversationOwners.conversationId }).from(conversationOwners)
    .where(eq(conversationOwners.userId, userId))
  const projectFilter = admin ? undefined : inArray(projects.id, memberships)
  const chatFilter = and(inArray(conversations.id, ownChats),
    admin ? undefined : or(ne(conversations.mode, 'project'), inArray(conversations.projectId, memberships)))

  function requireProject(id: string) {
    if (!db.select({ id: projects.id }).from(projects).where(and(eq(projects.id, id), projectFilter)).get()) {
      throw new StudioError('NOT_FOUND')
    }
  }

  function requireChat(id: string) {
    if (!db.select({ id: conversations.id }).from(conversations)
      .where(and(eq(conversations.id, id), chatFilter)).get()) throw new StudioError('NOT_FOUND')
  }

  function asUser(row: UserRow): User {
    return { id: row.id, name: sanitize(row.name), provider: row.provider, admin: row.provider === 'admin' }
  }

  function listMembers(projectId: string) {
    return db.select({ user: users, owner: projectMembers.owner }).from(projectMembers)
      .innerJoin(users, eq(projectMembers.userId, users.id))
      .where(eq(projectMembers.projectId, projectId)).orderBy(desc(projectMembers.owner), users.name).all()
  }

  function touch(tx: BetterSQLite3Database, projectId: string) {
    tx.update(projects).set({ updatedAt: Date.now() }).where(eq(projects.id, projectId)).run()
  }

  const collaboration: CollaborationRepository = {
    upsertUser(user) {
      if (!admin || user.admin !== (user.id === 'admin') || user.admin !== (user.provider === 'admin')) forbidden()
      const name = sanitize(user.name)
      const row = db.insert(users).values({ id: user.id, name, provider: user.provider })
        .onConflictDoUpdate({ target: users.id, set: { name }, setWhere: eq(users.provider, user.provider) })
        .returning().get()
      if (!row) forbidden()
      return asUser(row)
    },
    users() {
      if (!admin && !db.select({ id: projectMembers.projectId }).from(projectMembers)
        .where(and(eq(projectMembers.userId, userId), eq(projectMembers.owner, true))).get()) forbidden()
      return db.select().from(users).orderBy(users.name).all().map(asUser)
    },
    access(projectId) {
      requireProject(projectId)
      const members = listMembers(projectId)
      const ownerId = members.find(m => m.owner)?.user.id
      if (!ownerId) throw new StudioError('OWNER_REQUIRED')
      const stages = db.select().from(projectStages).where(eq(projectStages.projectId, projectId))
        .orderBy(projectStages.index).all()
        .map(({ index, start, end, completedAt, completedBy }) => ({
          index, name: stageNames[index], start, end, completedAt, completedBy: sanitize(completedBy),
        }))
      return { ownerId, canManage: admin || ownerId === userId, members: members.map(m => asUser(m.user)), stages }
    },
    setMember(projectId, targetId, enabled) {
      requireProject(projectId)
      const owner = db.select({ id: projectMembers.userId }).from(projectMembers)
        .where(and(eq(projectMembers.projectId, projectId), eq(projectMembers.owner, true))).get()
      if (!admin && owner?.id !== userId) forbidden()
      if (owner?.id === targetId) throw new StudioError('OWNER_REQUIRED')
      if (!db.select({ id: users.id }).from(users).where(eq(users.id, targetId)).get()) throw new StudioError('NOT_FOUND')
      if (enabled) {
        db.insert(projectMembers).values({ projectId, userId: targetId }).onConflictDoNothing().run()
      } else {
        db.delete(projectMembers).where(and(eq(projectMembers.projectId, projectId),
          eq(projectMembers.userId, targetId), eq(projectMembers.owner, false))).run()
      }
    },
    schedule(projectId, index, start, end) {
      requireProject(projectId)
      if (!validIndex(index) || !date.safeParse(start).success || !date.safeParse(end).success || start > end) {
        throw new StudioError('INVALID_STAGE')
      }
      db.transaction(tx => {
        const changed = tx.update(projectStages).set({ start, end })
          .where(and(eq(projectStages.projectId, projectId), eq(projectStages.index, index))).run()
        if (!changed.changes) throw new StudioError('NOT_FOUND')
        touch(tx, projectId)
      })
    },
    complete(projectId, index) {
      requireProject(projectId)
      if (!validIndex(index)) throw new StudioError('INVALID_STAGE')
      db.transaction(tx => {
        const current = tx.select({ index: projectStages.index }).from(projectStages)
          .where(and(eq(projectStages.projectId, projectId), isNull(projectStages.completedAt)))
          .orderBy(projectStages.index).limit(1).get()
        if (current?.index !== index) throw new StudioError('STAGE_CONFLICT')
        const member = tx.select({ name: users.name }).from(users).where(eq(users.id, userId)).get()
        if (!member) forbidden()
        tx.update(projectStages).set({
          completedAt: Date.now(), completedBy: sanitize(member.name), completedUserId: userId,
        }).where(and(eq(projectStages.projectId, projectId), eq(projectStages.index, index))).run()
        touch(tx, projectId)
      }, { behavior: 'immediate' })
    },
    canReadTrace(traceId) {
      const visible = db.select({ id: conversations.id }).from(conversations).where(chatFilter)
      return !!db.select({ id: traces.traceId }).from(traces).where(and(eq(traces.traceId, traceId),
        or(admin ? isNull(traces.conversationId) : undefined, inArray(traces.conversationId, visible)))).get()
    },
  }

  return { userId, admin, projectFilter, chatFilter, requireProject, requireChat, collaboration }
}

export type Access = ReturnType<typeof createAccess>

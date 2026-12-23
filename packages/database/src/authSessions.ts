import { createHash } from 'node:crypto'
import { and, eq, gt, lt } from 'drizzle-orm'
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3'
import type { AuthSessionRepository, User } from '@studio/shared'
import { authSessions, users } from './schema'

const hash = (token: string) => createHash('sha256').update(token).digest('hex')

export function createAuthSessions(db: BetterSQLite3Database): AuthSessionRepository {
  return {
    save(token, user, revision, expiresAt) {
      db.insert(authSessions).values({ tokenHash: hash(token), userId: user.id, revision, expiresAt, createdAt: Date.now() })
        .onConflictDoUpdate({ target: authSessions.tokenHash, set: { userId: user.id, revision, expiresAt } }).run()
    },
    get(token) {
      const row = db.select({ session: authSessions, user: users }).from(authSessions)
        .innerJoin(users, eq(authSessions.userId, users.id))
        .where(and(eq(authSessions.tokenHash, hash(token)), gt(authSessions.expiresAt, Date.now()))).get()
      if (!row) return null
      const user: User = { id: row.user.id, name: row.user.name, provider: row.user.provider, admin: row.user.provider === 'admin' }
      return { user, revision: row.session.revision, expiresAt: row.session.expiresAt }
    },
    delete(token) { db.delete(authSessions).where(eq(authSessions.tokenHash, hash(token))).run() },
    sweep(now) { db.delete(authSessions).where(lt(authSessions.expiresAt, now)).run() }
  }
}

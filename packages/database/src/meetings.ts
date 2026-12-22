import { randomUUID } from 'node:crypto'
import {
  FactsSchema, MeetingInput, ProfileInput, StudioError, SummarySchema,
  type Meeting, type MeetingRepository,
} from '@studio/shared'
import { and, desc, eq, isNotNull, sql } from 'drizzle-orm'
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3'
import { meetings, profiles, summaries } from './schema'

export function createMeetingRepository(
  db: BetterSQLite3Database, sanitize: <T>(value: T) => T,
): MeetingRepository {
  function read(row: typeof meetings.$inferSelect): Meeting {
    const data = sanitize(row)
    return { ...data, facts: data.facts === null ? null : FactsSchema.parse(data.facts) }
  }

  function updateMeeting(
    connection: BetterSQLite3Database, id: string, revision: number, patch: Partial<typeof meetings.$inferInsert>,
  ) {
    const row = connection.update(meetings).set({ ...patch, revision: revision + 1, updatedAt: Date.now() })
      .where(and(eq(meetings.id, id), eq(meetings.revision, revision))).returning().get()
    if (!row) {
      const exists = connection.select({ id: meetings.id }).from(meetings).where(eq(meetings.id, id)).get()
      throw new StudioError(exists ? 'VERSION_CONFLICT' : 'NOT_FOUND')
    }
    return read(row)
  }

  return {
    create(input) {
      const now = Date.now()
      return read(db.insert(meetings).values({
        ...MeetingInput.parse(sanitize(input)), id: randomUUID(), createdAt: now, updatedAt: now,
      }).returning().get())
    },
    get(id) {
      const row = db.select().from(meetings).where(eq(meetings.id, id)).get()
      return row ? read(row) : null
    },
    list(offset, limit) {
      return db.select({
        id: meetings.id, title: meetings.title, revision: meetings.revision,
        createdAt: meetings.createdAt, updatedAt: meetings.updatedAt,
        factsReady: sql<boolean>`${meetings.facts} is not null`.mapWith(Boolean),
      }).from(meetings).orderBy(desc(meetings.updatedAt), desc(meetings.id))
        .limit(limit).offset(offset).all().map(row => sanitize(row))
    },
    replace(id, revision, input) {
      return updateMeeting(db, id, revision, { ...MeetingInput.parse(sanitize(input)), facts: null })
    },
    saveFacts(id, revision, facts) {
      const parsed = FactsSchema.parse(sanitize(facts))
      return db.transaction(tx => {
        const meeting = updateMeeting(tx, id, revision, { facts: parsed })
        if (parsed.some(f => !meeting.rawMinutes.includes(f.source))) throw new StudioError('INVALID_FACTS')
        return meeting
      })
    },
    updateProfile(role, input) {
      const { revision, ...fields } = ProfileInput.parse(sanitize(input))
      const row = db.update(profiles).set({ ...fields, revision: revision + 1, updatedAt: Date.now() })
        .where(and(eq(profiles.role, role), eq(profiles.revision, revision))).returning({ role: profiles.role }).get()
      if (!row) {
        const exists = db.select({ role: profiles.role }).from(profiles).where(eq(profiles.role, role)).get()
        throw new StudioError(exists ? 'VERSION_CONFLICT' : 'NOT_FOUND')
      }
      return { ...fields, revision: revision + 1, role }
    },
    cached(key) {
      const row = db.select({ summary: summaries.summary }).from(summaries)
        .innerJoin(meetings, eq(meetings.id, summaries.meetingId))
        .innerJoin(profiles, eq(profiles.role, summaries.role))
        .where(and(
          eq(summaries.meetingId, key.meetingId), eq(summaries.role, key.role),
          eq(summaries.projectionVersion, sanitize(key.projectionVersion)),
          eq(summaries.meetingRevision, key.meetingRevision), eq(meetings.revision, key.meetingRevision),
          eq(summaries.profileRevision, key.profileRevision), eq(profiles.revision, key.profileRevision),
          isNotNull(meetings.facts),
        )).get()
      return row ? SummarySchema.safeParse(sanitize(row.summary)).data ?? null : null
    },
    saveSummary(key, summary) {
      const parsed = SummarySchema.parse(sanitize(summary))
      db.transaction(tx => {
        const current = tx.select({
          meetingRevision: meetings.revision, profileRevision: profiles.revision, facts: meetings.facts,
        }).from(meetings).innerJoin(profiles, eq(profiles.role, key.role))
          .where(eq(meetings.id, key.meetingId)).get()
        if (!current) throw new StudioError('NOT_FOUND')
        if (current.meetingRevision !== key.meetingRevision || current.profileRevision !== key.profileRevision ||
            current.facts === null) throw new StudioError('VERSION_CONFLICT')
        const ids = new Set(FactsSchema.parse(sanitize(current.facts))
          .filter(f => f.target_roles.includes(key.role)).map(f => f.id))
        for (const item of Object.values(parsed).flat()) {
          if (item.factIds.some(id => !ids.has(id))) throw new StudioError('INVALID_SUMMARY')
        }
        const values = {
          meetingRevision: key.meetingRevision, profileRevision: key.profileRevision,
          projectionVersion: sanitize(key.projectionVersion), summary: parsed, generatedAt: Date.now(),
        }
        tx.insert(summaries).values({ meetingId: key.meetingId, role: key.role, ...values })
          .onConflictDoUpdate({ target: [summaries.meetingId, summaries.role], set: values }).run()
      }, { behavior: 'immediate' })
    },
  }
}

import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Fact, Meeting, ProjectionKey, Role, Store, Summary } from '@studio/shared'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { openDatabase } from '../src'

const secret = 'synthetic-private-value'
const options = {
  details: true,
  sanitize: <T>(value: T): T => JSON.parse(JSON.stringify(value).replaceAll(secret, '[hidden]')),
}
const minutes = { title: 'Release', rawMinutes: 'Launch Friday. Monitor metrics.' }
const facts: Fact[] = [
  { id: 'f1', text: 'Friday', source: 'Launch Friday.', target_roles: ['frontend', 'ui', 'backend'] },
  { id: 'f2', text: 'Monitor metrics', source: 'Monitor metrics.', target_roles: ['backend'] },
]
const summary: Summary = { actions: [], dependencies: [], decisions: [{ text: 'Friday', factIds: ['f1'] }] }
const profile = { revision: 1, focus_areas: ['UI'], excluded_topics: [], response_bias: '' }

function key(m: Meeting, role: Role = 'frontend'): ProjectionKey {
  return { meetingId: m.id, role, meetingRevision: m.revision, profileRevision: 1, projectionVersion: 'v1' }
}

let store: Store
let initial: Meeting

beforeEach(() => {
  store = openDatabase(':memory:', options)
  initial = store.meetings.create(minutes)
})
afterEach(() => store.close())

test('distinguishes pending and empty facts without loading content into the list', () => {
  const repo = store.meetings
  expect(initial.facts).toBeNull()
  expect(repo.get(initial.id)).toEqual(initial)
  expect(repo.list(0, 1)).toEqual([{
    id: initial.id, title: initial.title, revision: 1, createdAt: initial.createdAt,
    updatedAt: initial.updatedAt, factsReady: false,
  }])
  expect(() => repo.saveSummary(key(initial), summary)).toThrow('VERSION_CONFLICT')
  const result = repo.saveFacts(initial.id, initial.revision, [])
  expect(result).toMatchObject({ facts: [], revision: 2 })
  expect(repo.list(0, 1)[0].factsReady).toBe(true)
  repo.create(minutes)
  expect(repo.list(0, 1)[0].id).not.toEqual(repo.list(1, 1)[0].id)
  expect(repo.get('missing')).toBeNull()
  expect(() => repo.saveFacts('missing', 1, [])).toThrow('NOT_FOUND')
  expect(() => repo.replace('missing', 1, minutes)).toThrow('NOT_FOUND')
})

test('invalidates old facts and rejects late writes after editing minutes', () => {
  const repo = store.meetings
  const first = repo.saveFacts(initial.id, initial.revision, facts)
  repo.saveSummary(key(first), summary)
  const next = repo.replace(first.id, first.revision, { ...minutes, rawMinutes: 'Change date.' })
  expect(next).toMatchObject({ facts: null, revision: 3 })
  expect(repo.cached(key(first))).toBeNull()
  expect(() => repo.replace(first.id, first.revision, minutes)).toThrow('VERSION_CONFLICT')
  expect(() => repo.saveFacts(first.id, first.revision, facts)).toThrow('VERSION_CONFLICT')
  expect(() => repo.saveSummary(key(first), summary)).toThrow('VERSION_CONFLICT')
  expect(repo.get(first.id)).toEqual(next)
})

test('re-extraction rolls back invalid facts and invalidates the cache only on success', () => {
  const repo = store.meetings
  const first = repo.saveFacts(initial.id, initial.revision, facts)
  repo.saveSummary(key(first), summary)
  expect(() => repo.saveFacts(first.id, first.revision, [{ ...facts[0], source: 'Fabricated' }]))
    .toThrow('INVALID_FACTS')
  expect(repo.get(first.id)).toEqual(first)
  expect(repo.cached(key(first))).toEqual(summary)
  const refreshed = repo.saveFacts(first.id, first.revision, [facts[1]])
  expect(refreshed.revision).toBe(first.revision + 1)
  expect(repo.cached(key(first))).toBeNull()
  expect(repo.cached(key(refreshed))).toBeNull()
  expect(() => repo.saveSummary(key(first), summary)).toThrow('VERSION_CONFLICT')
})

test('profile revision and projection version changes isolate cached summaries', () => {
  const repo = store.meetings
  const meeting = repo.saveFacts(initial.id, initial.revision, facts)
  const front = key(meeting)
  const back = key(meeting, 'backend')
  repo.saveSummary(front, summary)
  repo.saveSummary(back, summary)
  expect(repo.cached(front)).toEqual(summary)
  expect(repo.cached({ ...front, projectionVersion: 'v2' })).toBeNull()
  const current = repo.updateProfile('frontend', profile)
  expect(current).toEqual({ ...profile, role: 'frontend', revision: 2 })
  expect(store.getProfile('frontend')).toEqual(current)
  expect(repo.cached(front)).toBeNull()
  expect(repo.cached(back)).toEqual(summary)
  expect(() => repo.updateProfile('frontend', profile)).toThrow('VERSION_CONFLICT')
  const now = { ...front, profileRevision: 2 }
  repo.saveSummary(now, summary)
  expect(() => repo.saveSummary(front, summary)).toThrow('VERSION_CONFLICT')
  expect(repo.cached(now)).toEqual(summary)
  const updated = { ...now, projectionVersion: 'v2' }
  repo.saveSummary(updated, summary)
  expect(repo.cached(now)).toBeNull()
  expect(repo.cached(updated)).toEqual(summary)
})

test('refuses fabricated sources, duplicate IDs, missing roles and cross-role references', () => {
  const repo = store.meetings
  for (const rows of [
    [facts[0], facts[0]], [{ ...facts[0], source: 'Not in minutes' }],
    [{ ...facts[0], target_roles: [] }], [{ ...facts[0], target_roles: ['ui', 'ui'] as Role[] }],
  ]) {
    expect(() => repo.saveFacts(initial.id, 1, rows)).toThrow()
  }
  const meeting = repo.saveFacts(initial.id, 1, facts)
  for (const factIds of [[], ['f1', 'f1'], ['missing'], ['f2']]) {
    expect(() => repo.saveSummary(key(meeting), {
      ...summary, actions: [{ text: 'Unjustified', factIds }],
    })).toThrow()
  }
  expect(repo.cached(key(meeting))).toBeNull()
})

test('persists sanitized minutes, profile and references across restarts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'studio-meetings-'))
  const path = join(dir, 'meetings.sqlite')
  let disk = openDatabase(path, options)
  try {
    const repo = disk.meetings
    const created = repo.create({ title: secret, rawMinutes: secret })
    const meeting = repo.saveFacts(created.id, 1, [{ ...facts[0], source: secret, text: secret }])
    repo.updateProfile('ui', { ...profile, response_bias: secret })
    repo.saveSummary(key(meeting), { ...summary, actions: [{ text: secret, factIds: ['f1'] }] })
    disk.close()
    expect(readFileSync(path).includes(secret)).toBe(false)
    disk = openDatabase(path, options)
    expect(disk.meetings.get(created.id)).toMatchObject({
      title: '[hidden]', rawMinutes: '[hidden]', facts: [{ text: '[hidden]', source: '[hidden]' }],
    })
    expect(disk.getProfile('ui').response_bias).toEqual('[hidden]')
    expect(disk.meetings.cached(key(meeting))?.actions[0].text).toEqual('[hidden]')
  } finally {
    disk.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

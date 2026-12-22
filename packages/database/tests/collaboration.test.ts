import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { afterEach, expect, it, vi } from 'vitest'
import { stageNames, type Store, type User } from '@studio/shared'
import { openDatabase } from '../src'

const options = { details: true, sanitize: <T>(value: T) => value }
const ada: User = { id: 'user-a', name: 'A', provider: 'wecom', admin: false }
const ben: User = { id: 'user-b', name: 'B', provider: 'feishu', admin: false }
const cy: User = { id: 'user-c', name: 'C', provider: 'dingtalk', admin: false }
const folders: string[] = []
const stores: Store[] = []

function open(path = ':memory:') {
  const base = openDatabase(path, options)
  stores.push(base)
  const as = (user: User) => base.forUser(base.collaboration.upsertUser(user))
  return { base, owner: as(ada), member: as(ben), other: as(cy) }
}

afterEach(() => {
  vi.restoreAllMocks()
  for (const store of stores.splice(0)) store.close()
  for (const path of folders.splice(0)) rmSync(path, { recursive: true, force: true })
})

it('keeps project grants live and forbids escalation across team, task and schedule operations', () => {
  const { base, owner, member, other } = open()
  const id = owner.addProject('A', 'a').id
  const b = member.addProject('B', 'b').id
  const task = owner.progress.addTask(id, 'first')
  expect(base.listProjects()).toHaveLength(2)
  expect(owner.listProjects().map(p => p.id)).toEqual([id])
  expect(member.progress.overview().map(p => p.id)).toEqual([b])
  expect(other.progress.overview()).toHaveLength(0)
  expect(() => member.collaboration.access(id)).toThrow('NOT_FOUND')
  expect(() => member.progress.updateTask(id, task.id, { done: true })).toThrow('NOT_FOUND')
  expect(() => member.progress.deleteTask(id, task.id)).toThrow('NOT_FOUND')
  expect(() => member.progress.listTasks(id)).toThrow('NOT_FOUND')
  expect(() => member.progress.addTask(id, 'unapproved')).toThrow('NOT_FOUND')
  expect(() => member.progress.setStatus(id, 'blocked')).toThrow('NOT_FOUND')
  expect(() => other.collaboration.users()).toThrow('FORBIDDEN')
  expect(() => other.collaboration.upsertUser(ada)).toThrow('FORBIDDEN')
  expect(() => other.forUser(ada)).toThrow('FORBIDDEN')
  expect(() => base.forUser({ ...cy, id: 'missing' })).toThrow('FORBIDDEN')
  expect(() => base.forUser({ ...cy, id: 'admin' })).toThrow('FORBIDDEN')
  expect(() => base.forUser({ ...cy, admin: true })).toThrow('FORBIDDEN')
  expect(() => other.collaboration.complete(id, 0)).toThrow('NOT_FOUND')
  expect(() => other.collaboration.schedule(id, 0, '2027-01-01', '2027-02-01')).toThrow('NOT_FOUND')
  expect(() => base.collaboration.upsertUser({ ...ada, admin: true })).toThrow('FORBIDDEN')
  expect(() => base.collaboration.upsertUser({ ...ada, provider: 'feishu' })).toThrow('FORBIDDEN')
  expect(() => member.createConversation('ui', { mode: 'project', projectId: id })).toThrow('NOT_FOUND')
  expect(() => owner.collaboration.setMember(id, ada.id, false)).toThrow('OWNER_REQUIRED')
  expect(() => owner.collaboration.setMember(id, 'missing', true)).toThrow('NOT_FOUND')
  owner.collaboration.setMember(id, ben.id, true)
  owner.collaboration.setMember(id, ben.id, true)
  expect(member.collaboration.access(id)).toMatchObject({ canManage: false, ownerId: ada.id, members: [ada, ben] })
  expect(() => member.collaboration.setMember(id, cy.id, true)).toThrow('FORBIDDEN')
  expect(member.progress.updateTask(id, task.id, { done: true }).done).toBe(true)
  expect(owner.progress.overview()[0].percent).toBe(100)
  expect(owner.collaboration.access(id).stages.every(s => !s.completedAt)).toBe(true)
  base.collaboration.setMember(id, ben.id, false)
  expect(member.listProjects().map(p => p.id)).toEqual([b])
  expect(() => member.progress.listTasks(id)).toThrow('NOT_FOUND')
})

it('persists five inclusive calendar days, guards stage ordering and preserves the actor at completion', () => {
  vi.spyOn(Date, 'now').mockReturnValue(new Date(2028, 1, 28, 23, 59).getTime())
  const { owner, member, base } = open()
  const { id } = owner.addProject('A', 'a')
  owner.collaboration.setMember(id, ben.id, true)
  const stages = () => owner.collaboration.access(id).stages
  expect(stages().map(s => s.name)).toEqual(stageNames)
  expect(stages().map(s => s.start)).toEqual(['2028-02-28','2028-02-29','2028-03-01','2028-03-02','2028-03-03'])
  expect(stages().every(s => s.start === s.end)).toBe(true)
  member.collaboration.schedule(id, 1, '2028-02-29', '2028-03-05')
  expect(stages()[1].end).toBe('2028-03-05')
  for (const [a, b] of [['2027-02-29','2027-03-02'], ['2027-03-06','2027-03-01']]) {
    expect(() => owner.collaboration.schedule(id, 1, a, b)).toThrow('INVALID_STAGE')
  }
  expect(() => owner.collaboration.complete(id, 5)).toThrow('INVALID_STAGE')
  expect(() => owner.collaboration.complete(id, 1)).toThrow('STAGE_CONFLICT')
  member.collaboration.complete(id, 0)
  expect(() => owner.collaboration.complete(id, 0)).toThrow('STAGE_CONFLICT')
  base.collaboration.upsertUser({ ...ben, name: 'renamed' })
  owner.collaboration.setMember(id, ben.id, false)
  expect(stages()[0]).toMatchObject({ completedAt: Date.now(), completedBy: ben.name })
  expect(stages()[1].completedAt).toBeNull()
  for (let i = 1; i < stageNames.length; i++) owner.collaboration.complete(id, i)
  expect(stages().every(s => s.completedAt !== null)).toBe(true)
  expect(owner.progress.overview()[0].status).toBe('planned')
})

it('restricts histories, snapshots and traces to their creator with an active grant before pagination', async () => {
  const { owner, member, base } = open()
  const { id } = owner.addProject('A', 'a')
  owner.collaboration.setMember(id, ben.id, true)
  const binding = { mode: 'project', projectId: id } as const
  const convo = member.createConversation('ui', binding)
  const workflow = member.createConversation('ui', { mode: 'workflow', projectId: null })
  const personal = owner.createConversation('frontend', binding)
  for (const [store, chat] of [[member, convo], [member, workflow], [owner, personal]] as const) {
    store.append(chat, { id: 'msg-' + chat, role: 'user', text: 'private' })
  }
  const source = { conversationId: convo, userSeq: 1 }
  const trace = await member.tracer.startTrace(source)
  await trace.finish({ status: 'succeeded' }, source)
  const hidden = async (store: Store) => {
    expect(store.getRole(convo)).toBeNull()
    expect(store.getBinding(convo)).toBeNull()
    expect(() => store.history(convo)).toThrow('NOT_FOUND')
    expect(() => store.append(convo, { id: 'x', role: 'user', text: 'x' })).toThrow('NOT_FOUND')
    expect(() => store.listTraces(convo)).toThrow('NOT_FOUND')
    expect(() => store.getSnapshot(convo, 1)).toThrow('NOT_FOUND')
    expect(store.collaboration.canReadTrace(trace.traceId)).toBe(false)
    expect(await store.tracer.read(trace.traceId)).toBeNull()
  }
  await hidden(owner)
  await hidden(base)
  expect(owner.listConversations(0, 1).map(c => c.id)).toEqual([personal])
  expect(member.listConversations(0, 1, { projectId: id }).map(c => c.id)).toEqual([convo])
  expect(member.collaboration.canReadTrace(trace.traceId)).toBe(true)
  expect(owner.progress.overview()[0].conversationCount).toBe(1)
  expect(base.listProjects()[0].conversationCount).toBe(0)
  const background = await base.tracer.startTrace({ conversationId: null, userSeq: null })
  expect(base.collaboration.canReadTrace(background.traceId)).toBe(true)
  expect(member.collaboration.canReadTrace(background.traceId)).toBe(false)
  owner.collaboration.setMember(id, ben.id, false)
  await hidden(member)
  expect(member.listConversations(0, 1).map(c => c.id)).toEqual([workflow])
  expect(() => member.bindProject(workflow, id)).toThrow('FORBIDDEN')
})

it('upgrades the existing database without sharing original projects, messages or traces', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'studio-collaboration-'))
  folders.push(folder)
  const dir = new URL('../migrations/', import.meta.url)
  const journal = JSON.parse(readFileSync(new URL('meta/_journal.json', dir), 'utf8'))
  const entries = journal.entries.slice(0, 3)
  mkdirSync(join(folder, 'meta'))
  writeFileSync(join(folder, 'meta/_journal.json'), JSON.stringify({ ...journal, entries }))
  for (const { tag } of entries) copyFileSync(new URL(tag + '.sql', dir), join(folder, tag + '.sql'))
  const dbPath = join(folder, 'db.sqlite')
  const db = new Database(dbPath)
  try {
    migrate(drizzle(db), { migrationsFolder: folder })
    db.exec(`
      INSERT INTO user_memory_profiles VALUES ('ui','[]','[]','',1,1);
      INSERT INTO projects (id,name,path,created_at) VALUES ('p','Old','local',1000);
      INSERT INTO conversations VALUES ('c','ui','',10,20,'p','project');
      INSERT INTO messages VALUES ('u','c',1,'user','{"id":"u","role":"user","text":"old"}',20);
      INSERT INTO traces VALUES ('t','c',1,'succeeded',20,30);
      INSERT INTO spans VALUES ('s','t',NULL,'AgentRun','{"step":0}','succeeded',20,30);
    `)
  } finally { db.close() }
  const { base, owner } = open(dbPath)
  expect(base.collaboration.access('p')).toMatchObject({ ownerId: 'admin', canManage: true })
  expect(base.collaboration.access('p').stages.length).toBe(5)
  expect(base.history('c')[0].message).toMatchObject({ text: 'old' })
  expect(await base.tracer.read('t')).toMatchObject({ traceId: 't' })
  expect(owner.listProjects()).toHaveLength(0)
  expect(owner.listConversations(0, 5)).toHaveLength(0)
  expect(await owner.tracer.read('t')).toBeNull()
  base.collaboration.setMember('p', ada.id, true)
  expect(owner.listProjects()).toHaveLength(1)
  expect(() => owner.history('c')).toThrow('NOT_FOUND')
  expect(() => owner.bindProject('c', 'p')).toThrow('FORBIDDEN')
  expect(() => owner.meetings.list(0, 1)).toThrow('FORBIDDEN')
  expect(() => owner.getProfile('ui')).toThrow('FORBIDDEN')
  expect(() => owner.tokenUsage(0, 1)).toThrow('FORBIDDEN')
})

import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { openDatabase } from '../src'

const options = { details: true, sanitize: <T>(value: T) => value }
let folder: string
let path: string
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'studio-progress-'))
  path = join(folder, 'test.sqlite')
})
afterEach(() => {
  vi.restoreAllMocks()
  rmSync(folder, { recursive: true, force: true })
})

it('adds progress in place to the previous schema, retaining all bindings, triggers and usage', () => {
  const dir = new URL('../migrations/', import.meta.url)
  const journal = JSON.parse(readFileSync(new URL('meta/_journal.json', dir), 'utf8'))
  mkdirSync(join(folder, 'meta'))
  const entries = journal.entries.slice(0, 2)
  writeFileSync(join(folder, 'meta/_journal.json'), JSON.stringify({ ...journal, entries }))
  for (const { tag } of entries) copyFileSync(new URL(tag + '.sql', dir), join(folder, tag + '.sql'))
  const old = new Database(path)
  try {
    migrate(drizzle(old), { migrationsFolder: folder })
    old.exec(`
      INSERT INTO user_memory_profiles VALUES ('ui','[]','[]','',1,1);
      INSERT INTO projects VALUES ('p','Name','local',5);
      INSERT INTO conversations VALUES ('c','ui','',10,20,'p','project');
      INSERT INTO messages VALUES ('u','c',1,'user','{"id":"u","text":"hello","role":"user"}',20);
      INSERT INTO traces VALUES ('t','c',1,'succeeded',20,30);
      INSERT INTO spans VALUES ('s','t',NULL,'AgentRun','{"step":0}', 'succeeded',20,30);
      INSERT INTO token_ledger VALUES ('call',28,2,6);
    `)
  } finally { old.close() }
  const store = openDatabase(path, options)
  try {
    expect(store.progress.overview()).toEqual([{
      defaultBotId: null, baselineBranch: null, protectLargeFiles: true,
      id: 'p', name: 'Name', path: 'local', createdAt: 5, conversationCount: 1,
      lastActivityAt: 20, status: 'planned', done: 0, total: 0, percent: null,
    }])
    expect(store.history('c')[0].message).toMatchObject({ text: 'hello' })
    expect(store.getBinding('c')).toEqual({ mode: 'project', projectId: 'p' })
    expect(store.listTraces('c')[0].traceId).toEqual('t')
    expect(store.tokenUsage(0, 50).used).toBe(8)
    const task = store.progress.addTask('p', 'first')
    store.progress.updateTask('p', task.id, { done: true })
    store.progress.setStatus('p', 'blocked')
  } finally { store.close() }
  const db = new Database(path)
  try {
    expect(db.pragma('foreign_key_check')).toEqual([])
    expect(() => db.exec("UPDATE conversations SET project_id=NULL, mode='workflow' WHERE id='c'")).toThrow(/immutable/)
    expect(() => db.exec("UPDATE spans SET span_id='other' WHERE span_id='s'")).toThrow(/immutable/)
    expect(() => db.exec("UPDATE projects SET status='other'")).toThrow(/project_status/)
  } finally { db.close() }
  const reopened = openDatabase(path, options)
  try {
    expect(reopened.progress.listTasks('p')).toMatchObject([{ title: 'first', done: true }])
    expect(reopened.progress.overview()[0]).toMatchObject({ percent: 100, status: 'blocked' })
  } finally { reopened.close() }
})

it('aggregates independent task and chat totals and tracks the latest project change', () => {
  const store = openDatabase(path, options)
  try {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(100)
    const a = store.addProject('A', 'A').id
    const b = store.addProject('B', 'B').id
    clock.mockReturnValue(120)
    const tasks = ['one', 'two', 'three'].map(t => store.progress.addTask(a, t))
    store.progress.updateTask(a, tasks[0].id, { done: true })
    clock.mockReturnValue(140)
    const chats = ['first','second'].map(id => {
      const c = store.createConversation('frontend', { mode: 'project', projectId: a })
      store.append(c, { role: 'user', id, text: id })
      return c
    })
    clock.mockReturnValue(170)
    store.createConversation('ui', { mode: 'project', projectId: a })
    const conversation = store.createConversation('ui', { mode: 'workflow', projectId: null })
    store.append(conversation, { role: 'user', id: 'q', text: 'workflow' })
    expect(store.progress.overview()).toMatchObject([
      { id: a, total: 3, done: 1, percent: 33, lastActivityAt: 140, conversationCount: 2 },
      { id: b, total: 0, done: 0, percent: null, lastActivityAt: 100, conversationCount: 0 },
    ])
    expect(store.listConversations(0, 5, { projectId: a }).map(c => c.id).sort()).toEqual(chats.sort())
    expect(store.listConversations(0, 5, { projectId: b })).toEqual([])
    expect(store.listConversations(0, 5, { mode: 'workflow' })).toMatchObject([{ id: conversation }])
    store.progress.setStatus(b, 'active')
    expect(store.progress.overview()[0]).toMatchObject({ id: b, lastActivityAt: 170 })
    clock.mockReturnValue(180)
    expect(() => store.progress.deleteTask(b, tasks[0].id)).toThrow('NOT_FOUND')
    expect(store.progress.overview()[0].lastActivityAt).toEqual(170)
    store.progress.deleteTask(a, tasks[2].id)
    expect(store.progress.overview()[0]).toMatchObject({ id: a, lastActivityAt: 180, percent: 50 })
  } finally { store.close() }
})

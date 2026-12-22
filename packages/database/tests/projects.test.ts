import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import type { SpanData } from '@studio/shared'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { openDatabase } from '../src'

const options = { details: true, sanitize: <T>(value: T) => value }
const source = { conversationId: null, userSeq: null }
const usage: SpanData['LLMGeneration'] = {
  attempt: 1, purpose: 'main', model: 'test', requestId: 'fixture',
  rawOutput: 'private-output', ttftMs: 1, reasoningSummary: null,
  usage: { inputTokens: 40, outputTokens: 2, cachedInputTokens: 6, cacheHit: true, estimatedCostUsd: null }
}
let folder: string
let dbPath: string
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'studio-projects-'))
  dbPath = join(folder, 'test.sqlite')
})
afterEach(() => rmSync(folder, { recursive: true, force: true }))

test('binds project sessions once, rejects invalid combinations, and counts only started sessions', () => {
  const store = openDatabase(dbPath, options)
  try {
    const a = store.addProject('A', folder)
    const b = store.addProject('B', tmpdir())
    expect(() => store.addProject('Alias', folder)).toThrow('PROJECT_EXISTS')
    const id = store.createConversation('ui', { mode: 'project', projectId: a.id })
    const workflow = store.createConversation('ui', { mode: 'workflow', projectId: null })
    expect(store.getBinding(workflow)).toEqual({ mode: 'workflow', projectId: null })
    expect(() => store.createConversation('ui', { mode: 'workflow', projectId: a.id })).toThrow('INVALID_BINDING')
    expect(() => store.createConversation('ui', { mode: 'project', projectId: null })).toThrow('INVALID_BINDING')
    expect(() => store.createConversation('ui', { mode: 'legacy', projectId: null })).toThrow('INVALID_BINDING')
    expect(() => store.createConversation('ui', { mode: 'project', projectId: 'absent' })).toThrow('NOT_FOUND')
    expect(() => store.bindProject(id, b.id)).toThrow('BINDING_LOCKED')
    expect(() => store.bindProject(workflow, a.id)).toThrow('BINDING_LOCKED')
    expect(() => store.bindProject('absent', a.id)).toThrow('NOT_FOUND')
    expect(store.listProjects().every(p => p.conversationCount === 0)).toBe(true)
    for (const seq of [1, 2]) store.append(id, { id: 'q' + seq, role: 'user', text: 'title' })
    expect(store.listConversations(0, 5)).toMatchObject([{ id, mode: 'project', projectId: a.id }])
    expect(store.listProjects().find(p => p.id === a.id)?.conversationCount).toBe(1)
    expect(store.listProjects().find(p => p.id === b.id)?.conversationCount).toBe(0)
  } finally { store.close() }
})

function legacyDatabase() {
  const folderURL = new URL('../migrations/', import.meta.url)
  const journal = JSON.parse(readFileSync(new URL('meta/_journal.json', folderURL), 'utf8'))
  mkdirSync(join(folder, 'meta'))
  writeFileSync(join(folder, 'meta/_journal.json'), JSON.stringify({ ...journal, entries: [journal.entries[0]] }))
  copyFileSync(new URL('0000_initial.sql', folderURL), join(folder, '0000_initial.sql'))
  const db = new Database(dbPath)
  try {
    migrate(drizzle(db), { migrationsFolder: folder })
    db.exec(`
      INSERT INTO user_memory_profiles VALUES ('ui', '[]', '[]', '', 1, 1);
      INSERT INTO conversations VALUES ('c', 'ui', '', 1, 1);
      INSERT INTO messages VALUES ('q', 'c', 1, 'user', '{"id":"q","role":"user","text":"old"}', 1);
      INSERT INTO context_snapshots VALUES ('c', 1, 1, '{"rules":[],"facts":["old"],"progress":[],"todos":[]}', 1);
      INSERT INTO traces VALUES ('t', 'c', 1, 'succeeded', 1, 10);
      INSERT INTO spans VALUES ('r', 't', NULL, 'AgentRun', '{"data":{},"step":0}', 'succeeded', 1, 10);
      INSERT INTO spans VALUES ('s', 't', 'r', 'LLMGeneration', '{"step":1,"data":{"usage":{"inputTokens":3,"outputTokens":5}}}', 'succeeded', 2, 4);
      INSERT INTO spans VALUES ('h', 't', 'r', 'LLMGeneration', '{"step":2,"data":null,"omitted":"disabled"}', 'succeeded', 5, 9);
    `)
  } finally { db.close() }
}

test('migrates legacy messages, snapshots, traces and usage in place and permits only one project assignment', async () => {
  legacyDatabase()
  const store = openDatabase(dbPath, options)
  try {
    expect(store.getBinding('c')).toEqual({ mode: 'legacy', projectId: null })
    expect(store.history('c')[0].message).toMatchObject({ text: 'old' })
    expect(store.getSnapshot('c', 1)?.slots.facts).toEqual(['old'])
    expect((await store.tracer.read('t'))?.spans).toHaveLength(3)
    expect(store.tokenUsage(4, 9)).toEqual({ used: 8, unknown: 0 })
    expect(store.tokenUsage(9, 10)).toEqual({ used: 0, unknown: 1 })
    const project = store.addProject('demo', folder)
    store.bindProject('c', project.id)
    expect(store.getBinding('c')).toEqual({ mode: 'project', projectId: project.id })
    expect(() => store.bindProject('c', project.id)).toThrow('BINDING_LOCKED')
  } finally { store.close() }

  const check = new Database(dbPath)
  try {
    expect(check.pragma('foreign_key_check')).toEqual([])
    expect(() => check.exec("UPDATE conversations SET mode='workflow', project_id=NULL WHERE id='c'")).toThrow(/immutable/)
    expect(() => check.exec("UPDATE spans SET parent_span_id='h' WHERE span_id='s'")).toThrow(/immutable/)
  } finally { check.close() }
})

test('accounts once even if trace details are disabled and preserves partial and interrupted usage', async () => {
  const db = openDatabase(dbPath, { ...options, details: false })
  try {
    const root = await db.tracer.startTrace(source)
    const span = await db.tracer.startSpan(root, 'LLMGeneration', 1, usage)
    await span.finish({ status: 'succeeded' }, usage)
    await span.finish({ status: 'succeeded' }, usage)
    const partial = await db.tracer.startSpan(root, 'LLMGeneration', 2, usage)
    await partial.finish({ status: 'failed', code: 'FAIL', message: 'unavailable' }, {
      ...usage, usage: { ...usage.usage, outputTokens: null }
    })
    await db.tracer.startSpan(root, 'LLMGeneration', 3, usage)
    await root.finish({ status: 'cancelled', code: 'STOP', message: 'stop' }, source)
    const orphan = await db.tracer.startTrace(source)
    await db.tracer.startSpan(orphan, 'LLMGeneration', 1, usage)
    expect(db.tokenUsage(0, Date.now() + 1)).toEqual({ used: 82, unknown: 2 })
  } finally { db.close() }
  expect(readFileSync(dbPath).includes('private-output')).toBe(false)
  const reopened = openDatabase(dbPath, options)
  try {
    expect(reopened.tokenUsage(0, Date.now() + 1)).toEqual({ used: 82, unknown: 3 })
  } finally { reopened.close() }
})

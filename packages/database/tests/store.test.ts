import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { openDatabase } from '../src'

const secret = 'synthetic-sensitive-value'
const options = {
  details: true,
  sanitize: <T>(value: T): T => JSON.parse(JSON.stringify(value).replaceAll(secret, '[hidden]')),
}
const skill = { name: 'example', injectedContent: secret }
const background = { conversationId: null, userSeq: null }
const slots = { rules: ['rule'], facts: [secret], progress: [], todos: [] }
let dir: string
let path: string
let store: ReturnType<typeof openDatabase>

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'studio-db-'))
  path = join(dir, 'test.sqlite')
  store = openDatabase(path, options)
})
afterEach(() => {
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

test('persists messages in sequence and scopes snapshots by conversation and profile revision', () => {
  const a = store.createConversation('frontend')
  const b = store.createConversation('ui')
  expect(store.getRole(a)).toBe('frontend')
  expect(store.getRole(b)).toBe('ui')
  expect(store.getRole('unknown')).toBeNull()
  expect(store.getProfile('backend')).toEqual({
    role: 'backend', focus_areas: [], excluded_topics: [], response_bias: '', revision: 1,
  })
  expect(store.append(a, { id: 'u', role: 'user', text: secret })).toBe(1)
  expect(store.append(a, { id: 'a', role: 'assistant', text: 'ok', calls: [] })).toBe(2)
  expect(store.append(b, { id: 'b', role: 'user', text: 'hello' })).toBe(1)
  store.saveSnapshot(a, 1, 2, slots)
  expect(() => store.saveSnapshot(a, 1, 2, { ...slots, rules: [null as never] })).toThrow()
  expect(() => store.saveSnapshot(b, 1, 2, slots)).toThrow()
  store.close()
  expect(readFileSync(path).includes(secret)).toBe(false)
  store = openDatabase(path, options)
  expect(store.history(a, 1)).toMatchObject([{ seq: 2, message: { text: 'ok' } }])
  expect(store.history(a, 0, 1)).toMatchObject([{ seq: 1 }])
  expect(store.history(a)[0]?.message).toMatchObject({ text: '[hidden]' })
  expect(store.getSnapshot(a, 1)).toEqual({ throughSeq: 2, slots: options.sanitize(slots) })
  expect(store.getSnapshot(b, 1)).toBeNull()
  expect(store.getSnapshot(a, 2)).toBeNull()
})

test('root termination is atomic and idempotent, closing unfinished children', async () => {
  const conversationId = store.createConversation('ui')
  const userSeq = store.append(conversationId, { id: 'u', role: 'user', text: 'hello' })
  const source = { conversationId, userSeq }
  const { tracer } = store
  const root = await tracer.startTrace(source)
  const node = await tracer.startSpan(root, 'SkillActivation', 1, skill)
  await root.finish({ status: 'cancelled', code: 'ABORT', message: secret }, source)
  await root.finish({ status: 'succeeded' }, source)
  await node.finish({ status: 'succeeded' }, skill)
  await expect(tracer.startSpan(root, 'SkillActivation', 2, skill)).rejects.toThrow('TRACE_NOT_RUNNING')
  const trace = await tracer.read(root.traceId)
  expect(trace).toMatchObject({
    ...source, status: 'cancelled',
    spans: [
      { status: 'cancelled', kind: 'AgentRun', code: 'ABORT', message: '[hidden]', parentSpanId: null },
      { status: 'cancelled', parentSpanId: root.spanId, data: options.sanitize(skill), step: 1 },
    ],
  })
  expect(store.listTraces(conversationId)).toEqual([{ traceId: root.traceId, userSeq, status: 'cancelled' }])
  store.close()
  expect(readFileSync(path).includes(secret)).toBe(false)
})

test('rejects invalid trace sources, cross-trace links and span reparenting', async () => {
  const conversationId = store.createConversation('ui')
  const { tracer } = store
  const userSeq = store.append(conversationId, { id: 'a', role: 'assistant', text: '', calls: [] })
  await expect(tracer.startTrace({ conversationId, userSeq })).rejects.toThrow('INVALID_TRACE_SOURCE')
  expect(store.listTraces(conversationId)).toEqual([])
  const root = await tracer.startTrace(background)
  const other = await tracer.startTrace(background)
  await expect(tracer.startSpan({ traceId: root.traceId, spanId: other.spanId }, 'SkillActivation', 1, skill))
    .rejects.toThrow()
  const child = await tracer.startSpan(root, 'SkillActivation', 1, skill)
  const grandchild = await tracer.startSpan(child, 'SkillActivation', 1, skill)
  store.close()
  const raw = new Database(path)
  try {
    expect(() => raw.prepare('UPDATE spans SET parent_span_id=? WHERE span_id=?')
      .run(grandchild.spanId, child.spanId)).toThrow(/immutable/)
    expect(raw.pragma('foreign_key_check')).toEqual([])
  } finally {
    raw.close()
  }
})

test('a competing server cannot recover an active trace', async () => {
  const root = await store.tracer.startTrace(background)
  const result = execFileSync(process.execPath, [
    '--import', 'tsx', '--input-type=module', '-e',
    `import { openDatabase } from '@studio/database'
    try {
      const db = openDatabase(process.argv[1], { details: true, sanitize: v => v })
      db.close()
    } catch (error) {
      console.log(error.code)
    }`,
    path,
  ], { cwd: new URL('../', import.meta.url), encoding: 'utf8', timeout: 5000 })
  expect(result.trim()).toBe('SQLITE_BUSY')
  expect((await store.tracer.read(root.traceId))?.status).toBe('running')
  await root.finish({ status: 'succeeded' }, background)
})

test('after restart only interrupted nodes fail and completed nodes are kept', async () => {
  const root = await store.tracer.startTrace(background)
  const done = await store.tracer.startSpan(root, 'SkillActivation', 1, skill)
  await done.finish({ status: 'succeeded' }, skill)
  await store.tracer.startSpan(root, 'SkillActivation', 2, skill)
  store.close()
  store = openDatabase(path, options)
  const result = await store.tracer.read(root.traceId)
  expect(result).toMatchObject({
    status: 'failed', endedAtMs: expect.any(Number),
    spans: [
      { status: 'failed', code: 'INTERRUPTED' },
      { status: 'succeeded', data: options.sanitize(skill) },
      { status: 'failed', code: 'INTERRUPTED' },
    ],
  })
})

test('disabled details are neither persisted nor returned for older traces', async () => {
  const previous = await store.tracer.startTrace(background)
  await previous.finish({ status: 'succeeded' }, background)
  store.close()
  store = openDatabase(path, { ...options, details: false })
  expect((await store.tracer.read(previous.traceId))?.spans[0]).toMatchObject({ data: null, omitted: 'disabled' })
  const root = await store.tracer.startTrace(background)
  const value = 'disabled-sensitive-value'
  await store.tracer.startSpan(root, 'SkillActivation', 1, { ...skill, injectedContent: value })
  await root.finish({ status: 'failed', code: 'FAIL', message: value }, background)
  store.close()
  expect(readFileSync(path).includes(value)).toBe(false)
  store = openDatabase(path, options)
  expect((await store.tracer.read(root.traceId))?.spans).toMatchObject([
    { status: 'failed', data: null, omitted: 'disabled' },
    { status: 'failed', data: null, omitted: 'disabled' },
  ])
})

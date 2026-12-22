import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { parseConfig } from '@studio/config'
import type { Project, ProjectProgress, Provider } from '@studio/shared'
import { createServer } from '../src'

const config = parseConfig({
  protocol: 'openai', models: { main: 'mock' }, API_KEY: 'synthetic-model-credential',
  API_URL: 'https://mock.invalid', trace: { enabled: false, logLevel: 'silent' }
})
const provider: Provider = async ({ onRequest }) => {
  await onRequest('{}')
  return {
    text: 'test', calls: [], generation: {
      rawOutput: 'test', ttftMs: 1, reasoningSummary: null,
      usage: { inputTokens: 4, outputTokens: 1, cachedInputTokens: null, cacheHit: null, estimatedCostUsd: null }
    }
  }
}

let app: ReturnType<typeof createServer>
let folder: string

beforeEach(() => {
  app = createServer({ fixture: true, config, provider, database: ':memory:' })
  folder = mkdtempSync(join(tmpdir(), 'studio-progress-'))
})
afterEach(async () => {
  await app.close()
  rmSync(folder, { recursive: true, force: true })
})

function request(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, payload?: object) {
  return app.inject({ method, url: '/api/' + path, payload })
}
async function project(name: string) {
  const path = join(folder, name)
  mkdirSync(path)
  return (await request('POST', 'projects', { path, name })).json<Project>()
}

it('keeps status independent of task completion and does not expose unredacted titles', async () => {
  const { id } = await project('example')
  const tasks = 'projects/' + id + '/tasks'
  const summary = async () => (await request('GET', 'projects/overview')).json<ProjectProgress[]>()[0]
  expect(await summary()).toMatchObject({ id, percent: null, total: 0, done: 0, status: 'planned' })
  expect((await request('GET', tasks)).json()).toEqual([])
  const created = await request('POST', tasks, { title: '  Follow up  ' })
  expect(created.statusCode).toBe(201)
  const item = tasks + '/' + created.json().id
  expect(created.json()).toMatchObject({ title: 'Follow up', done: false, projectId: id })
  expect((await request('PATCH', 'projects/' + id, { status: 'paused' })).json())
    .toMatchObject({ percent: 0, done: 0, total: 1, status: 'paused' })
  await request('PATCH', item, { done: true })
  const renamed = await request('PATCH', item, { title: 'redact ' + config.API_KEY })
  expect(renamed.body).not.toContain(config.API_KEY)
  expect((await request('GET', tasks)).body).not.toContain(config.API_KEY)
  expect(await summary()).toMatchObject({ percent: 100, total: 1, done: 1, status: 'paused' })
  expect((await request('DELETE', item)).json()).toEqual({ ok: true })
  expect(await summary()).toMatchObject({ percent: null, total: 0, done: 0, status: 'paused' })
})

it('rejects invalid states, blank tasks, foreign updates and cross-project deletes', async () => {
  const a = await project('a')
  const b = await project('b')
  const tasks = 'projects/' + a.id + '/tasks'
  for (const payload of [{ title: ' ' }, { title: '\0' }, { title: 'a'.repeat(257) }, { title: 'valid', done: true }]) {
    expect((await request('POST', tasks, payload)).statusCode).toBe(400)
  }
  const task = (await request('POST', tasks, { title: 'only in A' })).json()
  const item = tasks + '/' + task.id
  for (const payload of [{}, { done: 1 }, { title: '' }, { projectId: b.id }]) {
    expect((await request('PATCH', item, payload)).statusCode).toBe(400)
  }
  for (const payload of [{ status: 'incomplete' }, { status: 'active', percent: 100 }]) {
    expect((await request('PATCH', 'projects/' + a.id, payload)).statusCode).toBe(400)
  }
  const forbidden = 'projects/' + b.id + '/tasks/' + task.id
  expect((await request('PATCH', forbidden, { done: true })).statusCode).toBe(404)
  expect((await request('DELETE', forbidden)).statusCode).toBe(404)
  expect((await request('GET', tasks)).json()).toEqual([task])
  expect((await request('GET', 'projects/' + crypto.randomUUID() + '/tasks')).statusCode).toBe(404)
})

it('pages within the selected project before applying a limit, with separate workflow and legacy groups', async () => {
  const a = await project('a')
  const b = await project('b')
  const ids: string[] = []
  for (const projectId of [a.id, b.id, a.id, null]) {
    const mode = projectId ? 'project' : 'workflow'
    const { conversationId } = (await request('POST', 'conversations', { projectId, mode, role: 'ui' })).json()
    await request('POST', 'chat', { conversationId, text: 'test' })
    if (projectId === a.id) ids.push(conversationId)
  }
  const path = 'conversations?projectId=' + a.id
  const first = (await request('GET', path + '&limit=1')).json()
  const second = (await request('GET', path + '&limit=1&offset=1')).json()
  expect(first.nextOffset).toBe(1)
  expect(second.nextOffset).toBeNull()
  expect([first.items[0].id, second.items[0].id].sort()).toEqual(ids.sort())
  expect((await request('GET', 'conversations?mode=workflow')).json().items).toMatchObject([{ mode: 'workflow' }])
  expect((await request('GET', 'conversations?mode=legacy')).json().items).toEqual([])
  expect((await request('GET', path + '&mode=workflow')).statusCode).toBe(400)
  expect((await request('GET', 'conversations?projectId=invalid')).statusCode).toBe(400)
})

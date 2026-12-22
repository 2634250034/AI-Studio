import { mkdtempSync, rmdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { parseConfig } from '@studio/config'
import { stageNames, type Provider, type User } from '@studio/shared'
import { createServer } from '../src'

const headers = { host: '127.0.0.1:4173', origin: 'http://127.0.0.1:4173' }
const config = parseConfig({
  protocol: 'openai', models: { main: 'test' }, API_KEY: 'test-credential', API_URL: 'https://mock.invalid',
  trace: { enabled: true, logLevel: 'silent' },
})
const provider: Provider = async ({ layers, onRequest, onDelta }) => {
  await onRequest(JSON.stringify(layers))
  const text = layers[2].skills[0]?.name === 'meeting-extract' ? '{"facts":[]}' : 'hello'
  onDelta(text)
  return { text, calls: [], generation: {
    rawOutput: text, reasoningSummary: null, ttftMs: 1,
    usage: { inputTokens: 5, outputTokens: 1, cacheHit: null, cachedInputTokens: null, estimatedCostUsd: null },
  } }
}

let app: ReturnType<typeof createServer>
let directory: string
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'studio-team-'))
  app = createServer({ config, database: ':memory:', preview: true, provider })
})
afterEach(async () => {
  await app.close()
  rmdirSync(directory)
})

async function session(as: 'admin' | 'member') {
  const response = await app.inject({ method: 'POST', url: '/api/auth/preview', headers, payload: { as } })
  expect(response.statusCode).toBe(200)
  const cookie = String(response.headers['set-cookie']).split(';')[0]
  const { user } = response.json<{ user: User }>()
  const request = (method: 'GET' | 'POST' | 'PATCH' | 'PUT', path: string, payload?: object) =>
    app.inject({ method, url: '/api/' + path, headers: { ...headers, cookie }, payload })
  return {
    user,
    get: (path: string) => request('GET', path),
    post: (path: string, body?: object) => request('POST', path, body),
    put: (path: string, body: object) => request('PUT', path, body),
    patch: (path: string, body: object) => request('PATCH', path, body),
  }
}

it('checks login and membership at every request, including stale tabs and trace links', async () => {
  expect((await app.inject({ method: 'GET', url: '/api/projects/overview', headers })).statusCode).toBe(401)
  const admin = await session('admin')
  const member = await session('member')
  const { id } = (await admin.post('projects', { name: 'Team', path: directory })).json()
  const project = 'projects/' + id
  const stages = project + '/stages/'
  const grant = (enabled: boolean) => admin.put(project + '/members', { userId: member.user.id, enabled })
  const conversation = { role: 'frontend', mode: 'project', projectId: id }
  const assertHidden = async () => {
    expect((await member.get('projects')).json()).toEqual([])
    expect((await member.get('projects/overview')).json()).toEqual([])
    for (const detail of ['access', 'tasks', 'commits']) {
      expect((await member.get(project + '/' + detail)).statusCode).toBe(404)
    }
    expect((await member.post('conversations', conversation)).statusCode).toBe(404)
    expect((await member.post(project + '/tasks', { title: 'new' })).statusCode).toBe(404)
    expect((await member.patch(project, { status: 'paused' })).statusCode).toBe(404)
    expect((await member.post(stages + '0/complete')).statusCode).toBe(404)
  }
  await assertHidden()
  expect((await member.post('projects', { name: 'Folder', path: directory })).statusCode).toBe(403)
  expect((await member.get('quota')).statusCode).toBe(403)
  expect((await grant(true)).statusCode).toBe(200)
  const projectList = await member.get('projects/overview')
  expect(projectList.body).not.toContain(directory)
  expect(projectList.json()).toMatchObject([{ id, name: 'Team' }])
  const access = (await member.get(project + '/access')).json()
  expect(access.canManage).toBe(false)
  expect(access.candidates).toEqual([])
  expect(access.stages.map((s: { name: string }) => s.name)).toEqual(stageNames)
  expect((await member.put(project + '/members', { userId: member.user.id, enabled: false })).statusCode).toBe(403)
  const dates = { start: '2028-01-21', end: '2028-01-24' }
  expect((await member.patch(stages + '0', dates)).json().stages[0]).toMatchObject(dates)
  expect((await member.post(stages + '1/complete')).statusCode).toBe(409)
  const complete = () => member.post(stages + '0/complete')
  const statuses = (await Promise.all([complete(), complete()])).map(r => r.statusCode)
  expect(statuses.sort()).toEqual([200, 409])
  const state = (await admin.get(project + '/access')).json()
  expect(state.stages[0]).toMatchObject({ ...dates, completedBy: member.user.name, completedAt: expect.any(Number) })
  expect(state.stages[1].completedAt).toBeNull()

  const { conversationId } = (await member.post('conversations', conversation)).json()
  const message = { conversationId, text: 'member-private' }
  expect((await member.post('chat', message)).body).toContain('trace.end')
  const detail = (await member.get('conversations/' + conversationId)).json()
  const trace = 'traces/' + detail.traces[0].traceId
  expect((await member.get(trace)).statusCode).toBe(200)
  expect((await admin.get(trace)).statusCode).toBe(404)
  expect((await admin.get('conversations/' + conversationId)).statusCode).toBe(404)
  expect((await admin.get('conversations?projectId=' + id)).json().items).toEqual([])
  expect((await admin.post('chat', message)).statusCode).toBe(404)
  expect((await grant(false)).statusCode).toBe(200)
  await assertHidden()
  expect((await member.get('conversations/' + conversationId)).statusCode).toBe(404)
  expect((await member.get(trace)).statusCode).toBe(404)
  expect((await member.post('chat', message)).statusCode).toBe(404)
})

it('keeps role preferences, meeting histories, workflow messages and traces private between concurrent clients', async () => {
  const admin = await session('admin')
  const member = await session('member')
  for (const [actor, peer] of [[admin, member], [member, admin]]) {
    const label = 'private-' + actor.user.id
    const profile = { revision: 1, focus_areas: [label], excluded_topics: [], response_bias: '' }
    expect((await actor.put('profiles/ui', profile)).statusCode).toBe(200)
    expect((await peer.get('profiles/ui')).body).not.toContain(label)
    const { meeting, traceId } = (await actor.post('meetings', { title: label, rawMinutes: label })).json()
    expect((await actor.get('traces/' + traceId)).statusCode).toBe(200)
    expect((await peer.get('meetings')).body).not.toContain(label)
    for (const path of ['meetings/' + meeting.id, 'traces/' + traceId]) {
      expect((await peer.get(path)).statusCode).toBe(404)
    }
    const { conversationId } = (await actor.post('conversations', { role: 'ui', mode: 'workflow' })).json()
    expect((await actor.post('chat', { conversationId, text: 'test' })).body).toContain('trace.end')
    const detail = (await actor.get('conversations/' + conversationId)).json()
    const tracePath = 'traces/' + detail.traces[0].traceId
    const trace = (await actor.get(tracePath)).body
    expect(trace).toContain(label)
    expect(trace).not.toContain('private-' + peer.user.id)
    expect((await peer.get(tracePath)).statusCode).toBe(404)
    expect((await peer.get('conversations/' + conversationId)).statusCode).toBe(404)
    expect((await peer.get('conversations?mode=workflow')).body).not.toContain(conversationId)
  }
  expect((await member.post('auth/logout')).statusCode).toBe(200)
  expect((await member.get('projects')).statusCode).toBe(401)
})

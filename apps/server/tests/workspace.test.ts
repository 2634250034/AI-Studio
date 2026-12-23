import { mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { parseConfig } from '@studio/config'
import type { Provider } from '@studio/shared'
import { createServer } from '../src'

const input = {
  protocol: 'openai', API_KEY: 'mock-model-credential', API_URL: 'https://test.invalid/v1',
  models: { main: 'test' }, trace: { enabled: false, logLevel: 'silent' },
  modelOptions: [{ name: 'heavy', efforts: ['high'], windowTokens: 64000 }]
}

function setup(quota = {}) {
  const config = parseConfig({ ...input, quota })
  const requests: string[] = []
  const provider: Provider = async ({ layers, model, effort, onRequest, onDelta }) => {
    const request = JSON.stringify({ layers, model, effort })
    requests.push(request)
    await onRequest(request)
    onDelta('test')
    return { calls: [], text: 'test', generation: {
      rawOutput: 'test', ttftMs: 2, reasoningSummary: null,
      usage: { inputTokens: 100, outputTokens: 22, cachedInputTokens: 5, cacheHit: true, estimatedCostUsd: null }
    } }
  }
  const app = createServer({ fixture: true, config, database: ':memory:', provider })
  const post = (url: string, payload: object) => app.inject({ method: 'POST', url: '/api/' + url, payload })
  const get = async (url: string) => (await app.inject('/api/' + url)).json()
  return { app, post, get, requests }
}

afterEach(() => vi.unstubAllGlobals())

it('requires an explicit project or workflow and never sends local paths or credentials to the model', async () => {
  const { app, post, get, requests } = setup()
  const path = mkdtempSync(join(tmpdir(), 'test-project-'))
  symlinkSync(path, path + '-link', 'dir')
  writeFileSync(join(path, 'test.txt'), 'private-file')
  try {
    const role = 'frontend'
    const name = 'example-project'
    const file = await post('projects', { path: join(path, 'test.txt'), name })
    expect(file.statusCode).toBe(400)
    expect(file.body).not.toContain(path)
    const { id: projectId } = (await post('projects', { path, name })).json()
    expect((await post('projects', { path: path + '-link', name })).statusCode).toBe(409)
    for (const payload of [{ role }, { role, mode: 'project' }, { role, mode: 'workflow', projectId }]) {
      expect((await post('conversations', payload)).statusCode).toBe(400)
    }
    expect((await post('conversations', { role, mode: 'project', projectId: crypto.randomUUID() })).statusCode).toBe(404)
    const { conversationId } = (await post('conversations', { role, mode: 'project', projectId })).json()
    const chat = { conversationId, text: 'hello' }
    expect((await post('chat', { ...chat, model: 'unknown' })).statusCode).toBe(400)
    expect((await post('chat', { ...chat, effort: 'high' })).statusCode).toBe(400)
    expect((await post('chat', { ...chat, projectId })).statusCode).toBe(400)
    expect(requests).toHaveLength(0)
    const reply = await post('chat', { ...chat, model: 'heavy', effort: 'high' })
    expect(reply.body).toContain('context.updated')
    expect(reply.body).toContain('64000')
    expect(JSON.parse(requests[0])).toMatchObject({ model: 'heavy', effort: 'high' })
    for (const item of [name, path, 'private-file', input.API_KEY, input.API_URL]) expect(requests[0]).not.toContain(item)
    expect(await get('conversations/' + conversationId)).toMatchObject({ mode: 'project', projectId })
    expect((await get('projects'))[0].conversationCount).toBe(1)
    expect((await get('conversations')).items[0]).toMatchObject({ projectId, mode: 'project' })
    const workflow = (await post('conversations', { role, mode: 'workflow' })).json()
    expect(workflow.projectId).toBeNull()
    expect((await post('chat', { ...chat, conversationId: workflow.conversationId })).body).toContain('trace.end')
    expect(JSON.parse(requests[1]).layers[3].messages).toHaveLength(1)
    expect((await app.inject({ method: 'PUT', url: '/api/conversations/' + workflow.conversationId + '/project',
      payload: { projectId } })).statusCode).toBe(409)
  } finally { await app.close() }
})

const provider = { url: 'https://balance.invalid', headers: { Authorization: 'Bearer mock-balance-secret' },
  field: 'data.amount', unit: 'USD' }

it('keeps provider credits separate from the local monthly ledger even with tracing disabled', async () => {
  const query = vi.fn(async () => Response.json({ data: { amount: '12.25' }, extra: 'private-response' }))
  vi.stubGlobal('fetch', query)
  const { app, get, post } = setup({ monthlyTokens: 300, provider })
  try {
    const info = await get('workspace')
    expect(info.modelOptions).toContainEqual({
      name: 'heavy', efforts: ['default', 'high'], windowTokens: 64000, inputBudget: 61952, compressionAt: 49561
    })
    expect(info.skills[0].roles).toContain('frontend')
    expect((await get('quota')).local.remaining).toBe(300)
    const { conversationId } = (await post('conversations', { role: 'ui', mode: 'workflow' })).json()
    await post('chat', { conversationId, text: 'test' })
    const summary = await get('quota')
    expect(summary.provider).toEqual({ status: 'available', remaining: 12.25, unit: 'USD' })
    expect(summary.local).toMatchObject({ used: 122, budget: 300, remaining: 178, unknown: 0 })
    expect(query).toHaveBeenCalledTimes(1)
    expect(query).toHaveBeenCalledWith(provider.url, expect.objectContaining({ headers: provider.headers, redirect: 'error' }))
    for (const value of [provider.url, 'mock-balance-secret', input.API_KEY, input.API_URL, 'private-response']) {
      expect(JSON.stringify({ info, summary })).not.toContain(value)
    }
  } finally { await app.close() }
})

it.each([{}, { provider }])('does not fabricate an amount if the balance source is absent or returns no numeric field', async quota => {
  vi.stubGlobal('fetch', async () => Response.json({ data: { amount: '' } }))
  const { app, get } = setup(quota)
  try {
    expect(await get('quota')).toMatchObject({
      provider: { status: 'provider' in quota ? 'unavailable' : 'unconfigured', remaining: null },
      local: { remaining: null, budget: null }
    })
  } finally { await app.close() }
})

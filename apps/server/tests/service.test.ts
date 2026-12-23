import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { parseConfig } from '@studio/config'
import type { Provider } from '@studio/shared'
import { createServer } from '../src'

const config = parseConfig({
  API_KEY: 'synthetic-test-key', API_URL: 'https://example.invalid/v1', protocol: 'openai',
  models: { main: 'test' }, trace: { enabled: true, logLevel: 'silent' }
})
const provider: Provider = async ({ onRequest, onDelta }) => {
  const text = 'Answer ' + config.API_KEY
  await onRequest(JSON.stringify({ text, messages: [{ content: '{"api_key":"other-secret"}' }] }))
  for (const char of text) onDelta(char)
  return { text, calls: [], generation: {
    ttftMs: 12, reasoningSummary: null, rawOutput: text,
    usage: { inputTokens: 1, outputTokens: 5, cachedInputTokens: null, cacheHit: null, estimatedCostUsd: null }
  } }
}

it('protects the loopback API and rejects invalid bodies without exposing input', async () => {
  const app = createServer({ fixture: true, config, provider, database: ':memory:' })
  try {
    for (const headers of [{ host: 'remote.invalid' }, { origin: 'https://other.invalid' }]) {
      expect((await app.inject({ url: '/api/health', headers })).statusCode).toBe(403)
    }
    const res = await app.inject({ method: 'POST', url: '/api/chat', payload: { text: config.API_KEY } })
    expect(res.statusCode).toBe(400)
    expect(res.body).not.toContain(config.API_KEY)
    const missing = await app.inject({
      method: 'POST', url: '/api/chat', payload: { conversationId: crypto.randomUUID(), text: 'hi' }
    })
    expect(missing.statusCode).toBe(404)
  } finally { await app.close() }
})

it('round trips a sanitized conversation, terminal SSE event and trace after restarting', async () => {
  const database = join(mkdtempSync(join(tmpdir(), 'studio-server-')), 'test.sqlite')
  let app = createServer({ fixture: true, config, provider, database })
  try {
    const created = await app.inject({ method: 'POST', url: '/api/conversations', payload: { mode: 'workflow', role: 'ui' } })
    const { conversationId } = created.json()
    const chat = await app.inject({ method: 'POST', url: '/api/chat', payload: { conversationId, text: config.API_KEY } })
    expect(chat.statusCode).toBe(200)
    const events = chat.body.split('\n').filter(x => x.startsWith('data: ')).map(x => JSON.parse(x.slice(6)))
    expect(events.map(e => e.seq)).toEqual(events.map((_, i) => i + 1))
    expect(events.at(-1).type).toEqual('trace.end')
    expect(events.filter(e => e.type === 'trace.end')).toHaveLength(1)
    expect(events.map(e => e.text ?? '').join('')).toEqual('Answer [REDACTED]')
    await app.close()
    expect(readFileSync(database).includes(config.API_KEY)).toBe(false)
    expect(readFileSync(database).includes('other-secret')).toBe(false)
    app = createServer({ fixture: true, config, provider, database })
    const page = (await app.inject('/api/conversations/' + conversationId + '?limit=1')).json()
    expect(page.messages).toHaveLength(1)
    expect(page.nextAfter).toBe(1)
    expect(page.traces[0].traceId).toBe(events[0].traceId)
    const trace = (await app.inject('/api/traces/' + events[0].traceId)).json()
    expect(trace.status).toBe('succeeded')
    expect(trace.spans).toHaveLength(3)
    expect(trace.spans[1].data.requestJson).toContain('[REDACTED]')
    expect(trace.spans[2].data.ttftMs).toBe(12)
  } finally { await app.close() }
})

it('lists only started conversations with safe titles and stable pagination', async () => {
  const app = createServer({ fixture: true, config, provider, database: ':memory:' })
  try {
    const post = (url: string, payload: object) => app.inject({ method: 'POST', url, payload })
    for (const role of ['frontend', 'ui', 'backend']) {
      const { conversationId } = (await post('/api/conversations', { mode: 'workflow', role })).json()
      if (role !== 'backend') await post('/api/chat', { conversationId, text: role + '  ' + config.API_KEY })
    }
    const first = (await app.inject('/api/conversations?limit=1')).json()
    const second = (await app.inject('/api/conversations?limit=1&offset=1')).json()
    expect(first.nextOffset).toBe(1)
    expect(second.nextOffset).toBeNull()
    const rows = [...first.items, ...second.items]
    expect(rows.map(x => x.role).sort()).toEqual(['frontend', 'ui'])
    for (const row of rows) {
      expect(row.title).toBe(row.role + ' [REDACTED]')
      expect(Object.keys(row).sort()).toEqual(['id', 'mode', 'projectId', 'role', 'title', 'updatedAt'])
    }
    expect((await app.inject('/api/conversations?limit=-1')).statusCode).toBe(400)
  } finally { await app.close() }
})

it('serves the app only from its build directory and limits SPA fallbacks to UI routes', async () => {
  const { writeFileSync } = await import('node:fs')
  const { registerWeb } = await import('../src/web')
  const dir = mkdtempSync(join(tmpdir(), 'studio-ui-'))
  writeFileSync(join(dir, 'index.html'), '<main>AI Studio</main>')
  const app = createServer({ fixture: true, config, provider, database: ':memory:' })
  registerWeb(app, dir)
  try {
    for (const path of ['/', '/chat/abc', '/chat/abc/model', '/workspace/files', '/projects', '/meetings', '/meetings/new', '/cockpit', '/cockpit/abc']) {
      expect((await app.inject(path)).body).toContain('AI Studio')
    }
    for (const path of ['/config.json', '/data/studio.sqlite', '/api/unknown', '/.git/config']) {
      expect((await app.inject(path)).statusCode).toBe(404)
    }
  } finally { await app.close() }
})

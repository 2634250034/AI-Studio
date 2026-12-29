import { createServer } from 'node:http'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { parseConfig } from '@studio/config'
import { createRuntime } from '@studio/ai-core'
import { openDatabase } from '@studio/database'
import type { AgentEvent, Provider, ToolCall } from '@studio/shared'
import { createWorkspaceTools } from '../src/workspace'
import { assertLocalTarget, buildPreviewUrl, findChrome, httpProbeInput, inspectLocalPage, runLocalHttpProbe } from '../src/workspace/inspect'

it('rejects non-loopback URLs, port 8787, credentials, and non-http schemes', () => {
  for (const bad of [
    'https://example.com',
    'http://example.com:3000',
    'http://127.0.0.1:8787/api/health',
    'http://localhost:8787/',
    'http://192.168.1.1:3000/',
    'http://169.254.169.254/latest/meta-data/',
    'http://user:pass@127.0.0.1:3000/',
    'file:///etc/passwd',
    'http://127.0.0.1/'
  ]) {
    expect(() => assertLocalTarget(bad), bad).toThrow('TOOL_FORBIDDEN')
  }
  expect(assertLocalTarget('http://127.0.0.1:3000/api/items#hash').href).toBe('http://127.0.0.1:3000/api/items')
  expect(() => buildPreviewUrl(8787, '/')).toThrow('TOOL_FORBIDDEN')
  expect(() => buildPreviewUrl(3000, '//evil.example/x')).toThrow('TOOL_FORBIDDEN')
  expect(() => buildPreviewUrl(3000, 'api/items')).toThrow('TOOL_FORBIDDEN')
  expect(buildPreviewUrl(3000, '/api/items?a=1#frag').href).toBe('http://127.0.0.1:3000/api/items?a=1')
})

it('restricts local_http_request to GET/HEAD bound by previewId and gates mutations behind review', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'studio-preview-tool-')))
  let postHits = 0
  const server = createServer((req, res) => {
    if (req.url === '/api/echo' && req.method === 'POST') {
      postHits++
      let body = ''
      req.on('data', chunk => { body += chunk })
      req.on('end', () => {
        res.writeHead(201, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ received: JSON.parse(body), header: req.headers['x-test'] }))
      })
      return
    }
    if (req.url === '/redirect') {
      res.writeHead(302, { location: 'https://example.com' })
      res.end()
      return
    }
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('ok')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  const previewId = crypto.randomUUID()
  const otherPreviewId = crypto.randomUUID()
  const store = openDatabase(':memory:', { details: true, sanitize: v => v })

  try {
    // Read-only probe schema must reject POST/PUT/DELETE
    expect(httpProbeInput.safeParse({ previewId, path: '/api/echo', method: 'POST' }).success).toBe(false)
    expect(httpProbeInput.safeParse({ previewId, path: '/api/echo', method: 'DELETE' }).success).toBe(false)

    const redir = await runLocalHttpProbe({
      previewId,
      path: '/redirect',
      method: 'GET',
      headers: {},
      timeoutMs: 5000
    }, port, AbortSignal.timeout(8000))
    expect(redir.status).toBe(302)

    await expect(runLocalHttpProbe({
      previewId,
      path: '/api/health',
      method: 'GET',
      headers: {},
      timeoutMs: 5000
    }, 8787, AbortSignal.timeout(8000))).rejects.toThrow('TOOL_FORBIDDEN')

    const project = store.addProject('Preview', root, {
      executionMode: 'auto', defaultBotId: null, initializeGit: false, protectLargeFiles: true, trusted: false, baselineBranch: null
    })
    const conversationId = store.createConversation('backend', { mode: 'project', projectId: project.id })
    const config = parseConfig({
      protocol: 'openai', API_KEY: 'mock', API_URL: 'https://mock.invalid', models: { main: 'test' }
    })
    let pendingCall: ToolCall | undefined
    const provider: Provider = async req => {
      await req.onRequest('{}')
      const calls = pendingCall ? [pendingCall] : []
      pendingCall = undefined
      if (!calls.length) req.onDelta('done')
      return { calls, text: calls.length ? '' : 'done', generation: {
        rawOutput: '', ttftMs: 1, reasoningSummary: null,
        usage: { inputTokens: 1, outputTokens: 1, cacheHit: null, cachedInputTokens: null, estimatedCostUsd: null }
      } }
    }
    const previewResolver = {
      resolvePort: (pid: string, id: string) => pid === project.id && id === previewId ? port : null,
      listActive: (pid: string) => pid === project.id ? [{ previewId, name: 'dev' }] : []
    }
    const runtime = createRuntime({
      config, store, provider,
      projectTools: (pid, cid) => createWorkspaceTools({
        store, sanitize: v => v, projectId: pid, conversationId: cid, checks: [], preview: previewResolver
      })
    })
    async function runTool(name: string, args: ToolCall['arguments'], approved = false) {
      pendingCall = { name, arguments: args, callId: crypto.randomUUID() }
      const events: AgentEvent[] = []
      await runtime.run({
        conversationId, text: name, signal: AbortSignal.timeout(10000),
        emit(e) {
          events.push(e)
          if (e.type === 'review.requested') runtime.review(e.traceId, e.requestId, approved)
        }
      })
      return { events, result: store.history(conversationId).map(r => r.message).findLast(m => m.role === 'tool') }
    }

    const listed = await runTool('list_project_previews', {})
    expect(listed.result?.result).toEqual({ previews: [{ previewId, name: 'dev' }] })

    // Unknown previewId must be rejected
    const wrongPreview = await runTool('local_http_request', { previewId: otherPreviewId, path: '/' })
    expect(wrongPreview.result?.isError).toBe(true)

    // GET succeeds without review
    const getRes = await runTool('local_http_request', { previewId, path: '/' })
    expect(getRes.events.some(e => e.type === 'review.requested')).toBe(false)
    expect(getRes.result).toMatchObject({ isError: false, result: { status: 200, body: 'ok' } })

    // Mutating POST requires approval and never emits file.changed
    const denied = await runTool('local_http_mutate', {
      previewId, path: '/api/echo', method: 'POST', headers: { 'content-type': 'application/json', 'x-test': 'yes' },
      body: JSON.stringify({ hello: 'world' })
    }, false)
    expect(denied.events.some(e => e.type === 'review.requested')).toBe(true)
    expect(denied.result?.isError).toBe(true)
    expect(postHits).toBe(0)

    const allowed = await runTool('local_http_mutate', {
      previewId, path: '/api/echo', method: 'POST', headers: { 'content-type': 'application/json', 'x-test': 'yes' },
      body: JSON.stringify({ hello: 'world' })
    }, true)
    expect(allowed.result?.isError).toBe(false)
    expect(allowed.events.some(e => e.type === 'file.changed')).toBe(false)
    expect(postHits).toBe(1)
  } finally {
    server.close()
    server.closeAllConnections()
    store.close()
    rmSync(root, { recursive: true, force: true })
  }
})

it.skipIf(!findChrome())('inspects local page via headless Chrome CDP, catches errors/overflow, and blocks cross-origin requests', async () => {
  const server = createServer((req, res) => {
    if (req.url === '/missing.js') {
      res.writeHead(404)
      res.end('not found')
      return
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(`<!doctype html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Self Review Demo</title></head>
<body>
  <h1 id="ready">Hello Studio</h1>
  <button>Run</button>
  <div style="width: 600px; height: 20px;">wide</div>
  <img src="https://example.invalid/blocked.png" alt="ext">
  <script src="/missing.js"></script>
  <script>
    console.error('boom-console-error')
    console.warn('heads-up-warning')
    setTimeout(() => { throw new Error('uncaught-demo-error') }, 10)
  </script>
</body>
</html>`)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  try {
    const report = await inspectLocalPage({
      previewId: crypto.randomUUID(),
      path: '/',
      waitSelector: '#ready',
      waitMs: 300,
      timeoutMs: 15000
    }, port, AbortSignal.timeout(18000))
    expect(report.status).toBe(200)
    expect(report.title).toBe('Self Review Demo')
    expect(report.selectorMatched).toBe(true)
    expect(report.interactiveCount).toBe(1)
    expect(report.textPreview).toContain('Hello Studio')
    expect(report.desktopOverflow).toBe(false)
    expect(report.mobileOverflow).toBe(true)
    expect(report.consoleErrors.some(e => e.includes('boom-console-error'))).toBe(true)
    expect(report.consoleWarnings.some(w => w.includes('heads-up-warning'))).toBe(true)
    expect(report.pageErrors.some(e => e.includes('uncaught-demo-error'))).toBe(true)
    expect(report.failedRequests.some(r => r.includes('404') && r.includes('/missing.js'))).toBe(true)
    expect(report.blockedRequests.some(u => u.startsWith('https://example.invalid'))).toBe(true)
  } finally {
    server.close()
    server.closeAllConnections()
  }
}, 25000)

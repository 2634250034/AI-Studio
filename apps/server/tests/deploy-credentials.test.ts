import { createServer } from 'node:http'
import { mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Fastify from 'fastify'
import { expect, it, vi } from 'vitest'
import { parseConfig } from '@studio/config'
import { createRuntime } from '@studio/ai-core'
import { openDatabase } from '@studio/database'
import type { AgentEvent, Provider, ToolCall } from '@studio/shared'
import { userCredentials } from '../src/repositories/userCredentials'
import { parseFigmaUrl, readFigmaNode } from '../src/workspace/figma'
import { createWorkspaceTools } from '../src/workspace'

it('validates deployTargets schema and rejects duplicates or unsafe entries', () => {
  const pid = crypto.randomUUID()
  const ok = parseConfig({
    protocol: 'openai', API_KEY: 'mock', API_URL: 'https://mock.invalid', models: { main: 'test' },
    deployTargets: [
      { projectId: pid, name: 'staging', kind: 'webhook', url: 'https://deploy.example.com/hook', headers: { authorization: 'Bearer abc' } },
      { projectId: pid, name: 'local-build', kind: 'command', command: '/usr/bin/true', args: [] }
    ]
  })
  expect(ok.deployTargets).toHaveLength(2)

  expect(() => parseConfig({
    protocol: 'openai', API_KEY: 'mock', API_URL: 'https://mock.invalid', models: { main: 'test' },
    deployTargets: [
      { projectId: pid, name: 'dup', kind: 'command', command: '/usr/bin/true' },
      { projectId: pid, name: 'dup', kind: 'command', command: '/usr/bin/true' }
    ]
  })).toThrow()

  expect(() => parseConfig({
    protocol: 'openai', API_KEY: 'mock', API_URL: 'https://mock.invalid', models: { main: 'test' },
    deployTargets: [{ projectId: pid, name: 'rel', kind: 'command', command: './deploy.sh' }]
  })).toThrow()

  expect(() => parseConfig({
    protocol: 'openai', API_KEY: 'mock', API_URL: 'https://mock.invalid', models: { main: 'test' },
    deployTargets: [{ projectId: pid, name: 'insecure', kind: 'webhook', url: 'http://deploy.example.com/hook' }]
  })).toThrow()
})

it('gates deploy_project behind mandatory human approval and executes approved targets', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'studio-deploy-')))
  let hits = 0
  const server = createServer((_req, res) => {
    hits++
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ deployed: true }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  const store = openDatabase(':memory:', { details: true, sanitize: v => v })
  try {
    const project = store.addProject('Deploy', root, {
      executionMode: 'auto', defaultBotId: null, initializeGit: false, protectLargeFiles: true, trusted: false, baselineBranch: null
    })
    const conversationId = store.createConversation('backend', { mode: 'project', projectId: project.id })
    const config = parseConfig({
      protocol: 'openai', API_KEY: 'mock', API_URL: 'https://mock.invalid', models: { main: 'test' },
      deployTargets: [{ projectId: project.id, name: 'prod', kind: 'webhook', url: `http://127.0.0.1:${port}/hook` }]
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
    const runtime = createRuntime({
      config, store, provider,
      projectTools: (projectId, conversationId) => createWorkspaceTools({
        store, sanitize: v => v, projectId, conversationId, checks: [], deployTargets: config.deployTargets
      })
    })
    async function runDeploy(approved: boolean) {
      pendingCall = { name: 'deploy_project', arguments: { target: 'prod' }, callId: crypto.randomUUID() }
      const events: AgentEvent[] = []
      await runtime.run({
        conversationId, text: 'deploy', signal: AbortSignal.timeout(10000),
        emit(e) {
          events.push(e)
          if (e.type === 'review.requested') runtime.review(e.traceId, e.requestId, approved)
        }
      })
      return { events, result: store.history(conversationId).map(r => r.message).findLast(m => m.role === 'tool') }
    }

    const denied = await runDeploy(false)
    expect(denied.events.some(e => e.type === 'review.requested')).toBe(true)
    expect(denied.result?.isError).toBe(true)
    expect(hits).toBe(0)

    const allowed = await runDeploy(true)
    expect(allowed.result).toMatchObject({ isError: false, result: { target: 'prod', kind: 'webhook', passed: true, status: 200 } })
    expect(hits).toBe(1)
  } finally {
    server.close()
    server.closeAllConnections()
    store.close()
    rmSync(root, { recursive: true, force: true })
  }
})

it('stores Figma and API credentials with 0600 mode and never echoes raw secrets', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'studio-creds-')))
  const rawFigmaToken = 'figd_SECRET_FIGMA_TOKEN_123456'
  const rawApiToken = 'sk_live_SECRET_API_TOKEN_987654'
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === 'https://api.figma.com/v1/me') {
      expect((init?.headers as Record<string, string>)['x-figma-token']).toBe(rawFigmaToken)
      return Response.json({ handle: 'Hood', email: 'hood@example.com' })
    }
    return Response.json({ message: 'Forbidden' }, { status: 403 })
  })
  const app = Fastify()
  app.addHook('onRequest', async req => { (req as any).user = { id: 'admin', name: 'admin', provider: 'admin', admin: true } })
  const creds = userCredentials(root)
  creds.register(app, () => true)
  try {
    const savedFigma = await app.inject({ method: 'PUT', url: '/api/credentials/figma', payload: { token: rawFigmaToken } })
    expect(savedFigma.statusCode).toBe(200)
    expect(savedFigma.body).not.toContain(rawFigmaToken)
    expect(savedFigma.json()).toMatchObject({ configured: true, handle: 'Hood', email: 'hood@example.com', hint: 'figd••••3456' })
    expect(statSync(join(root, 'data/.user-credentials.json')).mode & 0o777).toBe(0o600)

    const added = await app.inject({
      method: 'POST', url: '/api/credentials/apis',
      payload: { name: 'stripe', baseUrl: 'https://api.stripe.com', headerName: 'Authorization', token: rawApiToken }
    })
    expect(added.statusCode).toBe(201)
    expect(added.body).not.toContain(rawApiToken)
    expect(added.json()[0]).toMatchObject({ name: 'stripe', hint: 'sk_l••••7654' })

    const dup = await app.inject({
      method: 'POST', url: '/api/credentials/apis',
      payload: { name: 'stripe', baseUrl: 'https://api.stripe.com', headerName: 'Authorization', token: rawApiToken }
    })
    expect(dup.statusCode).toBe(500) // raw Fastify error handler without index.ts status map -> throws StudioError('CREDENTIAL_EXISTS')

    const apiId = added.json()[0].id
    const del = await app.inject({ method: 'DELETE', url: `/api/credentials/apis/${apiId}` })
    expect(del.statusCode).toBe(200)
    expect((await app.inject({ method: 'GET', url: '/api/credentials/apis' })).json()).toEqual([])

    expect((await app.inject({ method: 'DELETE', url: '/api/credentials/figma' })).statusCode).toBe(200)
    expect(creds.hasFigma()).toBe(false)
  } finally {
    await app.close()
    vi.unstubAllGlobals()
    rmSync(root, { recursive: true, force: true })
  }
})

it('parses Figma URLs safely and summarizes design node trees', async () => {
  expect(parseFigmaUrl('https://www.figma.com/design/abcDEF12345/Demo?node-id=12-34')).toEqual({
    fileKey: 'abcDEF12345', nodeId: '12:34'
  })
  expect(() => parseFigmaUrl('https://evil.example/design/abcDEF12345')).toThrow('FIGMA_URL_INVALID')
  expect(() => parseFigmaUrl('http://www.figma.com/file/abcDEF12345')).toThrow('FIGMA_URL_INVALID')

  vi.stubGlobal('fetch', async (url: string) => {
    expect(url).toContain('https://api.figma.com/v1/files/abcDEF12345/nodes?ids=12%3A34')
    return Response.json({
      name: 'Landing',
      nodes: {
        '12:34': {
          document: {
            name: 'Hero', type: 'FRAME',
            absoluteBoundingBox: { width: 1200, height: 480 },
            fills: [{ type: 'SOLID', visible: true, color: { r: 0.2, g: 0.4, b: 1, a: 1 } }],
            cornerRadius: 16,
            layoutMode: 'VERTICAL', itemSpacing: 16,
            paddingTop: 24, paddingRight: 24, paddingBottom: 24, paddingLeft: 24,
            children: [{ name: 'Title', type: 'TEXT', characters: 'Welcome', style: { fontSize: 32, fontWeight: 700, fontFamily: 'Inter' } }]
          }
        }
      }
    })
  })
  try {
    const out = await readFigmaNode('figd_test', { url: 'https://www.figma.com/design/abcDEF12345/Demo?node-id=12-34', depth: 3 }, AbortSignal.timeout(5000))
    expect(out.fileKey).toBe('abcDEF12345')
    expect(out.nodeId).toBe('12:34')
    expect(out.tree).toMatchObject({
      name: 'Hero', type: 'FRAME', size: { w: 1200, h: 480 }, fill: '#3366ff', radius: 16,
      children: [{ name: 'Title', type: 'TEXT', text: 'Welcome', font: { size: 32, weight: 700, family: 'Inter' } }]
    })
  } finally {
    vi.unstubAllGlobals()
  }
})

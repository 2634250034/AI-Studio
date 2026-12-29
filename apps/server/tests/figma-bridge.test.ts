import { spawn } from 'node:child_process'
import { createServer as createNetServer } from 'node:net'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import Fastify from 'fastify'
import { expect, it } from 'vitest'
import { compileSchema } from '../../../packages/ai-core/src/tools/schema'
import { createToolset } from '../../../packages/ai-core/src/agent/tools'
import type { AgentEvent, Tracer } from '@studio/shared'
import { createFigmaBridgeHub, hashBridgeToken } from '../src/figma-bridge/hub'
import { createFigmaBridgeTools, figmaBridgeToolNames } from '../src/figma-bridge/tools'
import { registerFigmaBridge } from '../src/figma-bridge/routes'

const serverScript = fileURLToPath(new URL('../src/figma-bridge/assets/server.mjs', import.meta.url))

async function freePort() {
  const s = createNetServer()
  await new Promise<void>(resolve => s.listen(0, '127.0.0.1', resolve))
  const port = (s.address() as { port: number }).port
  await new Promise<void>(resolve => s.close(() => resolve()))
  return port
}

it('serves install.sh and strictly allowlisted bridge files without traversal', async () => {
  const app = Fastify()
  registerFigmaBridge(app, 'https://oodstudio.cn')
  try {
    const pluginSh = await app.inject({ method: 'GET', url: '/figma-bridge/plugin-install.sh' })
    expect(pluginSh.statusCode).toBe(200)
    expect(pluginSh.body).toContain('ORIGIN="https://oodstudio.cn"')
    expect(pluginSh.body).toContain('manifest.json code.js ui.html')
    expect(pluginSh.body).not.toContain('server.mjs')

    const sh = await app.inject({ method: 'GET', url: '/figma-bridge/install.sh' })
    expect(sh.statusCode).toBe(200)
    expect(sh.body).toContain('ORIGIN="https://oodstudio.cn"')
    expect(sh.body).toContain('manifest.json code.js ui.html server.mjs')

    for (const file of ['manifest.json', 'code.js', 'ui.html', 'server.mjs']) {
      const res = await app.inject({ method: 'GET', url: `/figma-bridge/files/${file}` })
      expect(res.statusCode, file).toBe(200)
      expect(res.body.length).toBeGreaterThan(20)
    }

    const manifestRes = await app.inject({ method: 'GET', url: '/figma-bridge/files/manifest.json' })
    const manifest = JSON.parse(manifestRes.body)
    expect(manifest.id).toBeUndefined()
    expect(manifest.networkAccess.allowedDomains).toEqual(['https://oodstudio.cn', 'wss://oodstudio.cn'])
    expect(manifest.networkAccess.devAllowedDomains).toEqual(['ws://localhost:3055', 'http://localhost:3055'])
    expect(typeof manifest.networkAccess.reasoning).toBe('string')

    const uiRes = await app.inject({ method: 'GET', url: '/figma-bridge/files/ui.html' })
    expect(uiRes.body).toContain("const RAW_DEFAULT = 'https://oodstudio.cn'")
    expect(uiRes.body).not.toContain("const RAW_DEFAULT = '__STUDIO_ORIGIN__'")

    for (const bad of ['../routes.ts', 'package.json', 'config.json']) {
      const res = await app.inject({ method: 'GET', url: `/figma-bridge/files/${encodeURIComponent(bad)}` })
      expect(res.statusCode, bad).toBe(404)
    }
  } finally {
    await app.close()
  }
})

it('runs zero-dependency MCP stdio server and round-trips Figma commands over WebSocket', async () => {
  const port = await freePort()
  const child = spawn(process.execPath, [serverScript], {
    env: { ...process.env, FIGMA_BRIDGE_PORT: String(port) },
    stdio: ['pipe', 'pipe', 'pipe']
  })
  const lines = createInterface({ input: child.stdout })
  const responses = new Map<number, (msg: any) => void>()
  lines.on('line', line => {
    const msg = JSON.parse(line)
    const resolve = responses.get(msg.id)
    if (resolve) {
      responses.delete(msg.id)
      resolve(msg)
    }
  })

  let seq = 0
  function rpc(method: string, params?: object) {
    const id = ++seq
    return new Promise<any>(resolve => {
      responses.set(id, resolve)
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    })
  }

  let ws: WebSocket | undefined
  try {
    // Wait for bridge HTTP health
    let ready = false
    for (let i = 0; i < 40; i++) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/health`)
        if (res.ok) { ready = true; break }
      } catch { /* retrying */ }
      await delay(50)
    }
    expect(ready).toBe(true)

    const init = await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
    expect(init.result.serverInfo.name).toBe('ai-studio-figma-bridge')

    const listed = await rpc('tools/list')
    const toolList = listed.result.tools as any[]
    expect(toolList.map(t => t.name)).toEqual([
      'figma_get_selection',
      'figma_get_page_tree',
      'figma_get_styles',
      'figma_create_frame',
      'figma_create_rect',
      'figma_create_text',
      'figma_update_node',
      'figma_delete_node'
    ])
    for (const tool of toolList) {
      expect(tool.inputSchema).toBeTruthy()
      expect(tool.outputSchema).toBeTruthy()
      expect(() => compileSchema(tool.inputSchema, true), `inputSchema ${tool.name}`).not.toThrow()
      expect(() => compileSchema(tool.outputSchema), `outputSchema ${tool.name}`).not.toThrow()
    }

    // Calling without connected Figma plugin returns clean isError: true
    const disconnected = await rpc('tools/call', { name: 'figma_get_selection', arguments: {} })
    expect(disconnected.result.isError).toBe(true)

    // Connect fake Figma Desktop plugin over native WebSocket
    ws = new WebSocket(`ws://127.0.0.1:${port}`)
    await new Promise<void>((resolve, reject) => {
      ws!.addEventListener('open', () => resolve(), { once: true })
      ws!.addEventListener('error', () => reject(new Error('ws error')), { once: true })
    })
    ws.addEventListener('message', event => {
      const msg = JSON.parse(String(event.data))
      if (msg.type === 'command') {
        if (msg.name === 'figma_create_frame') {
          ws!.send(JSON.stringify({
            type: 'response', id: msg.id, ok: true,
            result: { node: { id: '1:2', name: msg.args.name, type: 'FRAME', width: 320, height: 200 } }
          }))
        } else if (msg.name === 'figma_delete_node') {
          ws!.send(JSON.stringify({
            type: 'response', id: msg.id, ok: true,
            result: { deleted: true, id: msg.args.nodeId, name: 'Card' }
          }))
        } else {
          ws!.send(JSON.stringify({
            type: 'response', id: msg.id, ok: true,
            result: { pageName: 'Page 1', nodes: [{ id: '1:1', name: 'Hero', type: 'FRAME' }] }
          }))
        }
      }
    })

    const sel = await rpc('tools/call', { name: 'figma_get_selection', arguments: { depth: 2 } })
    expect(sel.result.isError).toBeUndefined()
    expect(sel.result.structuredContent).toEqual({ pageName: 'Page 1', nodes: [{ id: '1:1', name: 'Hero', type: 'FRAME' }] })

    const created = await rpc('tools/call', { name: 'figma_create_frame', arguments: { name: 'Card', width: 320, height: 200 } })
    expect(created.result.structuredContent.node).toMatchObject({ id: '1:2', name: 'Card', type: 'FRAME' })

    const deleted = await rpc('tools/call', { name: 'figma_delete_node', arguments: { nodeId: '1:2' } })
    expect(deleted.result.structuredContent).toEqual({ deleted: true, id: '1:2', name: 'Card' })
  } finally {
    ws?.close()
    lines.close()
    child.kill('SIGTERM')
  }
}, 15000)

it('authenticates direct WebSocket plugins per user and mounts live figma tools without review', async () => {
  const validToken = 'figb_test_token_1234567890abcdef'
  const validHash = hashBridgeToken(validToken)
  const app = Fastify()
  const hub = createFigmaBridgeHub(hash => (hash === validHash ? 'user-1' : null))
  hub.attach(app.server)
  await app.listen({ port: 0, host: '127.0.0.1' })
  const addr = app.server.address() as { port: number }
  const wsUrl = `ws://127.0.0.1:${addr.port}/figma-bridge/ws`

  let badWs: WebSocket | undefined
  let ws: WebSocket | undefined
  try {
    expect(createFigmaBridgeTools('user-1', hub, x => x)).toEqual([])

    // Invalid token must fail handshake
    badWs = new WebSocket(`${wsUrl}?token=figb_invalid_token_1234567890`)
    const badFailed = await new Promise<boolean>(resolve => {
      badWs!.addEventListener('open', () => resolve(false), { once: true })
      badWs!.addEventListener('error', () => resolve(true), { once: true })
    })
    expect(badFailed).toBe(true)

    // Valid token connects cleanly
    ws = new WebSocket(`${wsUrl}?token=${encodeURIComponent(validToken)}`)
    await new Promise<void>((resolve, reject) => {
      ws!.addEventListener('open', () => resolve(), { once: true })
      ws!.addEventListener('error', () => reject(new Error('ws open failed')), { once: true })
    })
    ws.send(JSON.stringify({ type: 'hello', version: '1.1.0' }))
    await delay(40)

    expect(hub.isConnected('user-1')).toBe(true)
    expect(hub.isConnected('user-2')).toBe(false)
    expect(hub.status('user-1')).toMatchObject({ connected: true, pluginVersion: '1.1.0' })

    const tools = createFigmaBridgeTools('user-1', hub, x => x)
    expect(tools.map(t => t.name)).toEqual(figmaBridgeToolNames)
    expect(tools.every(t => !t.requiresReview && t.source === 'builtin')).toBe(true)
    expect(createFigmaBridgeTools('user-2', hub, x => x)).toEqual([])

    ws.addEventListener('message', event => {
      const msg = JSON.parse(String(event.data))
      if (msg.type !== 'command') return
      if (msg.name === 'figma_create_frame' || msg.name === 'figma_update_node') {
        ws!.send(JSON.stringify({
          type: 'response', id: msg.id, ok: true,
          result: { node: { id: msg.args.nodeId ?? '2:1', name: msg.args.name, type: 'FRAME' } }
        }))
      } else if (msg.name === 'figma_delete_node') {
        ws!.send(JSON.stringify({
          type: 'response', id: msg.id, ok: true,
          result: { deleted: true, id: msg.args.nodeId, name: 'Banner' }
        }))
      } else {
        ws!.send(JSON.stringify({
          type: 'response', id: msg.id, ok: true,
          result: { pageName: 'Design', nodes: [{ id: '2:0', name: 'Root', type: 'FRAME' }] }
        }))
      }
    })

    const controller = new AbortController()
    const selTool = tools.find(t => t.name === 'figma_get_selection')!
    const selRes = await selTool.execute(selTool.input.parse({ depth: 2 }), controller.signal)
    expect(selTool.output.parse(selRes)).toEqual({ pageName: 'Design', nodes: [{ id: '2:0', name: 'Root', type: 'FRAME' }] })

    const frameTool = tools.find(t => t.name === 'figma_create_frame')!
    const frameRes = await frameTool.execute(frameTool.input.parse({ name: 'Banner', width: 800, height: 240 }), controller.signal)
    expect(frameTool.output.parse(frameRes)).toEqual({ node: { id: '2:1', name: 'Banner', type: 'FRAME' } })

    const delTool = tools.find(t => t.name === 'figma_delete_node')!
    const delRes = await delTool.execute(delTool.input.parse({ nodeId: '2:1' }), controller.signal)
    expect(delTool.output.parse(delRes)).toEqual({ deleted: true, id: '2:1', name: 'Banner' })

    // Verify full Agent toolset invoke path does NOT misparse Figma writes as FileChange
    const toolset = createToolset(tools)
    const tracer: Tracer = {
      async startTrace() { return { traceId: 't1', spanId: 's0' } },
      async startSpan() { return { traceId: 't1', spanId: 's1', finish: async () => {} } },
      async finish() {}
    } as unknown as Tracer
    const events: AgentEvent[] = []
    for (const [name, args] of [
      ['figma_create_frame', { name: 'Card', width: 320, height: 180 }],
      ['figma_update_node', { nodeId: '2:1', name: 'Card v2' }],
      ['figma_delete_node', { nodeId: '2:1' }]
    ] as const) {
      const msg = await toolset.invoke(
        { callId: `c-${name}`, name, arguments: args },
        tracer,
        { traceId: 't1', spanId: 's0' },
        1,
        controller.signal,
        event => events.push(event)
      )
      expect(msg.role).toBe('tool')
      expect((msg as { isError: boolean }).isError, name).toBe(false)
    }
    expect(events.some(e => e.type === 'file.changed')).toBe(false)

    expect(hub.disconnect('user-1')).toBe(true)
    await delay(30)
    expect(hub.isConnected('user-1')).toBe(false)
    expect(createFigmaBridgeTools('user-1', hub, x => x)).toEqual([])
  } finally {
    badWs?.close()
    ws?.close()
    hub.close()
    await app.close()
  }
}, 15000)

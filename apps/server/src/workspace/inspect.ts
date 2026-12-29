import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { StudioError } from '@studio/shared'

const chromeCandidates = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser'
].filter((p): p is string => !!p && p.startsWith('/'))

export function findChrome() {
  return chromeCandidates.find(path => existsSync(path)) ?? null
}

const blockedPorts = new Set([8787])
const allowedHostnames = new Set(['127.0.0.1', 'localhost'])

export function assertLocalTarget(raw: string): URL {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new StudioError('TOOL_FORBIDDEN')
  }
  if (url.protocol !== 'http:' || !allowedHostnames.has(url.hostname) || url.username || url.password || !url.port) {
    throw new StudioError('TOOL_FORBIDDEN')
  }
  const port = Number(url.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535 || blockedPorts.has(port)) {
    throw new StudioError('TOOL_FORBIDDEN')
  }
  url.hash = ''
  return url
}

export function buildPreviewUrl(port: number, path: string): URL {
  if (!Number.isInteger(port) || port < 1 || port > 65535 || blockedPorts.has(port)) {
    throw new StudioError('TOOL_FORBIDDEN')
  }
  if (!path.startsWith('/') || path.startsWith('//') || /[\r\n\0]/.test(path)) {
    throw new StudioError('TOOL_FORBIDDEN')
  }
  const url = new URL(`http://127.0.0.1:${port}${path}`)
  if (url.hostname !== '127.0.0.1' || Number(url.port) !== port) {
    throw new StudioError('TOOL_FORBIDDEN')
  }
  url.hash = ''
  return url
}

export const previewPath = z.string().min(1).max(1024).refine(p => p.startsWith('/') && !p.startsWith('//'))

export const httpProbeInput = z.strictObject({
  previewId: z.uuid(),
  path: previewPath.default('/'),
  method: z.enum(['GET', 'HEAD']).default('GET'),
  headers: z.record(z.string().min(1).max(64), z.string().max(1024)).default({}),
  timeoutMs: z.int().min(500).max(10000).default(8000)
})

export const httpMutateInput = z.strictObject({
  previewId: z.uuid(),
  path: previewPath,
  method: z.enum(['POST', 'PUT', 'PATCH', 'DELETE']),
  headers: z.record(z.string().min(1).max(64), z.string().max(1024)).default({}),
  body: z.string().max(65536).optional(),
  timeoutMs: z.int().min(500).max(10000).default(8000)
})

export const httpProbeOutput = z.strictObject({
  status: z.int(),
  statusText: z.string(),
  url: z.string(),
  contentType: z.string(),
  body: z.string(),
  truncated: z.boolean(),
  durationMs: z.int().nonnegative()
})

const maxProbeBytes = 64 * 1024

export async function runLocalHttpProbe(
  input: z.infer<typeof httpProbeInput> | z.infer<typeof httpMutateInput>,
  port: number,
  signal: AbortSignal
) {
  const target = buildPreviewUrl(port, input.path)
  const headers = new Headers()
  for (const [key, value] of Object.entries(input.headers)) {
    if (/^(host|connection|content-length|transfer-encoding)$/i.test(key)) continue
    headers.set(key, value)
  }
  const hasBody = 'body' in input && input.body !== undefined && !['GET', 'HEAD'].includes(input.method)
  const started = Date.now()
  const budget = AbortSignal.any([signal, AbortSignal.timeout(input.timeoutMs)])
  const response = await fetch(target.href, {
    method: input.method,
    headers,
    body: hasBody ? input.body : undefined,
    redirect: 'manual',
    signal: budget
  }).catch(error => {
    signal.throwIfAborted()
    throw new StudioError((error as Error)?.name === 'TimeoutError' ? 'TOOL_TIMEOUT' : 'TOOL_ERROR')
  })
  const contentType = response.headers.get('content-type') ?? ''
  let body = ''
  let truncated = false
  if (input.method !== 'HEAD' && response.body) {
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let bytes = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (bytes + value.byteLength > maxProbeBytes) {
        const remain = maxProbeBytes - bytes
        if (remain > 0) chunks.push(value.subarray(0, remain))
        bytes = maxProbeBytes
        truncated = true
        await reader.cancel().catch(() => {})
        break
      }
      chunks.push(value)
      bytes += value.byteLength
    }
    body = Buffer.concat(chunks, bytes).toString('utf8')
  }
  return {
    status: response.status,
    statusText: response.statusText,
    url: target.href,
    contentType,
    body,
    truncated,
    durationMs: Math.max(0, Date.now() - started)
  }
}

export const inspectPageInput = z.strictObject({
  previewId: z.uuid(),
  path: previewPath.default('/'),
  waitSelector: z.string().trim().min(1).max(256).optional(),
  waitMs: z.int().min(0).max(3000).default(400),
  timeoutMs: z.int().min(2000).max(20000).default(15000)
})

export const inspectPageOutput = z.strictObject({
  url: z.string(),
  finalUrl: z.string(),
  status: z.int().nullable(),
  title: z.string(),
  textPreview: z.string(),
  interactiveCount: z.int().nonnegative(),
  selectorMatched: z.boolean().nullable(),
  desktopOverflow: z.boolean(),
  mobileOverflow: z.boolean(),
  consoleErrors: z.array(z.string()),
  consoleWarnings: z.array(z.string()),
  pageErrors: z.array(z.string()),
  failedRequests: z.array(z.string()),
  blockedRequests: z.array(z.string()),
  durationMs: z.int().nonnegative()
})

interface CdpMessage {
  id?: number
  sessionId?: string
  method?: string
  params?: Record<string, any>
  result?: any
  error?: { message?: string }
}

function killGroup(child: ChildProcess, sig: NodeJS.Signals) {
  if (!child.pid) return
  try {
    process.kill(-child.pid, sig)
  } catch { /* already exited */ }
}

async function readDevToolsUrl(profileDir: string, signal: AbortSignal) {
  const portFile = join(profileDir, 'DevToolsActivePort')
  const deadline = Date.now() + 8000
  while (Date.now() < deadline) {
    signal.throwIfAborted()
    if (existsSync(portFile)) {
      const lines = readFileSync(portFile, 'utf8').trim().split('\n')
      if (lines.length >= 2 && /^\d+$/.test(lines[0]) && lines[1].startsWith('/')) {
        return `ws://127.0.0.1:${lines[0]}${lines[1]}`
      }
    }
    await delay(50, undefined, { signal })
  }
  throw new StudioError('TOOL_ERROR')
}

function createCdpClient(wsUrl: string, signal: AbortSignal) {
  const ws = new WebSocket(wsUrl)
  let seq = 0
  const pending = new Map<number, { resolve(value: any): void; reject(err: Error): void }>()
  const listeners = new Set<(msg: CdpMessage) => void>()

  const ready = new Promise<void>((resolve, reject) => {
    const onOpen = () => { cleanup(); resolve() }
    const onError = () => { cleanup(); reject(new StudioError('TOOL_ERROR')) }
    const onClose = () => { cleanup(); reject(new StudioError('TOOL_ERROR')) }
    const cleanup = () => {
      ws.removeEventListener('open', onOpen)
      ws.removeEventListener('error', onError)
      ws.removeEventListener('close', onClose)
    }
    ws.addEventListener('open', onOpen)
    ws.addEventListener('error', onError)
    ws.addEventListener('close', onClose)
  })

  ws.addEventListener('message', event => {
    let msg: CdpMessage
    try { msg = JSON.parse(String(event.data)) } catch { return }
    if (msg.id !== undefined) {
      const waiter = pending.get(msg.id)
      if (!waiter) return
      pending.delete(msg.id)
      if (msg.error) waiter.reject(new Error(msg.error.message || 'CDP_ERROR'))
      else waiter.resolve(msg.result)
      return
    }
    for (const listener of listeners) listener(msg)
  })

  const onAbort = () => {
    for (const waiter of pending.values()) waiter.reject(new StudioError('TOOL_CANCELLED'))
    pending.clear()
    try { ws.close() } catch { /* ignore */ }
  }
  signal.addEventListener('abort', onAbort, { once: true })

  function send(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<any> {
    if (signal.aborted) return Promise.reject(new StudioError('TOOL_CANCELLED'))
    const id = ++seq
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, method, ...(params ? { params } : {}), ...(sessionId ? { sessionId } : {}) }))
    })
  }

  return {
    ready,
    send,
    on(listener: (msg: CdpMessage) => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    close() {
      signal.removeEventListener('abort', onAbort)
      listeners.clear()
      for (const waiter of pending.values()) waiter.reject(new StudioError('TOOL_CANCELLED'))
      pending.clear()
      try { ws.close() } catch { /* ignore */ }
    }
  }
}

const limitList = (items: string[], max = 20) => items.slice(0, max).map(item => item.slice(0, 400))

export async function inspectLocalPage(input: z.infer<typeof inspectPageInput>, port: number, signal: AbortSignal) {
  const target = buildPreviewUrl(port, input.path)
  const chromePath = findChrome()
  if (!chromePath) throw new StudioError('TOOL_FORBIDDEN')

  const started = Date.now()
  const budget = AbortSignal.any([signal, AbortSignal.timeout(input.timeoutMs)])
  const profileDir = mkdtempSync(join(tmpdir(), 'studio-cdp-'))
  let child: ChildProcess | undefined
  let cdp: ReturnType<typeof createCdpClient> | undefined

  try {
    child = spawn(chromePath, [
      '--headless=new',
      '--disable-gpu',
      '--disable-extensions',
      '--disable-sync',
      '--disable-translate',
      '--disable-background-networking',
      '--no-first-run',
      '--no-default-browser-check',
      '--mute-audio',
      '--remote-debugging-port=0',
      `--user-data-dir=${profileDir}`,
      'about:blank'
    ], { detached: true, stdio: 'ignore' })

    const wsUrl = await readDevToolsUrl(profileDir, budget)
    cdp = createCdpClient(wsUrl, budget)
    await cdp.ready

    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' })
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true })

    const consoleErrors: string[] = []
    const consoleWarnings: string[] = []
    const pageErrors: string[] = []
    const failedRequests: string[] = []
    const blockedRequests: string[] = []
    let docStatus: number | null = null
    let loadFired = false
    let markLoaded: (() => void) | undefined
    const loaded = new Promise<void>(resolve => { markLoaded = resolve })
    const requestUrls = new Map<string, string>()

    const off = cdp.on(msg => {
      if (msg.sessionId !== sessionId) return
      const p = msg.params ?? {}
      if (msg.method === 'Page.loadEventFired') {
        loadFired = true
        markLoaded?.()
      } else if (msg.method === 'Runtime.consoleAPICalled') {
        const text = (p.args ?? []).map((a: any) => a.value ?? a.description ?? a.type ?? '').join(' ').trim()
        if (!text) return
        if (p.type === 'error') consoleErrors.push(text)
        else if (p.type === 'warning') consoleWarnings.push(text)
      } else if (msg.method === 'Runtime.exceptionThrown') {
        const ex = p.exceptionDetails
        pageErrors.push(ex?.exception?.description || ex?.text || 'Uncaught exception')
      } else if (msg.method === 'Log.entryAdded' && p.entry?.level === 'error') {
        consoleErrors.push(`${p.entry.text ?? 'Log error'}${p.entry.url ? ` (${p.entry.url})` : ''}`)
      } else if (msg.method === 'Network.requestWillBeSent') {
        if (p.requestId && p.request?.url) requestUrls.set(p.requestId, p.request.url)
      } else if (msg.method === 'Network.responseReceived') {
        const url = p.response?.url ?? ''
        const status = Number(p.response?.status)
        if (p.type === 'Document' && docStatus === null && url.startsWith(target.origin)) docStatus = status
        if (status >= 400) failedRequests.push(`${status} ${url}`)
      } else if (msg.method === 'Network.loadingFailed') {
        const url = requestUrls.get(p.requestId) ?? 'unknown'
        if (p.blockedReason !== 'inspector') {
          failedRequests.push(`FAILED(${p.errorText || p.blockedReason || 'error'}) ${url}`)
        }
      } else if (msg.method === 'Fetch.requestPaused') {
        const reqUrl = String(p.request?.url ?? '')
        let allowed = false
        try {
          const parsed = new URL(reqUrl)
          allowed = parsed.protocol === 'data:' || parsed.protocol === 'blob:' || parsed.origin === target.origin
        } catch { allowed = false }
        if (allowed) {
          void cdp?.send('Fetch.continueRequest', { requestId: p.requestId }, sessionId).catch(() => {})
        } else {
          blockedRequests.push(reqUrl)
          void cdp?.send('Fetch.failRequest', { requestId: p.requestId, errorReason: 'BlockedByClient' }, sessionId).catch(() => {})
        }
      }
    })

    await cdp.send('Page.enable', undefined, sessionId)
    await cdp.send('Runtime.enable', undefined, sessionId)
    await cdp.send('Network.enable', undefined, sessionId)
    await cdp.send('Log.enable', undefined, sessionId)
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] }, sessionId)
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1280, height: 800, deviceScaleFactor: 1, mobile: false
    }, sessionId)

    await cdp.send('Page.navigate', { url: target.href }, sessionId)
    if (!loadFired) {
      await Promise.race([loaded, delay(Math.min(8000, input.timeoutMs - 1000), undefined, { signal: budget })])
    }
    if (input.waitMs > 0) await delay(input.waitMs, undefined, { signal: budget })

    const selectorExpr = input.waitSelector ? JSON.stringify(input.waitSelector) : 'null'
    if (input.waitSelector) {
      const waitDeadline = Date.now() + 4000
      while (Date.now() < waitDeadline) {
        const check = await cdp.send('Runtime.evaluate', {
          expression: `Boolean(document.querySelector(${selectorExpr}))`,
          returnByValue: true
        }, sessionId)
        if (check?.result?.value === true) break
        await delay(100, undefined, { signal: budget })
      }
    }

    const desktopEval = await cdp.send('Runtime.evaluate', {
      expression: `(() => ({
        finalUrl: location.href,
        title: document.title || '',
        textPreview: (document.body?.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 4000),
        interactiveCount: document.querySelectorAll('a, button, input, select, textarea, [role="button"]').length,
        selectorMatched: ${selectorExpr} === null ? null : Boolean(document.querySelector(${selectorExpr})),
        overflow: document.documentElement.scrollWidth > Math.min(window.innerWidth, 1280) + 1
      }))()`,
      returnByValue: true
    }, sessionId)

    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 390, height: 844, deviceScaleFactor: 2, mobile: true
    }, sessionId)
    await delay(120, undefined, { signal: budget })
    const mobileEval = await cdp.send('Runtime.evaluate', {
      expression: 'document.documentElement.scrollWidth > Math.min(window.innerWidth, 390) + 1',
      returnByValue: true
    }, sessionId)

    off()
    const desktop = desktopEval?.result?.value ?? {}
    return {
      url: target.href,
      finalUrl: String(desktop.finalUrl ?? target.href),
      status: docStatus,
      title: String(desktop.title ?? ''),
      textPreview: String(desktop.textPreview ?? ''),
      interactiveCount: Number(desktop.interactiveCount ?? 0),
      selectorMatched: desktop.selectorMatched === undefined ? null : desktop.selectorMatched,
      desktopOverflow: Boolean(desktop.overflow),
      mobileOverflow: Boolean(mobileEval?.result?.value),
      consoleErrors: limitList(consoleErrors),
      consoleWarnings: limitList(consoleWarnings),
      pageErrors: limitList(pageErrors),
      failedRequests: limitList(failedRequests),
      blockedRequests: limitList(blockedRequests),
      durationMs: Math.max(0, Date.now() - started)
    }
  } finally {
    cdp?.close()
    if (child) {
      killGroup(child, 'SIGTERM')
      await delay(150).catch(() => {})
      killGroup(child, 'SIGKILL')
    }
    try { rmSync(profileDir, { recursive: true, force: true, maxRetries: 3 }) } catch { /* best-effort */ }
  }
}

import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { connect } from 'node:net'
import { basename, dirname, isAbsolute } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import type { RuntimeConfig } from '@studio/config'
import { IdParam, StudioError, type Store } from '@studio/shared'
import { createGateway, loopback, reservePort } from './gateway'
import { detectProjectPreviews } from './detect'

interface Options {
  scope(req: FastifyRequest): Store
  commands: RuntimeConfig['previewCommands']
  sanitize<T>(value: T): T
  isCurrentSession?(req: FastifyRequest): boolean
}

type Command = Options['commands'][number]
type Failure = 'START_FAILED' | 'EXITED' | 'START_TIMEOUT' | 'RUNTIME_LIMIT' | 'PUBLIC_LISTENER' | 'REVOKED'
interface Run {
  previewId: string
  viewToken: string
  name: string
  port?: number
  state: 'starting' | 'running' | 'stopping' | 'error' | 'idle'
  startedAt: number
  expiresAt: number
  error?: Failure
  controller: AbortController
  child?: ChildProcess
  gateway?: Awaited<ReturnType<typeof createGateway>>
  timer?: NodeJS.Timeout
  stopped?: Promise<void>
}

export interface PreviewResolver {
  resolvePort(projectId: string, previewId: string): number | null
  listActive(projectId: string): Array<{ previewId: string; name: string }>
}

const startSchema = z.strictObject({ name: z.string().trim().min(1).max(48) })
const emptyBody = z.strictObject({}).optional()
const shell = /^(?:sh|zsh|bash|ksh|csh|fish|dash|tcsh|cmd|powershell|pwsh|env)(?:\.exe)?$/i

function listener(host: string, port: number) {
  return new Promise<boolean>(resolve => {
    const socket = connect({ host, port, timeout: 300 })
    const finish = (value: boolean) => { socket.destroy(); resolve(value) }
    socket.on('connect', () => finish(true))
    socket.on('timeout', () => finish(false))
    socket.on('error', () => finish(false))
  })
}

async function ready(port: number, signal: AbortSignal) {
  try {
    const response = await fetch('http://' + loopback + ':' + port + '/', {
      signal: AbortSignal.any([signal, AbortSignal.timeout(1000)]),
      redirect: 'error'
    })
    await response.body?.cancel()
    return response.ok
  } catch { return false }
}

function stop(run: Run, error?: Failure) {
  if (run.stopped) return run.stopped
  run.state = 'stopping'
  run.controller.abort()
  clearTimeout(run.timer)
  run.gateway?.close()
  run.gateway = undefined
  run.stopped = (async () => {
    const child = run.child
    if (child?.pid) {
      // Dev servers often spawn workers. Terminate the entire private POSIX process group.
      function terminate(signal: NodeJS.Signals) {
        try {
          if (process.platform === 'win32') child?.kill(signal)
          else if (child?.pid) process.kill(-child.pid, signal)
          return true
        } catch { return false }
      }
      if (terminate('SIGTERM')) {
        await delay(450)
        terminate('SIGKILL')
      }
    }
    run.child = undefined
    run.port = undefined
    run.error = error
    run.state = error ? 'error' : 'idle'
  })()
  return run.stopped
}

async function launch(run: Run, config: Command, root: string, permitted: () => boolean) {
  const { signal } = run.controller
  try {
    const port = await reservePort()
    const command = await realpath(config.command)
    if ((await realpath(root)) !== root || shell.test(basename(command))) throw new Error()
    signal.throwIfAborted()
    if (!permitted()) return stop(run, 'REVOKED')
    const args = config.args.map(arg => arg.replaceAll('{host}', loopback).replaceAll('{port}', String(port)))
    const child = spawn(config.command, args, {
      cwd: root, shell: false, detached: process.platform !== 'win32',
      stdio: 'ignore', windowsHide: true,
      env: {
        HOST: loopback, PORT: String(port), BROWSER: 'none',
        PATH: [...new Set([dirname(process.execPath), dirname(config.command), '/usr/bin', '/bin', '/opt/homebrew/bin'])].join(':')
      }
    })
    run.child = child
    child.once('error', () => void stop(run, 'START_FAILED'))
    child.once('exit', () => void stop(run, run.state === 'starting' ? 'START_FAILED' : 'EXITED'))
    while (!signal.aborted) {
      if (await ready(port, signal)) {
        if (await listener('127.0.0.2', port)) return stop(run, 'PUBLIC_LISTENER')
        if (!permitted()) return stop(run, 'REVOKED')
        signal.throwIfAborted()
        const gateway = await createGateway(port)
        if (signal.aborted) { gateway.close(); return }
        clearTimeout(run.timer)
        run.port = port
        run.gateway = gateway
        run.state = 'running'
        run.timer = setTimeout(() => void stop(run, 'RUNTIME_LIMIT'), Math.max(0, run.expiresAt - Date.now()))
        return
      }
      await delay(160, undefined, { signal })
    }
  } catch {
    if (!signal.aborted) await stop(run, 'START_FAILED')
  }
}

export function registerRunners(app: FastifyInstance, options: Options): PreviewResolver {
  const runs = new Map<string, Run>()
  const byToken = new Map<string, Run>()
  let closing = false
  app.addHook('preClose', async () => {
    closing = true
    await Promise.all([...runs.values()].map(run => stop(run)))
    byToken.clear()
  })

  function rewriteJs(code: string, base: string) {
    return code.replace(
      /(\b(?:from|import)\s+["']|\bimport\s*\(\s*["'])\/(?!\/)/g,
      `$1${base}`
    )
  }

  function rewriteHtml(html: string, base: string) {
    const withAttr = html
      .replace(/(\b(?:src|href|action)=["'])\/(?!\/)/gi, `$1${base}`)
      .replace(/(<script\b[^>]*>)([\s\S]*?)(<\/script>)/gi, (_m, open, body, close) =>
        `${open}${rewriteJs(body, base)}${close}`
      )
    if (/<base\b/i.test(withAttr)) return withAttr
    return withAttr.replace(/<head([^>]*)>/i, `<head$1><base href="${base}">`)
  }

  async function proxyPreview(req: FastifyRequest, reply: import('fastify').FastifyReply, token: string, rest: string) {
    const run = byToken.get(token)
    if (!run || run.state !== 'running' || !run.port) {
      return reply.code(404).send({ code: 'NOT_FOUND' })
    }
    const base = `/preview-view/${encodeURIComponent(token)}/`
    const rawUrl = req.url ?? '/'
    const qIdx = rawUrl.indexOf('?')
    const search = qIdx >= 0 ? rawUrl.slice(qIdx) : ''
    const cleanPath = '/' + rest.replace(/^\/+/, '')
    if (cleanPath.includes('\0') || cleanPath.startsWith('//')) {
      return reply.code(400).send({ code: 'INVALID_INPUT' })
    }
    const target = `http://${loopback}:${run.port}${cleanPath}${search}`
    const headers = new Headers()
    for (const [k, v] of Object.entries(req.headers)) {
      if (!v) continue
      if (/^(host|cookie|authorization|connection|keep-alive|transfer-encoding|content-length|origin|referer)$/i.test(k)) continue
      headers.set(k, Array.isArray(v) ? v.join(', ') : v)
    }
    const method = req.method === 'HEAD' ? 'HEAD' : 'GET'
    const upstream = await fetch(target, {
      method,
      headers,
      redirect: 'manual',
      signal: AbortSignal.any([run.controller.signal, AbortSignal.timeout(15000)])
    }).catch(() => null)
    if (!upstream) return reply.code(502).send({ code: 'PREVIEW_UNAVAILABLE' })

    const contentType = upstream.headers.get('content-type') ?? 'application/octet-stream'
    reply
      .code(upstream.status)
      .header('Content-Type', contentType)
      .header('Cache-Control', 'no-store')
      .header('Referrer-Policy', 'no-referrer')
      .header('Access-Control-Allow-Origin', '*')
      .header('X-Content-Type-Options', 'nosniff')
      .header('X-Frame-Options', 'SAMEORIGIN')
      .header('Content-Security-Policy', "frame-ancestors 'self'")
    const location = upstream.headers.get('location')
    if (location && location.startsWith('/') && !location.startsWith('//')) {
      reply.header('Location', `${base}${location.slice(1)}`)
    }
    if (method === 'HEAD') {
      await upstream.body?.cancel().catch(() => {})
      return reply.send()
    }
    const lowerType = contentType.toLowerCase()
    if (lowerType.includes('text/html')) {
      const html = await upstream.text()
      return reply.send(rewriteHtml(html, base))
    }
    if (lowerType.includes('javascript') || lowerType.includes('ecmascript')) {
      const js = await upstream.text()
      return reply.send(rewriteJs(js, base))
    }
    const buf = Buffer.from(await upstream.arrayBuffer())
    return reply.send(buf)
  }

  app.get<{ Params: { token: string } }>('/preview-view/:token', async (req, reply) => {
    const rawPath = (req.url ?? '').split('?')[0]
    if (!rawPath.endsWith('/')) {
      return reply.redirect(`/preview-view/${encodeURIComponent(req.params.token)}/`)
    }
    return proxyPreview(req, reply, req.params.token, '')
  })
  app.get<{ Params: { token: string; '*': string } }>('/preview-view/:token/*', async (req, reply) => {
    return proxyPreview(req, reply, req.params.token, req.params['*'] ?? '')
  })

  function access(req: FastifyRequest) {
    const { id } = IdParam.parse(req.params)
    const store = options.scope(req)
    const current = () => store.listProjects().find(item => item.id === id)
    const project = current()
    if (!project) throw new StudioError('NOT_FOUND')
    const permitted = () => (!options.isCurrentSession || options.isCurrentSession(req)) && current()?.path === project.path
    const configured = options.commands
      .filter(entry => entry.projectId === id)
      .map(entry => ({ ...entry, requiresPortArg: true }))
    const detected = detectProjectPreviews(project.path).filter(
      entry => !configured.some(c => c.name === entry.name)
    )
    const commands = [...configured, ...detected]
    const local = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host ?? '')
    function status() {
      const run = runs.get(id)
      const identity = createHash('sha256').update(req.headers.cookie ?? req.user?.id ?? '').digest('hex')
      return {
        commands: commands.map(entry => options.sanitize(entry.name)), local,
        previewId: run?.state === 'running' ? run.previewId : null,
        name: run?.name ?? null, state: run?.state ?? 'idle', error: run?.error ?? null,
        startedAt: run?.startedAt ?? null, expiresAt: run?.expiresAt ?? null,
        url: run?.state === 'running'
          ? (local ? run.gateway?.url(identity, permitted) ?? null : `/preview-view/${run.viewToken}/`)
          : null
      }
    }
    return { id, project, commands, permitted, status, local }
  }

  app.get('/api/projects/:id/preview', async req => access(req).status())

  app.post('/api/projects/:id/preview/start', async (req, reply) => {
    const { name } = startSchema.parse(req.body)
    const { id, project, commands, permitted, status, local } = access(req)
    const spec = commands.find(entry => entry.name === name)
    if (!spec) throw new StudioError('PREVIEW_NOT_CONFIGURED')
    if (!isAbsolute(spec.command) || shell.test(basename(spec.command)) ||
        (spec.requiresPortArg && !spec.args.some(arg => arg.includes('{port}'))) ||
        spec.args.some(arg => /(?:0\.0\.0\.0|::|--open\b)/.test(arg))) {
      throw new StudioError('PREVIEW_UNSAFE')
    }
    const previous = runs.get(id)
    if (previous?.state === 'running' || previous?.state === 'starting') {
      if (previous.name === name) return status()
      throw new StudioError('PREVIEW_BUSY')
    }
    if (closing || previous?.state === 'stopping') throw new StudioError('PREVIEW_BUSY')
    if ([...runs.values()].filter(r => r.state !== 'idle' && r.state !== 'error').length >= 5) {
      throw new StudioError('PREVIEW_LIMIT')
    }
    const startedAt = Date.now()
    const viewToken = randomBytes(24).toString('base64url')
    const run: Run = {
      previewId: randomUUID(), viewToken, name, startedAt, expiresAt: startedAt + spec.maxRuntimeMs, state: 'starting', controller: new AbortController()
    }
    const oldRun = runs.get(id)
    if (oldRun) byToken.delete(oldRun.viewToken)
    runs.set(id, run)
    byToken.set(viewToken, run)
    run.timer = setTimeout(() => void stop(run, 'START_TIMEOUT'), spec.startupTimeoutMs)
    void launch(run, { ...spec, projectId: id }, project.path, permitted)
    return reply.code(202).send(status())
  })

  app.post('/api/projects/:id/preview/stop', async req => {
    emptyBody.parse(req.body)
    const { id, status } = access(req)
    const run = runs.get(id)
    if (run) {
      byToken.delete(run.viewToken)
      await stop(run)
      if (runs.get(id) === run) runs.delete(id)
    }
    return status()
  })

  return {
    resolvePort(projectId, previewId) {
      const run = runs.get(projectId)
      if (!run || run.state !== 'running' || run.previewId !== previewId || !run.port) return null
      return run.port
    },
    listActive(projectId) {
      const run = runs.get(projectId)
      if (!run || run.state !== 'running' || !run.port) return []
      return [{ previewId: run.previewId, name: options.sanitize(run.name) }]
    }
  }
}

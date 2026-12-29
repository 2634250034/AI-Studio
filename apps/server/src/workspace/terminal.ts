import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { get } from 'node:https'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { z } from 'zod'
import type { RuntimeConfig } from '@studio/config'
import { StudioError } from '@studio/shared'
import type { Workspace } from './edits'
import { buildDockerArgs, detectSandboxBackend, findBinary, seatbeltLauncher, seatbeltSupported } from './sandbox'

export const supported = seatbeltSupported
export const shellInput = z.strictObject({
  command: z.string().trim().min(1).max(8192).refine(value => !value.includes('\0')),
  background: z.boolean().default(false)
})
export const shellOutput = z.strictObject({
  id: z.uuid(), running: z.boolean(), passed: z.boolean().nullable(), exitCode: z.int().nullable(),
  stdout: z.string(), stderr: z.string(), truncated: z.boolean(), reason: z.string().optional()
})
type Result = z.infer<typeof shellOutput>
type Job = { projectId: string; read(): Result; stop(reason: string): void }

export function resolveRegistryTarget(rawUrl: string, allowlist: Set<string>): { hostname: string; path: string } | null {
  if (!rawUrl.startsWith('/') || rawUrl.startsWith('//') || rawUrl.includes('#') || rawUrl.includes('\\')) return null
  if (!/^\/[\w@%+./~:-]+(?:\?[^#]*)?$/.test(rawUrl)) return null
  // Support /<registry-host>/<path> for multi-ecosystem clients (pip, go, etc.),
  // while keeping root-level /<path> compatible with npm_config_registry.
  const firstSlash = rawUrl.indexOf('/', 1)
  const firstSegment = firstSlash > 1 ? rawUrl.slice(1, firstSlash) : rawUrl.slice(1)
  if (allowlist.has(firstSegment.toLowerCase())) {
    const rest = firstSlash > 1 ? rawUrl.slice(firstSlash) : '/'
    return { hostname: firstSegment.toLowerCase(), path: rest }
  }
  if (allowlist.has('registry.npmjs.org')) {
    return { hostname: 'registry.npmjs.org', path: rawUrl }
  }
  return null
}

// Only forward allowlisted package reads. No CONNECT, redirects, caller credentials or arbitrary hosts.
export async function registryProxy(allowedRegistries: readonly string[]) {
  const allowlist = new Set(allowedRegistries.map(host => host.toLowerCase()))
  const server = createServer((req, res) => {
    const method = req.method ?? ''
    if (!['GET', 'HEAD'].includes(method)) {
      res.writeHead(403).end()
      return
    }
    const target = resolveRegistryTarget(req.url ?? '', allowlist)
    if (!target) {
      res.writeHead(403).end()
      return
    }
    const upstream = get({
      hostname: target.hostname,
      path: target.path,
      method,
      headers: { accept: req.headers.accept ?? '*/*' },
      timeout: 20000
    }, response => {
      res.writeHead(response.statusCode ?? 502, { 'content-type': response.headers['content-type'] ?? 'application/octet-stream' })
      response.pipe(res)
    })
    upstream.on('timeout', () => upstream.destroy())
    upstream.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end() })
    res.on('close', () => upstream.destroy())
  })
  await new Promise<void>((ready, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', ready)
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new StudioError('TOOL_ERROR')
  return { port: address.port, close() { server.close(); server.closeAllConnections() } }
}

// Seatbelt regexes do not support inline case flags.
function insensitive(pattern: string) {
  return pattern.replace(/[a-z]/g, c => '[' + c + c.toUpperCase() + ']')
}

function escapeRegex(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

const policy = String.raw`(version 1)
(deny default)
(allow process-fork process-exec sysctl-read file-read-metadata file-map-executable)
(allow file-read* (subpath "/usr") (subpath "/System/Library") (subpath "/bin") (literal "/dev/null") (literal "/dev/random") (literal "/dev/urandom") (subpath "/private/var/db/dyld") (literal "/private/etc/hosts") (subpath "/Library/Developer/CommandLineTools") (subpath "/Library/Apple"))
(allow file-write* (literal "/dev/null"))
(allow signal (target same-sandbox))
(allow mach-lookup (global-name "com.apple.system.logger") (global-name "com.apple.system.notification_center"))
(allow file-read* (literal "/") (subpath (param "NODE")))
(allow file-read* file-write* (subpath (param "ROOT")) (subpath (param "TEMP")))
(deny file-write-unlink (literal (param "ROOT")))
(deny file-read-data file-write* (regex #"${insensitive(String.raw`/(\.env([^/]*)?|\.ssh|\.aws|\.gnupg|\.npmrc|\.netrc|\.github-bindings[^/]*|\.user-credentials[^/]*|\.model-accounts[^/]*|config\.json|credentials?[^/]*|secrets?([^/]*\.)?json|[^/]+\.(pem|key|sqlite|sqlite3|db|p12|pfx|jks|keystore)|id_(rsa|ed25519|ecdsa|dsa))(/|$)`)}"))
(deny file-write* (regex #"${insensitive(String.raw`/\.git/(config|hooks)(/|$)`)}"))
`

function launchSeatbelt(root: string, home: string, port: number, allowedRegistries: readonly string[], command: string) {
  const params = { ROOT: root, TEMP: home, NODE: dirname(process.execPath) }
  const dirs = [params.NODE, '/usr/bin', '/bin', '/usr/local/bin', '/opt/homebrew/bin']
  // Allow project-local dev DBs and .env.local/.env.example strictly inside ROOT.
  // Host secrets (config.json, ~/.ssh, data/studio.sqlite, .github-bindings*) remain denied.
  const projectLocalDev = insensitive(String.raw`(\.env\.(local|example)|[^/]+\.(sqlite|sqlite3|db)(-wal|-shm|-journal)?)`)
  let profile = policy +
    '(allow file-read-data file-write* (regex #"^' + escapeRegex(root) + '/(.*/)?' + projectLocalDev + '$"))\n' +
    '(allow network-outbound (remote tcp "localhost:' + port + '"))\n' +
    '(allow network-bind network-inbound (local tcp "localhost:*"))\n'
  const args = Object.entries(params).flatMap(([key, value]) => ['-D', key + '=' + value])
  // Read-only access to Homebrew Go toolchain / libraries if installed.
  if (existsSync('/opt/homebrew/opt/go') || existsSync('/opt/homebrew/Cellar/go')) {
    profile += '(allow file-read* (subpath "/opt/homebrew/opt/go") (subpath "/opt/homebrew/Cellar/go") (literal "/opt/homebrew/bin/go") (literal "/opt/homebrew/bin/gofmt"))\n'
  }
  for (const name of ['npm', 'pnpm']) {
    const dir = process.env.PATH?.split(':').find(d => d.startsWith('/') && existsSync(join(d, name)))
    if (!dir) continue
    const pkg = dirname(dirname(realpathSync(join(dir, name))))
    if (!pkg.endsWith('/' + name)) continue
    dirs.push(dir)
    args.push('-D', name + '=' + pkg)
    profile += '(allow file-read* (subpath (param "' + name + '")))\n'
  }
  const allowSet = new Set(allowedRegistries.map(host => host.toLowerCase()))
  const env: NodeJS.ProcessEnv = {
    PATH: [...new Set(dirs)].join(':'),
    HOME: home,
    TMPDIR: home,
    LANG: 'en_US.UTF-8',
    CI: 'true',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    npm_config_registry: 'http://127.0.0.1:' + port + '/',
    npm_config_audit: 'false',
    npm_config_replace_registry_host: 'always',
    npm_config_fetch_retries: '1',
    PIP_CACHE_DIR: join(home, 'pip-cache'),
    PIP_DISABLE_PIP_VERSION_CHECK: '1',
    GOPATH: join(home, 'go'),
    GOMODCACHE: join(home, 'go/pkg/mod'),
    GOCACHE: join(home, 'go-build'),
    GOSUMDB: 'off'
  }
  if (allowSet.has('pypi.org')) {
    env.PIP_INDEX_URL = `http://127.0.0.1:${port}/pypi.org/simple/`
    env.PIP_TRUSTED_HOST = '127.0.0.1'
  }
  if (allowSet.has('proxy.golang.org')) {
    env.GOPROXY = `http://127.0.0.1:${port}/proxy.golang.org`
  }
  return spawn(seatbeltLauncher, [...args, '-p', profile, '/bin/sh', '-c', command], {
    detached: true, cwd: root, stdio: ['ignore', 'pipe', 'pipe'], env
  })
}

export function createTerminals(config: RuntimeConfig['terminal'], database: string) {
  const backend = detectSandboxBackend(config.backend)
  const jobs = new Map<string, Job>()
  let active = 0
  let closed = false

  function stopProject(projectId?: string) {
    for (const job of jobs.values()) if (!projectId || job.projectId === projectId) job.stop('权限变化或服务关闭')
  }
  function lookup(id: string, projectId?: string) {
    const job = jobs.get(id)
    if (!job || (projectId && projectId !== job.projectId)) throw new StudioError('NOT_FOUND')
    return job
  }

  async function run(workspace: Workspace, input: z.infer<typeof shellInput>, id: string, signal: AbortSignal) {
    const { root, projectId, sanitize } = workspace
    if (!config.enabled || closed || active >= config.maxProcesses) throw new StudioError('TOOL_FORBIDDEN')
    if (backend === 'unavailable') throw new StudioError('SANDBOX_UNAVAILABLE')
    active++
    let home: string | undefined
    let proxy: Awaited<ReturnType<typeof registryProxy>> | undefined
    const containerName = backend === 'docker' ? 'studio-' + id.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) : ''
    function cleanup() {
      active--
      proxy?.close()
      if (home) rmSync(home, { recursive: true, force: true, maxRetries: 2 })
    }
    try {
      workspace.verify()
      signal.throwIfAborted()
      const protectedPaths = [homedir(), process.cwd(), resolve(database), realpathSync(tmpdir()), dirname(process.execPath),
        ...workspace.store.listProjects().filter(p => p.id !== projectId).map(p => p.path)]
      if (closed || /^\/(System|Library|usr|bin|sbin|opt|private\/etc|dev)(\/|$)/i.test(root) || root === '/' || realpathSync(root) !== root ||
          protectedPaths.some(p => p === root || p.startsWith(root + '/'))) throw new StudioError('TOOL_FORBIDDEN')

      let child: ChildProcess
      if (backend === 'seatbelt') {
        proxy = await registryProxy(config.allowedRegistries)
        home = realpathSync(mkdtempSync(join(tmpdir(), 'studio-shell-')))
        child = launchSeatbelt(root, home, proxy.port, config.allowedRegistries, input.command)
      } else {
        const dockerBin = findBinary('docker')
        if (!dockerBin) throw new StudioError('SANDBOX_UNAVAILABLE')
        child = spawn(dockerBin, buildDockerArgs(config, root, input.command, containerName), {
          detached: true, stdio: ['ignore', 'pipe', 'pipe']
        })
      }

      const result: Result = { id, running: true, passed: null, exitCode: null, stdout: '', stderr: '', truncated: false }
      const read = () => sanitize({ ...result })
      function kill() {
        if (backend === 'docker' && containerName) {
          const dockerBin = findBinary('docker')
          if (dockerBin) spawn(dockerBin, ['rm', '-f', containerName], { stdio: 'ignore' }).unref()
        }
        if (child.pid) try { process.kill(-child.pid, 'SIGKILL') } catch { /* already exited */ }
      }
      function stop(reason: string) {
        if (!result.running) return
        result.reason = reason
        kill()
      }
      jobs.set(id, { projectId, read, stop })
      for (const key of ['stdout', 'stderr'] as const) {
        child[key]?.setEncoding('utf8').on('data', (chunk: string) => {
          const value = result[key] + chunk
          if (value.length > config.maxOutputChars) result.truncated = true
          result[key] = value.slice(-config.maxOutputChars)
        })
      }
      const abort = () => stop('任务取消')
      signal.addEventListener('abort', abort, { once: true })
      const timer = setTimeout(() => stop('执行超时'), input.background ? config.backgroundMs : config.timeoutMs)
      child.once('error', () => stop('启动失败'))
      child.once('exit', kill)
      const done = new Promise<Result>(finish => child.once('close', code => {
        clearTimeout(timer)
        signal.removeEventListener('abort', abort)
        result.running = false
        result.exitCode = code
        result.passed = code === 0 && !result.reason
        finish(read())
        setTimeout(() => jobs.delete(id), 600000).unref()
        if (jobs.size > 64) {
          for (const [key, job] of jobs) {
            if (!job.read().running) jobs.delete(key)
            if (jobs.size <= 64) break
          }
        }
        try { cleanup() } catch { /* best-effort temporary directory cleanup */ }
      }))
      return input.background ? Promise.race([done, new Promise<Result>(r => setTimeout(() => r(read()), 500))]) : done
    } catch (error) {
      cleanup()
      throw error
    }
  }

  return {
    enabled: config.enabled && backend !== 'unavailable',
    backend,
    dockerImage: config.dockerImage,
    dockerNetwork: config.dockerNetwork,
    allowedRegistries: config.allowedRegistries,
    lookup,
    run,
    stopProject,
    close() { closed = true; stopProject() }
  }
}

import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { IdParam, StudioError, type Store } from '@studio/shared'
import { githubClient, type GitHubAppConfig } from './githubApp'
import { git, githubUrl } from './git'
import { validRepository } from './changes'

const device = z.object({
  device_code: z.string().min(1), user_code: z.string().min(1).max(32), expires_in: z.int().positive(),
  interval: z.int().positive()
})
const binding = z.object({ repository: z.string(), baseBranch: z.string(), login: z.string() })
const saved = z.object({ appId: z.string(), installationId: z.string(), projects: z.record(z.uuid(), binding) })
const baseName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/)
type Attempt = {
  code: string; until: number; next: number; interval: number; pending?: boolean;
  account?: { token: string; login: string }
}

async function githubAuth(path: '/login/device/code' | '/login/oauth/access_token', fields: Record<string, string>) {
  const response = await fetch('https://github.com' + path, {
    method: 'POST', headers: { accept: 'application/json' }, body: new URLSearchParams(fields),
    signal: AbortSignal.timeout(12000), redirect: 'error'
  }).catch(() => { throw new StudioError('GITHUB_NETWORK_ERROR') })
  if (!response.ok) throw new StudioError('GITHUB_DEVICE_FAILED')
  return response.json()
}

export function githubCredentials(app: GitHubAppConfig | null, root?: string) {
  const directory = root && join(root, 'data')
  const path = directory && join(directory, '.github-bindings.json')
  let bindings: z.infer<typeof saved>['projects'] = {}
  if (path && app && lstatSync(path, { throwIfNoEntry: false })) {
    const stat = lstatSync(path)
    if (lstatSync(directory!).isSymbolicLink() || !stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0) {
      throw new StudioError('GITHUB_BINDINGS_UNSAFE')
    }
    const data = saved.parse(JSON.parse(readFileSync(path, 'utf8')))
    if (data.appId === app.appId && data.installationId === app.installationId) bindings = data.projects
  }

  function current() {
    if (!app) return null
    return { ...app, projects: { ...app.projects, ...bindings } }
  }
  function persist(id: string, value: z.infer<typeof binding>) {
    if (!path || !directory || !app) throw new StudioError('LOGIN_NOT_CONFIGURED')
    const projects = { ...bindings, [id]: value }
    const temporary = path + '.' + randomUUID()
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    if (lstatSync(directory).isSymbolicLink()) throw new StudioError('GITHUB_BINDINGS_UNSAFE')
    try {
      writeFileSync(temporary, JSON.stringify({ appId: app.appId, installationId: app.installationId, projects }), {
        flag: 'wx', mode: 0o600, flush: true
      })
      renameSync(temporary, path)
      bindings = projects
    } finally {
      try { unlinkSync(temporary) } catch { /* The file was renamed or never created. */ }
    }
  }

  const attempts = new Map<string, Attempt>()
  let starting = false

  function register(server: FastifyInstance, scope: (req: FastifyRequest) => Store, isCurrent: (req: FastifyRequest) => boolean) {
    const prefix = '/api/projects/credentials/github'
    function session(req: FastifyRequest) {
      if (!root || !req.user.admin || !isCurrent(req)) throw new StudioError('FORBIDDEN')
      return req.user.id + ':' + (req.sessionRevision ?? '')
    }
    const cleanup = setInterval(() => {
      for (const [key, attempt] of attempts) if (attempt.until <= Date.now()) attempts.delete(key)
    }, 60000)
    cleanup.unref()
    server.addHook('onClose', async () => { clearInterval(cleanup); attempts.clear() })

    server.get(prefix, async req => {
      session(req)
      return { configured: !!app?.clientId, projects: current()?.projects ?? {} }
    })
    server.post(prefix + '/device', async req => {
      const key = session(req)
      if (!app?.clientId) throw new StudioError('LOGIN_NOT_CONFIGURED')
      if (starting) throw new StudioError('GITHUB_DEVICE_BUSY')
      starting = true
      try {
        const result = device.parse(await githubAuth('/login/device/code', { client_id: app.clientId }))
        session(req)
        const interval = Math.max(5, result.interval) * 1000
        const until = Date.now() + Math.min(result.expires_in, 900) * 1000
        attempts.set(key, { code: result.device_code, until, interval, next: Date.now() + interval })
        return { code: result.user_code, expiresAt: until, intervalMs: interval, url: 'https://github.com/login/device' }
      } finally { starting = false }
    })
    server.post(prefix + '/device/poll', async req => {
      const key = session(req)
      const a = attempts.get(key)
      if (!a || a.until <= Date.now() || !app?.clientId) return { status: 'expired' }
      if (a.account) return { status: 'ready', login: a.account.login }
      if (a.pending || a.next > Date.now()) return { status: 'pending', intervalMs: a.interval }
      a.pending = true
      try {
        const token = z.object({ access_token: z.string().optional(), error: z.string().optional() }).parse(
          await githubAuth('/login/oauth/access_token', {
            client_id: app.clientId, device_code: a.code, grant_type: 'urn:ietf:params:oauth:grant-type:device_code'
          })
        )
        if (token.error === 'slow_down') a.interval += 5000
        else if (token.error === 'authorization_pending') { /* GitHub still awaits user approval. */ }
        else if (token.access_token) {
          const response = await fetch('https://api.github.com/user', {
            headers: { authorization: 'Bearer ' + token.access_token, accept: 'application/vnd.github+json' },
            redirect: 'error', signal: AbortSignal.timeout(10000)
          })
          if (!response.ok) throw new StudioError('GITHUB_APP_ACCESS_DENIED')
          const { login } = z.object({ login: z.string() }).parse(await response.json())
          session(req)
          if (attempts.get(key) !== a) throw new StudioError('GITHUB_DEVICE_FAILED')
          a.account = { token: token.access_token, login }
          a.until = Date.now() + 5 * 60000
          return { status: 'ready', login }
        } else {
          attempts.delete(key)
          return { status: token.error === 'access_denied' ? 'denied' : 'expired' }
        }
        return { status: 'pending', intervalMs: a.interval }
      } finally {
        a.pending = false
        a.next = Date.now() + a.interval
      }
    })

    server.put(prefix + '/:id', async req => {
      const key = session(req)
      const { id } = IdParam.parse(req.params)
      const a = attempts.get(key)
      if (!a?.account || a.until <= Date.now() || !app) throw new StudioError('GITHUB_DEVICE_FAILED')
      const project = scope(req).listProjects().find(p => p.id === id)
      if (!project || !await validRepository(project.path)) throw new StudioError('GIT_NOT_REPOSITORY')
      const signal = AbortSignal.timeout(30000)
      const origin = (await git(project.path, ['config', '--local', '--get', 'remote.origin.url'], signal)
        .catch(() => { throw new StudioError('GITHUB_REPOSITORY_MISMATCH') })).trim()
      const repository = githubUrl(origin).slice('https://github.com/'.length, -4)
      const client = githubClient(app, repository, signal)
      const userRepo = await client.repository(a.account.token)
      if (!userRepo.permissions?.push) throw new StudioError('GITHUB_APP_ACCESS_DENIED')
      const installationRepo = await client.repository(await client.installToken())
      session(req)
      if (attempts.get(key) !== a || a.until <= Date.now()) throw new StudioError('GITHUB_DEVICE_FAILED')
      const value = { repository: installationRepo.full_name,
        baseBranch: baseName.parse(project.baselineBranch ?? installationRepo.default_branch), login: a.account.login }
      persist(id, value)
      return value
    })
  }
  return { register, current }
}

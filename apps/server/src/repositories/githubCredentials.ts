import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { StudioError } from '@studio/shared'
import { githubClient, type GitHubAppConfig } from './githubApp'
import { githubUrl } from './git'

const device = z.object({
  device_code: z.string().min(1), user_code: z.string().min(1).max(32), expires_in: z.int().positive(),
  interval: z.int().positive()
})
const binding = z.object({
  repository: z.string(), baseBranch: z.string(), login: z.string(), installationId: z.string().optional()
})
const grant = z.object({ token: z.string().min(1), login: z.string(), expiresAt: z.number().nullable() })
const repositorySchema = z.object({ full_name: z.string(), private: z.boolean(), default_branch: z.string(),
  permissions: z.object({ push: z.boolean() }).optional() })
const installationPage = z.object({ installations: z.array(z.object({ id: z.int().positive(),
  app_id: z.int().positive(), account: z.object({ login: z.string() }).nullable()
})) })
const repoPage = z.object({ repositories: z.array(repositorySchema) })

async function userApi(path: string, token: string, signal: AbortSignal) {
  const response = await fetch('https://api.github.com' + path, {
    headers: { authorization: 'Bearer ' + token, accept: 'application/vnd.github+json' },
    redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(10000)])
  }).catch(() => { throw new StudioError('GITHUB_NETWORK_ERROR') })
  if (response.status === 401) throw new StudioError('GITHUB_DEVICE_FAILED')
  if (!response.ok) throw new StudioError('GITHUB_APP_ACCESS_DENIED')
  return { data: await response.json(), more: /rel="next"/.test(response.headers.get('link') ?? '') }
}

async function pages<T>(path: string, token: string, signal: AbortSignal, parse: (data: unknown) => T[]) {
  const results: T[] = []
  for (let page = 1; ; page++) {
    const { data, more } = await userApi(path + '?per_page=100&page=' + page, token, signal)
    results.push(...parse(data))
    if (!more) return results
  }
}
const saved = z.object({ appId: z.string(), installationId: z.string(), projects: z.record(z.uuid(), binding), account: grant.optional() })
const baseName = z.string().min(1).max(200).regex(/^[A-Za-z0-9][A-Za-z0-9._/-]*$/)
type Attempt = {
  code: string; until: number; next: number; interval: number; pending?: boolean;
  account?: z.infer<typeof grant>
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
  let account: z.infer<typeof grant> | undefined
  let bindings: z.infer<typeof saved>['projects'] = {}
  if (path && app && lstatSync(path, { throwIfNoEntry: false })) {
    const stat = lstatSync(path)
    if (lstatSync(directory!).isSymbolicLink() || !stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0) {
      throw new StudioError('GITHUB_BINDINGS_UNSAFE')
    }
    const data = saved.parse(JSON.parse(readFileSync(path, 'utf8')))
    if (data.appId === app.appId && data.installationId === app.installationId) {
      account = data.account
      bindings = data.projects
    }
  }

  function current() {
    if (!app) return null
    const active = !!account && (account.expiresAt === null || account.expiresAt > Date.now())
    const usable = Object.fromEntries(Object.entries(bindings).filter(([, value]) => !value.installationId || active))
    return { ...app, projects: { ...app.projects, ...usable } }
  }
  function user() {
    if (!account || (account.expiresAt !== null && account.expiresAt <= Date.now())) throw new StudioError('GITHUB_DEVICE_FAILED')
    return account
  }

  function persist(projects: typeof bindings, nextAccount: typeof account) {
    if (!path || !directory || !app) throw new StudioError('LOGIN_NOT_CONFIGURED')
    const temporary = path + '.' + randomUUID()
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    if (lstatSync(directory).isSymbolicLink()) throw new StudioError('GITHUB_BINDINGS_UNSAFE')
    try {
      writeFileSync(temporary, JSON.stringify({ appId: app.appId, installationId: app.installationId, projects, account: nextAccount }), {
        flag: 'wx', mode: 0o600, flush: true
      })
      renameSync(temporary, path)
      bindings = projects
      account = nextAccount
    } finally {
      try { unlinkSync(temporary) } catch { /* The file was renamed or never created. */ }
    }
  }

  const attempts = new Map<string, Attempt>()
  let starting = false

  let currentSession: ((req: FastifyRequest) => boolean) | undefined
  function session(req: FastifyRequest) {
    if (!root || !req.user.admin || !currentSession?.(req)) throw new StudioError('FORBIDDEN')
    return req.user.id + ':' + (req.sessionRevision ?? '')
  }

  async function installations(token: string, signal: AbortSignal) {
    return (await pages('/user/installations', token, signal, data => installationPage.parse(data).installations))
      .filter(item => String(item.app_id) === app?.appId && item.account)
  }

  async function authorizeImport(req: FastifyRequest, repository: string, installationId: string, signal: AbortSignal) {
    session(req)
    const signedIn = user()
    if (!app) throw new StudioError('LOGIN_NOT_CONFIGURED')
    const name = githubUrl(repository).slice('https://github.com/'.length, -4)
    const installation = (await installations(signedIn.token, signal)).find(item => String(item.id) === installationId)
    if (!installation || installation.account?.login.toLowerCase() !== name.split('/')[0].toLowerCase()) {
      throw new StudioError('GITHUB_APP_ACCESS_DENIED')
    }
    const client = githubClient({ ...app, installationId }, name, signal)
    const verified = await client.repository(signedIn.token)
    const token = await client.installToken(true)
    await client.repository(token)
    session(req)
    if (user() !== signedIn) throw new StudioError('GITHUB_DEVICE_FAILED')
    const baseBranch = baseName.parse(verified.default_branch)
    return { token, repository: verified.full_name, baseBranch, bind(id: string, importedBase = baseBranch) {
      session(req)
      if (user() !== signedIn) throw new StudioError('GITHUB_DEVICE_FAILED')
      if (verified.permissions?.push) persist({ ...bindings, [id]: {
        repository: verified.full_name, baseBranch: importedBase, installationId, login: signedIn.login
      } }, signedIn)
    } }
  }

  async function createRepository(req: FastifyRequest, input: { name: string; private: boolean; description?: string }, signal: AbortSignal) {
    session(req)
    const signedIn = user()
    if (!app) throw new StudioError('LOGIN_NOT_CONFIGURED')
    const response = await fetch('https://api.github.com/user/repos', {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]),
      headers: {
        authorization: 'Bearer ' + signedIn.token,
        accept: 'application/vnd.github+json',
        'content-type': 'application/json',
        'x-github-api-version': '2022-11-28'
      },
      body: JSON.stringify({
        name: input.name,
        private: input.private,
        ...(input.description ? { description: input.description } : {}),
        auto_init: false
      })
    }).catch(() => { throw new StudioError('GITHUB_NETWORK_ERROR') })
    if (response.status === 401) throw new StudioError('GITHUB_DEVICE_FAILED')
    if (response.status === 403 || response.status === 404) {
      await response.body?.cancel()
      throw new StudioError('GITHUB_REPO_CREATE_DENIED')
    }
    if (response.status === 422) {
      await response.body?.cancel()
      throw new StudioError('GITHUB_REPO_EXISTS')
    }
    if (!response.ok) {
      await response.body?.cancel()
      throw new StudioError('GITHUB_OPERATION_FAILED')
    }
    const created = repositorySchema.parse(await response.json())
    const owner = created.full_name.split('/')[0].toLowerCase()
    const installation = (await installations(signedIn.token, signal)).find(item => item.account?.login.toLowerCase() === owner)
    if (!installation) throw new StudioError('GITHUB_APP_ACCESS_DENIED')
    const installationId = String(installation.id)
    const baseBranch = baseName.parse(created.default_branch || 'main')
    return {
      repository: created.full_name,
      installationId,
      baseBranch,
      bind(id: string, importedBase = baseBranch) {
        session(req)
        if (user() !== signedIn) throw new StudioError('GITHUB_DEVICE_FAILED')
        persist({ ...bindings, [id]: {
          repository: created.full_name, baseBranch: importedBase, installationId, login: signedIn.login
        } }, signedIn)
      }
    }
  }

  async function linkExisting(req: FastifyRequest, repository: string, installationId: string, signal: AbortSignal) {
    session(req)
    const signedIn = user()
    if (!app) throw new StudioError('LOGIN_NOT_CONFIGURED')
    const name = githubUrl(repository).slice('https://github.com/'.length, -4)
    const installation = (await installations(signedIn.token, signal)).find(item => String(item.id) === installationId)
    if (!installation || installation.account?.login.toLowerCase() !== name.split('/')[0].toLowerCase()) {
      throw new StudioError('GITHUB_APP_ACCESS_DENIED')
    }
    const client = githubClient({ ...app, installationId }, name, signal)
    const verified = await client.repository(signedIn.token)
    session(req)
    if (user() !== signedIn) throw new StudioError('GITHUB_DEVICE_FAILED')
    const baseBranch = baseName.parse(verified.default_branch || 'main')
    return {
      repository: verified.full_name,
      installationId,
      baseBranch,
      bind(id: string, importedBase = baseBranch) {
        session(req)
        if (user() !== signedIn) throw new StudioError('GITHUB_DEVICE_FAILED')
        persist({ ...bindings, [id]: {
          repository: verified.full_name, baseBranch: importedBase, installationId, login: signedIn.login
        } }, signedIn)
      }
    }
  }

  function register(server: FastifyInstance, isCurrent: (req: FastifyRequest) => boolean) {
    currentSession = isCurrent
    const prefix = '/api/projects/credentials/github'
    const cleanup = setInterval(() => {
      for (const [key, attempt] of attempts) if (attempt.until <= Date.now()) attempts.delete(key)
    }, 60000)
    cleanup.unref()
    server.addHook('onClose', async () => { clearInterval(cleanup); attempts.clear() })

    server.get(prefix, async req => {
      session(req)
      const active = account && (account.expiresAt === null || account.expiresAt > Date.now())
      return { configured: !!app?.clientId, login: active ? account?.login : null }
    })
    server.get(prefix + '/repositories', async req => {
      session(req)
      const { token } = user()
      const signal = AbortSignal.timeout(45000)
      const repos = []
      for (const installation of await installations(token, signal)) {
        const installationId = String(installation.id)
        const items = await pages('/user/installations/' + installationId + '/repositories', token, signal,
          data => repoPage.parse(data).repositories)
        repos.push(...items.map(item => ({
          name: item.full_name, private: item.private, defaultBranch: item.default_branch, installationId
        })))
      }
      session(req)
      if (user().token !== token) throw new StudioError('GITHUB_DEVICE_FAILED')
      return repos.sort((a, b) => a.name.localeCompare(b.name))
    })
    server.delete(prefix, async req => {
      session(req)
      attempts.clear()
      persist({}, undefined)
      return { ok: true }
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
        const token = z.object({ access_token: z.string().optional(), expires_in: z.int().positive().optional(), error: z.string().optional() }).parse(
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
          a.account = { token: token.access_token, login, expiresAt: token.expires_in ? Date.now() + token.expires_in * 1000 : null }
          if (account && account.login.toLowerCase() !== login.toLowerCase()) persist({}, a.account)
          else persist(bindings, a.account)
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

  }
  return { register, current, authorizeImport, linkExisting, createRepository }
}

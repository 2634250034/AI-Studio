import { execFileSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, it, vi } from 'vitest'
import { parseConfig } from '@studio/config'
import { createRuntime } from '@studio/ai-core'
import { openDatabase } from '@studio/database'
import type { AgentEvent, Provider, ToolCall } from '@studio/shared'
import * as gitCommands from '../src/repositories/git'
import { createWorkspaceTools } from '../src/workspace'

it('creates a task branch, commits only selected files and publishes the exact approved commit', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'studio-github-')))
  const repo = join(root, 'work')
  const remote = join(root, 'remote.git')
  const cli = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args], {
    encoding: 'utf8', env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim()
  cli(root, 'init', '-b', 'main', 'work')
  cli(root, 'init', '--bare', '-b', 'main', 'remote.git')
  writeFileSync(join(repo, 'readme.txt'), 'base\n')
  cli(repo, 'add', 'readme.txt')
  cli(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'base')
  cli(repo, 'push', remote, 'main')
  const base = cli(repo, 'rev-parse', 'HEAD')
  cli(repo, 'remote', 'add', 'origin', 'https://github.com/fixture/test.git')
  const store = openDatabase(':memory:', { details: true, sanitize: v => v })
  const projectId = store.addProject('Test', repo, {
    executionMode: 'auto', defaultBotId: null, initializeGit: false, protectLargeFiles: true, trusted: false, baselineBranch: null
  }).id
  const conversationId = store.createConversation('frontend', { mode: 'project', projectId })
  const key = join(root, 'app.pem')
  writeFileSync(key, generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 })
  const config = parseConfig({
    protocol: 'openai', API_KEY: 'mock', API_URL: 'https://mock.invalid', models: { main: 'test' },
    githubApp: { appId: '10', installationId: '20', privateKeyPath: key,
      projects: { [projectId]: { repository: 'fixture/test', baseBranch: 'main' } } }
  })
  const actualGit = gitCommands.git
  const push = vi.fn()
  const api: string[] = []
  vi.spyOn(gitCommands, 'git').mockImplementation(async (...args) => {
    const command = args[1]
    if (!command.includes('push')) return actualGit(...args)
    push(args[4], command.at(-1))
    cli(repo, 'push', remote, command.at(-1)!)
    return ''
  })
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    api.push(url)
    if (url.endsWith('/access_tokens')) {
      expect(JSON.parse(String(init.body))).toMatchObject({ repositories: ['test'], permissions: { contents: 'write', pull_requests: 'write' } })
      return Response.json({ token: 'fixture-installation-token' })
    }
    if (url.includes('/git/ref/')) return Response.json({ object: { sha: base } })
    if (url.includes('/pulls?')) return Response.json([])
    return Response.json({ number: 12, html_url: 'https://github.com/fixture/test/pull/12', head: { sha: cli(repo, 'rev-parse', 'HEAD') } })
  })
  try {
    let toolCall: ToolCall | undefined
    const provider: Provider = async req => {
      await req.onRequest('{}')
      const calls = toolCall ? [toolCall] : []
      toolCall = undefined
      if (!calls.length) req.onDelta('done')
      return { calls, text: calls.length ? '' : 'done', generation: {
        rawOutput: '', ttftMs: 1, reasoningSummary: null,
        usage: { inputTokens: 1, outputTokens: 1, cacheHit: null, cachedInputTokens: null, estimatedCostUsd: null }
      } }
    }
    const runtime = createRuntime({
      config, store, provider, projectTools: (projectId, conversationId) => createWorkspaceTools({
        store, sanitize: v => v, projectId, conversationId, checks: [], githubApp: config.githubApp
      })
    })
    async function turn(name: string, args: ToolCall['arguments'], approval?: boolean) {
      toolCall = { name, arguments: args, callId: crypto.randomUUID() }
      const events: AgentEvent[] = []
      await runtime.run({ conversationId, text: name, signal: AbortSignal.timeout(10000), emit(e) {
        events.push(e)
        if (e.type === 'review.requested') runtime.review(e.traceId, e.requestId, approval === true)
      } })
      const result = store.history(conversationId).map(r => r.message).findLast(m => m.role === 'tool')
      return { events, result }
    }
    expect((await turn('git_create_task_branch', { branch: 'studio/sample' })).result?.isError).toBe(false)
    writeFileSync(join(repo, 'readme.txt'), 'changed\n')
    writeFileSync(join(repo, 'unselected.txt'), 'unselected\n')
    expect((await turn('git_commit_task', { message: 'Update readme', files: ['readme.txt'] })).result?.isError).toBe(false)
    const commit = cli(repo, 'rev-parse', 'HEAD')
    expect(cli(repo, 'show', '--pretty=format:', '--name-only', 'HEAD')).toBe('readme.txt')
    const args = { repository: 'fixture/test', branch: 'studio/sample', base: 'main', commit, title: 'Example', description: 'Test' }
    const denied = await turn('github_publish_pr', args, false)
    expect(denied.events.find(e => e.type === 'review.requested')).toMatchObject({ arguments: args })
    expect(denied.result?.isError).toBe(true)
    expect(api).toHaveLength(0)
    expect(push).not.toHaveBeenCalled()
    expect((await turn('github_publish_pr', { ...args, commit: base }, true)).result?.isError).toBe(true)
    expect(push).not.toHaveBeenCalled()
    const allowed = await turn('github_publish_pr', args, true)
    expect(allowed.result).toMatchObject({ isError: false, result: { number: 12, url: 'https://github.com/fixture/test/pull/12' } })
    expect(push).toHaveBeenCalledWith('fixture-installation-token', commit + ':refs/heads/studio/sample')
    expect(cli(remote, 'rev-parse', 'refs/heads/studio/sample')).toBe(commit)
  } finally {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    store.close()
    rmSync(root, { recursive: true, force: true })
  }
}, 20000)

it('initializes an empty repository baseline with review, then delivers a task branch PR', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'studio-github-empty-')))
  const repo = join(root, 'work')
  const remote = join(root, 'remote.git')
  const cli = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args], {
    encoding: 'utf8', env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim()
  cli(root, 'init', '-b', 'main', 'work')
  cli(root, 'init', '--bare', '-b', 'main', 'remote.git')
  cli(repo, 'remote', 'add', 'origin', 'https://github.com/fixture/empty.git')
  writeFileSync(join(repo, 'README.md'), '# Empty Start\n')
  const store = openDatabase(':memory:', { details: true, sanitize: v => v })
  const projectId = store.addProject('Empty', repo, {
    executionMode: 'auto', defaultBotId: null, initializeGit: false, protectLargeFiles: true, trusted: false, baselineBranch: 'main'
  }).id
  const conversationId = store.createConversation('frontend', { mode: 'project', projectId })
  const key = join(root, 'app.pem')
  writeFileSync(key, generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 })
  const config = parseConfig({
    protocol: 'openai', API_KEY: 'mock', API_URL: 'https://mock.invalid', models: { main: 'test' },
    githubApp: { appId: '10', installationId: '20', privateKeyPath: key,
      projects: { [projectId]: { repository: 'fixture/empty', baseBranch: 'main' } } }
  })
  const actualGit = gitCommands.git
  let remoteMain: string | null = null
  const push = vi.fn()
  vi.spyOn(gitCommands, 'git').mockImplementation(async (...args) => {
    const command = args[1]
    if (!command.includes('push')) return actualGit(...args)
    const refspec = command.at(-1)!
    push(args[4], refspec)
    cli(repo, 'push', remote, refspec)
    if (refspec.endsWith(':refs/heads/main')) remoteMain = refspec.split(':')[0]
    return ''
  })
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/access_tokens')) return Response.json({ token: 'fixture-installation-token' })
    if (url.includes('/git/ref/')) {
      if (!remoteMain) return Response.json({ message: 'Git Repository is empty.' }, { status: 409 })
      return Response.json({ object: { sha: remoteMain } })
    }
    if (url.includes('/pulls?')) return Response.json([])
    return Response.json({ number: 1, html_url: 'https://github.com/fixture/empty/pull/1', head: { sha: cli(repo, 'rev-parse', 'HEAD') } })
  })
  try {
    let toolCall: ToolCall | undefined
    const provider: Provider = async req => {
      await req.onRequest('{}')
      const calls = toolCall ? [toolCall] : []
      toolCall = undefined
      if (!calls.length) req.onDelta('done')
      return { calls, text: calls.length ? '' : 'done', generation: {
        rawOutput: '', ttftMs: 1, reasoningSummary: null,
        usage: { inputTokens: 1, outputTokens: 1, cacheHit: null, cachedInputTokens: null, estimatedCostUsd: null }
      } }
    }
    const runtime = createRuntime({
      config, store, provider, projectTools: (pid, cid) => createWorkspaceTools({
        store, sanitize: v => v, projectId: pid, conversationId: cid, checks: [], githubApp: config.githubApp
      })
    })
    async function turn(name: string, args: ToolCall['arguments'], approval?: boolean) {
      toolCall = { name, arguments: args, callId: crypto.randomUUID() }
      const events: AgentEvent[] = []
      await runtime.run({ conversationId, text: name, signal: AbortSignal.timeout(10000), emit(e) {
        events.push(e)
        if (e.type === 'review.requested') runtime.review(e.traceId, e.requestId, approval === true)
      } })
      const result = store.history(conversationId).map(r => r.message).findLast(m => m.role === 'tool')
      return { events, result }
    }

    // Creating a task branch before baseline commit fails cleanly
    expect((await turn('git_create_task_branch', { branch: 'studio/first' })).result?.isError).toBe(true)

    // Denied baseline initialization does NOT commit or push
    const denied = await turn('git_init_baseline', { message: 'Initial commit', files: ['README.md'] }, false)
    expect(denied.result?.isError).toBe(true)
    expect(push).not.toHaveBeenCalled()

    // Approved baseline commit pushes main and unblocks normal task branch + PR flow
    const initRes = await turn('git_init_baseline', { message: 'Initial commit', files: ['README.md'] }, true)
    expect(initRes.result?.isError).toBe(false)
    const baseSha = cli(repo, 'rev-parse', 'HEAD')
    expect(initRes.result).toMatchObject({ result: { repository: 'fixture/empty', base: 'main', commit: baseSha, initialized: true } })
    expect(remoteMain).toBe(baseSha)

    expect((await turn('git_create_task_branch', { branch: 'studio/first' })).result?.isError).toBe(false)
    writeFileSync(join(repo, 'README.md'), '# First PR\n')
    expect((await turn('git_commit_task', { message: 'Update README', files: ['README.md'] })).result?.isError).toBe(false)
    const prCommit = cli(repo, 'rev-parse', 'HEAD')
    const prArgs = { repository: 'fixture/empty', branch: 'studio/first', base: 'main', commit: prCommit, title: 'First PR', description: 'From empty repo' }
    const prRes = await turn('github_publish_pr', prArgs, true)
    expect(prRes.result).toMatchObject({ isError: false, result: { number: 1, url: 'https://github.com/fixture/empty/pull/1' } })
  } finally {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    store.close()
    rmSync(root, { recursive: true, force: true })
  }
}, 20000)

it('authorizes once, lists private repositories and imports with an automatically linked installation', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'studio-github-device-')))
  const key = join(root, 'app.pem')
  writeFileSync(key, generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 })
  const { createServer } = await import('../src/index')
  const { readFileSync } = await import('node:fs')
  const { githubCredentials } = await import('../src/repositories/githubCredentials')
  const config = parseConfig({
    protocol: 'openai', API_KEY: 'mock', API_URL: 'https://mock.invalid', models: { main: 'test' },
    githubApp: { appId: '10', installationId: '20', clientId: 'client123', privateKeyPath: key, projects: {} }
  })
  const server = createServer({ config, configRoot: root, fixture: true, database: ':memory:' })
  const endpoint = '/api/projects/credentials/github'
  const now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe', env: {
    PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1'
  } })
  git('init', '-b', 'main', 'repo')
  writeFileSync(join(root, 'repo', 'readme.txt'), 'private test repository')
  git('-C', 'repo', 'add', 'readme.txt')
  git('-C', 'repo', '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'initial')
  git('-C', 'repo', 'remote', 'add', 'origin', 'https://github.com/fixture/test.git')
  let cloned = ''
  vi.spyOn(gitCommands, 'cloneGithub').mockImplementation(async (repo, directory, _, branch, token) => {
    expect(token).toBe('private-installation-token')
    expect(repo).toBe('fixture/test')
    expect(branch).toBe('main')
    cloned = directory
    git('clone', join(root, 'repo'), cloned)
    git('-C', cloned, 'remote', 'set-url', 'origin', 'https://github.com/fixture/test.git')
  })
  let polls = 0
  let push = false
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/device/code')) return Response.json({
      device_code: 'private-device-code', user_code: 'ABCD-EFGH', interval: 5, expires_in: 900
    })
    if (url.endsWith('/access_token')) {
      expect(String(init.body)).toContain('device_code=private-device-code')
      return Response.json(++polls === 1 ? { error: 'authorization_pending' } : { access_token: 'private-user-token' })
    }
    if (url.endsWith('/user')) return Response.json({ login: 'fixture' })
    if (url.includes('/user/installations?')) return Response.json({ installations: [
      { id: 21, app_id: 10, account: { login: 'fixture' } }, { id: 22, app_id: 99, account: { login: 'other-app' } }
    ] })
    if (url.includes('/user/installations/21/repositories')) {
      if (url.endsWith('page=1')) return Response.json({ repositories: [
        { full_name: 'fixture/test', private: true, default_branch: 'main' }
      ] }, { headers: { link: '<https://api.github.com/user/installations/21/repositories?page=2>; rel="next"' } })
      return Response.json({ repositories: [{ full_name: 'fixture/public', private: false, default_branch: 'main' }] })
    }
    if (url.endsWith('/access_tokens')) {
      expect(url).toContain('/21/')
      expect(JSON.parse(String(init.body))).toMatchObject({ permissions: { contents: 'read' }, repositories: ['test'] })
      return Response.json({ token: 'private-installation-token' })
    }
    return Response.json({ full_name: 'fixture/test', default_branch: 'main', permissions: { push } })
  })
  try {
    const call = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, payload?: object) => server.inject({ method, url: path, payload })
    expect((await call('POST', '/api/projects/github-import', {
      name: 'Private import', repository: 'fixture/test', installationId: '21'
    })).json().code).toBe('GITHUB_DEVICE_FAILED')
    const start = await call('POST', endpoint + '/device')
    expect(start.json()).toMatchObject({ code: 'ABCD-EFGH', url: 'https://github.com/login/device' })
    expect(start.body).not.toContain('private-device-code')
    expect((await call('POST', endpoint + '/device/poll')).json().status).toBe('pending')
    expect(polls).toBe(0)
    clock.mockReturnValue(now + 5000)
    expect((await call('POST', endpoint + '/device/poll')).json().status).toBe('pending')
    clock.mockReturnValue(now + 10000)
    const authorized = await call('POST', endpoint + '/device/poll')
    expect(authorized.json()).toEqual({ status: 'ready', login: 'fixture' })
    const response = await call('GET', endpoint + '/repositories')
    expect(response.json()).toEqual([
      { name: 'fixture/public', private: false, defaultBranch: 'main', installationId: '21' },
      { name: 'fixture/test', private: true, defaultBranch: 'main', installationId: '21' }
    ])
    push = true
    const payload = { name: 'Private import', repository: 'fixture/test', installationId: '21', executionMode: 'auto' }
    expect((await call('POST', '/api/projects/github-import', { ...payload, installationId: '22' })).json().code)
      .toBe('GITHUB_APP_ACCESS_DENIED')
    const imported = await call('POST', '/api/projects/github-import', payload)
    expect(imported.statusCode).toBe(201)
    expect(readFileSync(join(cloned, 'readme.txt'), 'utf8')).toBe('private test repository')
    expect(readFileSync(join(cloned, '.git/config'), 'utf8')).not.toContain('private-installation-token')
    const restored = githubCredentials(config.githubApp, root).current()?.projects[imported.json().id]
    expect(restored).toMatchObject({ repository: 'fixture/test', installationId: '21' })
    expect(authorized.body + response.body + imported.body).not.toContain('private-user-token')
    expect((await call('DELETE', endpoint)).statusCode).toBe(200)
    expect((await call('GET', endpoint + '/repositories')).json().code).toBe('GITHUB_DEVICE_FAILED')
    expect(githubCredentials(config.githubApp, root).current()?.projects[imported.json().id]).toBeUndefined()
    expect(readFileSync(join(root, 'data/.github-bindings.json'), 'utf8')).not.toContain('private-user-token')
  } finally {
    await server.close()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    rmSync(root, { recursive: true, force: true })
  }
}, 20000)

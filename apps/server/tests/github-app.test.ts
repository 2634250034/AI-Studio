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

it('authorizes with a GitHub device code and persists the project binding without tokens', async () => {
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
  git('-C', 'repo', 'remote', 'add', 'origin', 'https://github.com/fixture/test.git')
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
    if (url.endsWith('/access_tokens')) return Response.json({ token: 'private-installation-token' })
    return Response.json({ full_name: 'fixture/test', default_branch: 'main', permissions: { push } })
  })
  try {
    const call = (method: 'GET' | 'POST' | 'PUT', path: string, payload?: object) => server.inject({ method, url: path, payload })
    const { id } = (await call('POST', '/api/projects', { name: 'Test', path: join(root, 'repo') })).json()
    expect((await call('PUT', endpoint + '/' + id)).statusCode).not.toBe(200)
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
    expect((await call('PUT', endpoint + '/' + id)).json().code).toBe('GITHUB_APP_ACCESS_DENIED')
    push = true
    expect((await call('PUT', endpoint + '/' + id)).json()).toMatchObject({ repository: 'fixture/test', baseBranch: 'main' })
    expect(githubCredentials(config.githubApp, root).current()?.projects[id].repository).toBe('fixture/test')
    expect(readFileSync(join(root, 'data/.github-bindings.json'), 'utf8')).not.toContain('private-')
    expect(authorized.body).not.toContain('private-user-token')
  } finally {
    await server.close()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    rmSync(root, { recursive: true, force: true })
  }
}, 20000)

import { generateKeyPairSync } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { parseConfig } from '@studio/config'
import { openDatabase } from '@studio/database'
import { createServer } from '../src/index'
import { applyEdit } from '../src/workspace/edits'
import { createTerminals, supported as sandboxSupported } from '../src/workspace/terminal'

it('accepts extended agent limits up to 200 steps and 30 minutes', () => {
  const ok = parseConfig({
    protocol: 'openai', API_KEY: 'mock', API_URL: 'https://mock.invalid', models: { main: 'test' },
    agent: { maxSteps: 200, timeoutMs: 1800000 }
  })
  expect(ok.agent).toEqual({ maxSteps: 200, timeoutMs: 1800000 })
  expect(() => parseConfig({
    protocol: 'openai', API_KEY: 'mock', API_URL: 'https://mock.invalid', models: { main: 'test' },
    agent: { maxSteps: 201, timeoutMs: 1800000 }
  })).toThrow()
  expect(() => parseConfig({
    protocol: 'openai', API_KEY: 'mock', API_URL: 'https://mock.invalid', models: { main: 'test' },
    agent: { maxSteps: 200, timeoutMs: 1800001 }
  })).toThrow()
})

it('create_file automatically creates nested parent directories inside project root', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'studio-mkdir-')))
  const store = openDatabase(':memory:', { details: true, sanitize: v => v })
  try {
    const project = store.addProject('Mkdir', root, {
      executionMode: 'auto', defaultBotId: null, initializeGit: false, protectLargeFiles: true, trusted: false, baselineBranch: null
    })
    const conversationId = store.createConversation('frontend', { mode: 'project', projectId: project.id })
    const ws = { root, store, projectId: project.id, conversationId, sanitize: <T,>(v: T) => v, verify() {} }
    const userSeq = store.append(conversationId, { id: crypto.randomUUID(), role: 'user', text: 'mk' })
    const trace = await store.tracer.startTrace({ conversationId, userSeq })
    const spanData = { callId: crypto.randomUUID(), name: 'create_file', arguments: {}, rawResult: null, isError: false }
    const span = await store.tracer.startSpan(trace, 'ToolCall', 1, spanData)
    const change = applyEdit(
      ws,
      { path: 'src/features/demo/hello.ts', text: 'export const ok = true\n' },
      { traceId: trace.traceId, spanId: span.spanId },
      AbortSignal.timeout(5000)
    )
    await span.finish({ status: 'succeeded' }, spanData)
    await trace.finish({ status: 'succeeded' }, { conversationId, userSeq })
    expect(change.kind).toBe('create')
    expect(readFileSync(join(root, 'src/features/demo/hello.ts'), 'utf8')).toBe('export const ok = true\n')
  } finally {
    store.close()
    rmSync(root, { recursive: true, force: true })
  }
})

it.skipIf(!sandboxSupported)('sandbox allows project-local sqlite and .env.local while denying host secrets and .env', async () => {
  const host = realpathSync(mkdtempSync(join(tmpdir(), 'studio-host-')))
  const projectRoot = realpathSync(mkdtempSync(join(tmpdir(), 'studio-proj-')))
  const store = openDatabase(':memory:', { details: true, sanitize: v => v })
  mkdirSync(join(host, 'data'), { recursive: true })
  writeFileSync(join(host, 'config.json'), '{"secret":"HOST_CONFIG_SECRET"}')
  writeFileSync(join(host, 'data/studio.sqlite'), 'HOST_DB_SECRET')
  writeFileSync(join(host, 'data/.github-bindings.json'), 'HOST_BINDINGS_SECRET')
  writeFileSync(join(projectRoot, '.env'), 'ROOT_ENV_SECRET=1')
  writeFileSync(join(projectRoot, 'config.json'), '{"secret":"ROOT_CONFIG_SECRET"}')

  const terminals = createTerminals(
    {
      enabled: true, backend: 'auto', dockerImage: 'node:22-bookworm', dockerNetwork: 'bridge',
      allowedRegistries: ['registry.npmjs.org'],
      timeoutMs: 10000, backgroundMs: 10000, maxOutputChars: 8000, maxProcesses: 2
    },
    join(host, 'data/studio.sqlite')
  )
  try {
    const project = store.addProject('Sandbox', projectRoot, {
      executionMode: 'auto', defaultBotId: null, initializeGit: false, protectLargeFiles: true, trusted: false, baselineBranch: null
    })
    const conversationId = store.createConversation('backend', { mode: 'project', projectId: project.id })
    const ws = { root: projectRoot, store, projectId: project.id, conversationId, sanitize: <T,>(v: T) => v, verify() {} }

    const allowed = await terminals.run(ws, {
      background: false,
      command: 'echo "DB_URL=file:./dev.sqlite" > .env.local && cat .env.local && printf "ok" > dev.sqlite && cat dev.sqlite && mkdir -p prisma && printf "db" > prisma/local.db && cat prisma/local.db && printf "A=B" > .env.example && cat .env.example'
    }, crypto.randomUUID(), AbortSignal.timeout(8000))
    expect(allowed.passed, JSON.stringify(allowed)).toBe(true)
    expect(allowed.stdout).toContain('DB_URL=file:./dev.sqlite')
    expect(allowed.stdout).toContain('ok')
    expect(allowed.stdout).toContain('db')
    expect(allowed.stdout).toContain('A=B')

    for (const deniedPath of [
      join(host, 'config.json'),
      join(host, 'data/studio.sqlite'),
      join(host, 'data/.github-bindings.json'),
      join(projectRoot, '.env'),
      join(projectRoot, 'config.json')
    ]) {
      const denied = await terminals.run(ws, {
        background: false,
        command: `cat "${deniedPath}"`
      }, crypto.randomUUID(), AbortSignal.timeout(8000))
      expect(denied.passed, `expected denied access for ${deniedPath}`).toBe(false)
      expect(denied.stdout).not.toContain('SECRET')
    }
  } finally {
    terminals.close()
    store.close()
    rmSync(host, { recursive: true, force: true })
    rmSync(projectRoot, { recursive: true, force: true })
  }
})

it('creates pure local blank projects without .git and supports linking or creating GitHub repositories', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'studio-blank-')))
  const key = join(root, 'app.pem')
  writeFileSync(key, generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 })
  const config = parseConfig({
    protocol: 'openai', API_KEY: 'mock', API_URL: 'https://mock.invalid', models: { main: 'test' },
    githubApp: { appId: '10', installationId: '20', clientId: 'client123', privateKeyPath: key, projects: {} }
  })
  const server = createServer({ config, configRoot: root, fixture: true, database: ':memory:' })
  const now = Date.now()
  vi.spyOn(Date, 'now').mockReturnValue(now)
  let createStatus = 201
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.endsWith('/device/code')) return Response.json({ device_code: 'dc', user_code: 'AAAA-BBBB', interval: 5, expires_in: 900 })
    if (url.endsWith('/access_token')) return Response.json({ access_token: 'ut' })
    if (url.endsWith('/user')) return Response.json({ login: 'fixture' })
    if (url.includes('/user/installations?')) return Response.json({ installations: [{ id: 21, app_id: 10, account: { login: 'fixture' } }] })
    if (url.endsWith('/user/repos') && init?.method === 'POST') {
      if (createStatus !== 201) return Response.json({ message: 'Forbidden' }, { status: createStatus })
      const body = JSON.parse(String(init.body))
      return Response.json({ full_name: 'fixture/' + body.name, private: body.private, default_branch: 'main', permissions: { push: true } }, { status: 201 })
    }
    return Response.json({ full_name: 'fixture/empty-existing', private: true, default_branch: 'main', permissions: { push: true } })
  })
  try {
    const call = (method: 'GET' | 'POST', url: string, payload?: object) => server.inject({ method, url, payload })
    // 1. Pure local blank project -> NO .git directory
    const pure = await call('POST', '/api/projects/blank', { name: 'Pure Local', executionMode: 'auto' })
    expect(pure.statusCode).toBe(201)
    const reposDir = join(root, 'data/repositories')
    // Fixture mode uses tmpdir repos dir; verify via API that commits reports repository=false
    const commits = await call('GET', `/api/projects/${pure.json().id}/commits`)
    expect(commits.statusCode).toBe(200)
    expect(commits.json().repository).toBe(false)
    expect(existsSync(join(reposDir, pure.json().id, '.git'))).toBe(false)

    // Authorize GitHub device once
    expect((await call('POST', '/api/projects/credentials/github/device', {})).statusCode).toBe(200)
    vi.spyOn(Date, 'now').mockReturnValue(now + 6000)
    expect((await call('POST', '/api/projects/credentials/github/device/poll', {})).json()).toEqual({ status: 'ready', login: 'fixture' })

    // 2. Blank project + create GitHub repo denied (403 -> GITHUB_REPO_CREATE_DENIED)
    createStatus = 403
    const denied = await call('POST', '/api/projects/blank', {
      name: 'Denied App', executionMode: 'auto', github: { mode: 'create', repoName: 'denied-app', private: true }
    })
    expect(denied.statusCode).toBe(403)
    expect(denied.json().code).toBe('GITHUB_REPO_CREATE_DENIED')

    // 3. Blank project + create GitHub repo succeeds and binds origin + .github-bindings.json
    createStatus = 201
    const created = await call('POST', '/api/projects/blank', {
      name: 'New App', executionMode: 'auto', github: { mode: 'create', repoName: 'new-app', private: true }
    })
    expect(created.statusCode).toBe(201)
    const bindings = JSON.parse(readFileSync(join(root, 'data/.github-bindings.json'), 'utf8'))
    expect(bindings.projects[created.json().id]).toMatchObject({ repository: 'fixture/new-app', baseBranch: 'main', installationId: '21' })

    // 4. Blank project + link existing GitHub repo succeeds
    const linked = await call('POST', '/api/projects/blank', {
      name: 'Linked App', executionMode: 'auto',
      github: { mode: 'existing', repository: 'fixture/empty-existing', installationId: '21' }
    })
    expect(linked.statusCode).toBe(201)
    const updatedBindings = JSON.parse(readFileSync(join(root, 'data/.github-bindings.json'), 'utf8'))
    expect(updatedBindings.projects[linked.json().id]).toMatchObject({ repository: 'fixture/empty-existing', baseBranch: 'main', installationId: '21' })
  } finally {
    await server.close()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    rmSync(root, { recursive: true, force: true })
  }
}, 20000)

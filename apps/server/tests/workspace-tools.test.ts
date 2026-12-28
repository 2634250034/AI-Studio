import { linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { createRedactor, createRuntime } from '@studio/ai-core'
import { parseConfig } from '@studio/config'
import { openDatabase } from '@studio/database'
import type { AgentEvent, Provider, ReviewMode, Store, ToolCall } from '@studio/shared'
import { createTerminals, supported } from '../src/workspace/terminal'
import { createWorkspaceTools } from '../src/workspace'
import { digest } from '../src/workspace/edits'
import { createServer } from '../src'

const config = parseConfig({
  protocol: 'openai', API_KEY: 'fixture-credential', API_URL: 'https://mock.invalid', models: { main: 'test' },
  trace: { enabled: true, logLevel: 'silent' }
})
const { sanitize } = createRedactor(config)
const options = { details: false, sanitize }
let folder: string
let root: string
let store: Store
let projectId: string
let conversationId: string
const path = 'src/example.ts'
const initial = '// local work\nconst n = 1\n'
const version = digest(initial)
const edit = { path, oldText: 'n = 1', newText: 'n = 2', version }

beforeEach(() => {
  folder = realpathSync(mkdtempSync(join(tmpdir(), 'studio-edit-test-')))
  root = join(folder, 'project')
  mkdirSync(join(root, 'src'), { recursive: true })
  writeFileSync(join(root, path), initial)
  store = openDatabase(join(folder, 'test.sqlite'), options)
  projectId = store.addProject('demo', root).id
  conversationId = store.createConversation('frontend', { mode: 'project', projectId })
})
afterEach(() => {
  store.close()
  rmSync(folder, { recursive: true, force: true })
})

function model(calls: ToolCall[], inspect?: (input: Parameters<Provider>[0]) => void): Provider {
  let first = true
  return async input => {
    inspect?.(input)
    await input.onRequest('{}')
    const next = first ? calls : []
    first = false
    if (!next.length) input.onDelta('done')
    return { text: next.length ? '' : 'done', calls: next, generation: {
      ttftMs: 10, reasoningSummary: null, rawOutput: 'test',
      usage: { inputTokens: 10, outputTokens: 5, cachedInputTokens: null, cacheHit: null, estimatedCostUsd: null }
    } }
  }
}

async function run(calls: [string, ToolCall['arguments']][], review?: ReviewMode, decide = () => true) {
  const events: AgentEvent[] = []
  const provider = model(calls.map(([name, args], i) => ({ name, arguments: args, callId: String(i) })))
  const runtime = createRuntime({ store, config, provider, projectTools: (projectId, conversationId) =>
    createWorkspaceTools({ store, projectId, conversationId, sanitize, terminals: createTerminals(config.terminal, ':memory:'), checks: [
      { projectId, name: 'check', command: process.execPath, args: ['--version'], timeoutMs: 5000 }
    ] }) })
  await runtime.run({
    conversationId, review, text: 'edit', signal: AbortSignal.timeout(10000),
    emit(event) {
      events.push(event)
      if (event.type === 'review.requested') runtime.review(event.traceId, event.requestId, decide())
    }
  })
  const traceId = events[0].traceId
  const outputs = store.history(conversationId).flatMap(row => row.message.role === 'tool' ? [row.message] : [])
  return { events, traceId, outputs: outputs.slice(-calls.length) }
}

it('approves only writes, persists versioned per-operation snapshots and isolates pre-existing edits', async () => {
  const { events, traceId, outputs } = await run([
    ['list_files', {}], ['search_code', { query: 'const n' }], ['read_file', { path }],
    ['apply_patch', edit], ['get_diff', {}], ['create_file', { path: 'notes.txt', text: 'new\n' }],
    ['delete_file', { path: 'notes.txt', version: digest('new\n') }]
  ])
  expect(outputs.map(m => m.isError)).toEqual(Array(7).fill(false))
  expect(outputs[0].result).toMatchObject({ entries: [{ name: 'src', kind: 'directory' }] })
  expect(outputs[1].result).toMatchObject({ matches: [{ path, line: 2 }] })
  expect(outputs[2].result).toMatchObject({ version, text: initial })
  expect(outputs[4].result).toMatchObject({ diff: expect.stringContaining('-const n = 1\n+const n = 2') })
  expect(events.filter(e => e.type === 'review.requested')).toHaveLength(3)
  expect(events.filter(e => e.type === 'file.changed')).toHaveLength(3)
  const after = readFileSync(join(root, path), 'utf8')
  expect(after).toBe(initial.replace('1', '2'))
  store.close()
  store = openDatabase(join(folder, 'test.sqlite'), options)
  const changes = store.fileChanges.list(traceId)
  expect(changes.map(c => c.kind)).toEqual(['modify', 'create', 'delete'])
  expect(changes[0]).toMatchObject({ added: 1, removed: 1, beforeVersion: version, afterVersion: digest(after) })
  expect(store.fileChanges.snapshot(traceId, changes[0].id)).toMatchObject({ before: initial, after, projectId, conversationId })
  expect(store.listTraces(conversationId)[0].changes).toEqual(changes)
  expect(JSON.stringify(changes)).not.toContain('local work')
  expect(() => store.fileChanges.list(crypto.randomUUID())).toThrow()
})

it('checks versions after approval, rejects duplicates and never records declined changes', async () => {
  const refused = await run([['apply_patch', edit]], 'manual', () => false)
  expect(refused.outputs[0].result).toMatchObject({ code: 'TOOL_REJECTED' })
  const conflict = await run([['apply_patch', edit]], 'manual', () => {
    writeFileSync(join(root, path), 'external edit')
    return true
  })
  expect(conflict.outputs[0].result).toMatchObject({ code: 'VERSION_CONFLICT' })
  expect(readFileSync(join(root, path), 'utf8')).toBe('external edit')
  const unchanged = await run([
    ['apply_patch', { ...edit, oldText: 'e', version: digest('external edit') }],
    ['create_file', { path, text: 'overwrite' }], ['delete_file', { path, version }]
  ], 'auto')
  expect(unchanged.outputs.every(m => m.isError)).toBe(true)
  for (const { traceId } of [refused, conflict, unchanged]) expect(store.fileChanges.list(traceId)).toEqual([])
})

it('refuses paths outside the project, links, binaries, credentials and sensitive writes', async () => {
  const outside = join(folder, 'outside')
  writeFileSync(outside, 'private')
  symlinkSync(folder, join(root, 'redirect'))
  linkSync(outside, join(root, 'hard'))
  writeFileSync(join(root, 'config.json'), 'private')
  writeFileSync(join(root, 'sensitive.ts'), config.API_KEY)
  writeFileSync(join(root, 'binary'), Buffer.from([0, 4]))
  const forbidden = ['redirect/outside', 'hard', '../outside', outside, '.env', 'config.json', 'sensitive.ts', 'binary']
  const { outputs, traceId } = await run([
    ...forbidden.map(file => ['read_file', { path: file }] as [string, { path: string }]),
    ['create_file', { path: 'redirect/escape', text: 'bad' }],
    ['create_file', { path: 'public.ts', text: config.API_KEY }],
    ['apply_patch', { ...edit, path: 'hard', version: digest('private'), oldText: 'private' }],
    ['delete_file', { path: 'redirect/outside', version: digest('private') }]
  ], 'auto')
  expect(outputs).toHaveLength(forbidden.length + 4)
  expect(outputs.every(m => m.isError)).toBe(true)
  expect(store.fileChanges.list(traceId)).toEqual([])
  expect(readFileSync(outside, 'utf8')).toBe('private')
  expect(JSON.stringify(outputs)).not.toContain(folder)
})

it('enforces read-only on fabricated calls and runs only explicitly configured checks', async () => {
  const denied = await run([['apply_patch', edit], ['run_check', { name: 'check' }], ['read_file', { path }]], 'readonly')
  expect(denied.outputs.map(m => m.isError)).toEqual([true, true, false])
  const allowed = await run([['run_check', { name: 'other' }], ['run_check', { name: 'check', args: ['extra'] }],
    ['run_check', { name: 'check' }]], 'auto')
  expect(allowed.outputs.map(m => m.isError)).toEqual([true, true, false])
  expect(allowed.events.filter(e => e.type === 'tool.start')).toMatchObject([{ command: 'node --version' }])
  expect(allowed.events.filter(e => e.type === 'tool.end').at(-1)).toMatchObject({ command: 'node --version', passed: true })
  expect(allowed.outputs[2].result).toEqual({ passed: true, exitCode: 0 })
})

it('returns only applied file summaries in SSE and history from an authorized project chat', async () => {
  const names: string[][] = []
  const provider = model([{ name: 'apply_patch', arguments: edit, callId: '1' }], input =>
    names.push(input.layers[1].tools.map(t => t.name)))
  const app = createServer({ config, database: ':memory:', fixture: true, provider })
  try {
    const post = (url: string, payload: object) => app.inject({ method: 'POST', url, payload })
    const project = (await post('/api/projects', { path: root, name: 'test' })).json()
    const created = (await post('/api/conversations', { mode: 'project', role: 'ui', projectId: project.id })).json()
    const result = await post('/api/chat', { conversationId: created.conversationId, text: 'edit', review: 'auto' })
    expect(result.body).toContain('file.changed')
    expect(result.body).not.toContain(root)
    const history = (await app.inject('/api/conversations/' + created.conversationId)).json()
    const trace = history.traces[0]
    const changes = (await app.inject('/api/traces/' + trace.traceId + '/files')).json()
    expect(changes).toEqual(trace.changes)
    expect(changes).toMatchObject([{ kind: 'modify', path, added: 1, removed: 1 }])
    expect(names[0]).toContain('apply_patch')
    expect(names[0]).not.toContain('run_check')
    const plain = (await post('/api/conversations', { mode: 'workflow', role: 'ui' })).json()
    await post('/api/chat', { conversationId: plain.conversationId, text: 'hello' })
    expect(names.at(-1)).toEqual([])
  } finally { await app.close() }
})

it('reads, finds, edits and journals code that uses a token without storing credentials', async () => {
  const file = 'src/request.ts'
  const source = [
    "const baseURL = 'http://example.invalid:8000/api'",
    'const token = useSession()',
    'const headers = { token: token }',
    "const accessToken = uni.getStorageSync('access_token')"
  ].join('\n')
  writeFileSync(join(root, file), source)
  const { traceId, outputs } = await run([
    ['search_code', { query: 'useSession' }],
    ['read_file', { path: file }],
    ['apply_patch', { path: file, version: digest(source), oldText: 'example.invalid', newText: '127.0.0.1' }],
    ['get_diff', {}]
  ])
  expect(outputs[0].result).toMatchObject({ matches: [{ path: file, line: 2 }] })
  expect(outputs[1].result).toMatchObject({ text: source, version: digest(source) })
  expect(outputs[2].isError).toBe(false)
  const after = source.replace('example.invalid', '127.0.0.1')
  expect(readFileSync(join(root, file), 'utf8')).toBe(after)
  const [change] = store.fileChanges.list(traceId)
  expect(store.fileChanges.snapshot(traceId, change.id)).toMatchObject({ before: source, after })
  expect(outputs[3].result).toMatchObject({ diff: expect.stringContaining('token: token') })
})

it('explains why files are blocked without disclosing values or misreporting a permission failure', async () => {
  const literal = 'hidden-test-value'
  writeFileSync(join(root, 'inline.ts'), 'const token = "' + literal + '"')
  writeFileSync(join(root, 'binary'), Buffer.from([0, 8]))
  writeFileSync(join(root, 'large'), Buffer.alloc(512 * 1024 + 1))
  const { outputs, events, traceId } = await run([
    ['read_file', { path: 'inline.ts' }],
    ['read_file', { path: 'missing.ts' }],
    ['read_file', { path: '.env' }],
    ['read_file', { path: 'large' }],
    ['read_file', { path: 'binary' }],
    ['apply_patch', { ...edit, newText: 'token = "private-example"' }],
    ['apply_patch', { ...edit, version: digest('outdated') }]
  ], 'auto')
  const codes = ['FILE_SENSITIVE', 'FILE_NOT_FOUND', 'FILE_FORBIDDEN', 'FILE_TOO_LARGE',
    'FILE_BINARY', 'FILE_SENSITIVE', 'VERSION_CONFLICT']
  expect(outputs.map(m => m.result)).toMatchObject(codes.map(code => ({ code, hint: expect.any(String) })))
  expect(events.flatMap(e => e.type === 'tool.end' ? [e.errorCode] : [])).toEqual(codes)
  expect(JSON.stringify(outputs)).not.toContain(literal)
  expect(JSON.stringify(events)).not.toContain(literal)
  expect(readFileSync(join(root, path), 'utf8')).toBe(initial)
  expect(store.fileChanges.list(traceId)).toEqual([])
})

it('reverts a completed turn only when all file versions still match', async () => {
  const { traceId } = await run([
    ['apply_patch', edit], ['create_file', { path: 'new.ts', text: 'export const x = 1\n' }]
  ], 'auto')
  const changes = store.fileChanges.list(traceId)
  expect(changes).toHaveLength(2)
  const { revertTurn } = await import('../src/workspace/inspector')
  const result = revertTurn(store, traceId, changes.map(c => c.id), sanitize)
  expect(result.files).toBe(2)
  expect(readFileSync(join(root, path), 'utf8')).toBe(initial)
  expect(() => readFileSync(join(root, 'new.ts'), 'utf8')).toThrow()
  expect(store.fileChanges.list(traceId).every(c => c.revertedAt === result.revertedAt)).toBe(true)
  expect(store.fileChanges.snapshot(traceId, changes[0].id).revertedAt).toBe(result.revertedAt)
  expect(() => revertTurn(store, traceId, changes.map(c => c.id), sanitize)).toThrow('VERSION_CONFLICT')
})

it('refuses undo after a later edit changed any affected file', async () => {
  const first = await run([['apply_patch', edit]], 'auto')
  writeFileSync(join(root, path), 'later user edit')
  const { revertTurn } = await import('../src/workspace/inspector')
  expect(() => revertTurn(store, first.traceId, store.fileChanges.list(first.traceId).map(c => c.id), sanitize))
    .toThrow('VERSION_CONFLICT')
  expect(readFileSync(join(root, path), 'utf8')).toBe('later user edit')
})

it('does not publish an undo when one of multiple files has changed later', async () => {
  const { traceId } = await run([
    ['apply_patch', edit], ['create_file', { path: 'second.ts', text: 'one\n' }]
  ], 'auto')
  writeFileSync(join(root, 'second.ts'), 'later\n')
  const changes = store.fileChanges.list(traceId)
  const { revertTurn } = await import('../src/workspace/inspector')
  expect(() => revertTurn(store, traceId, changes.map(c => c.id), sanitize)).toThrow('VERSION_CONFLICT')
  expect(readFileSync(join(root, path), 'utf8')).toBe(initial.replace('1', '2'))
  expect(readFileSync(join(root, 'second.ts'), 'utf8')).toBe('later\n')
  expect(store.fileChanges.list(traceId).every(c => c.revertedAt == null)).toBe(true)
})

it('allows protected project files only when the project was explicitly trusted', async () => {
  const trustedRoot = join(folder, 'trusted')
  mkdirSync(trustedRoot, { recursive: true })
  writeFileSync(join(trustedRoot, '.env'), 'SERVICE_TOKEN=local-secret\n')
  const trustedProject = store.addProject('trusted', trustedRoot, { trusted: true, defaultBotId: null, initializeGit: false, protectLargeFiles: true, baselineBranch: null })
  const trustedConversation = store.createConversation('frontend', { mode: 'project', projectId: trustedProject.id })
  const [read] = createWorkspaceTools({ store, projectId: trustedProject.id, conversationId: trustedConversation, sanitize,
    checks: [] }).filter(tool => tool.name === 'read_file')
  const result = await read.execute({ path: '.env', offset: 0 }, AbortSignal.timeout(1000), { traceId: crypto.randomUUID(), spanId: crypto.randomUUID() })
  expect(result).toMatchObject({ path: '.env', text: 'SERVICE_TOKEN=local-secret\n' })
})

it('enforces project permission ceilings even when the chat asks for auto', async () => {
  store.setExecutionMode(projectId, 'manual')
  expect(store.progress.overview()[0].executionMode).toBe('manual')
  const denied = await run([['apply_patch', edit]], 'auto', () => false)
  expect(denied.outputs[0].result).toMatchObject({ code: 'TOOL_REJECTED' })
  store.setExecutionMode(projectId, 'readonly')
  const result = await run([['apply_patch', edit], ['run_terminal', { command: 'true' }]], 'auto')
  expect(result.outputs.every(m => m.isError)).toBe(true)
  expect(readFileSync(join(root, path), 'utf8')).toBe(initial)
})

it.runIf(supported && process.env.STUDIO_TEST_SANDBOX)('executes real project tools and confines child processes', async () => {
  store.setExecutionMode(projectId, 'auto')
  writeFileSync(join(folder, 'outside'), 'private')
  writeFileSync(join(root, '.env'), 'private')
  symlinkSync(join(folder, 'outside'), join(root, 'escape'))
  const { events, outputs } = await run([
    ['run_terminal', { command: 'echo hello > test.txt && node -p "require(\'fs\').readFileSync(\'test.txt\',\'utf8\').trim()"' }],
    ['run_terminal', { command: 'cat .env; cat escape; echo changed > ../outside' }]
  ])
  expect(events.some(e => e.type === 'review.requested')).toBe(false)
  expect(outputs[0].result).toMatchObject({ stdout: 'hello\n', passed: true, exitCode: 0 })
  expect(outputs[1].result).toMatchObject({ stdout: '', passed: false })
  expect(readFileSync(join(folder, 'outside'), 'utf8')).toBe('private')
})

it.runIf(supported && process.env.STUDIO_TEST_SANDBOX)('lets an assigned worker use the project terminal and the lead accept the result', async () => {
  store.setExecutionMode(projectId, 'auto')
  const bot = store.bots.save({
    name: 'Dev', avatar: 'product', title: '开发', department: '技术', duties: '测试', style: '简洁',
    models: ['test', 'worker'], defaultModel: 'test', skills: [], tools: [], projects: [{ projectId, memory: '' }],
    enabled: true, collaboration: { criteria: '测试通过' }
  })
  const id = store.createConversation('frontend', { mode: 'project', projectId, botId: bot.id })
  const terminals = createTerminals(config.terminal, ':memory:')
  const requests: Parameters<Provider>[0][] = []
  const replies = ['{"tasks":["验证"]}', '', '已验证', '{"passed":true,"reason":"成功","answer":"已完成"}']
  const runtime = createRuntime({
    store, config: parseConfig({ ...config, modelOptions: [...config.modelOptions, { name: 'worker' }] }),
    projectTools: (projectId, conversationId) => createWorkspaceTools({ store, projectId, conversationId, sanitize, terminals, checks: [] }),
    provider: async request => {
      requests.push(request)
      const text = replies.shift()!
      const response = await model(text ? [] : [{ name: 'run_terminal', callId: 'dev', arguments: { command: 'echo verified > result.txt' } }])(request)
      return { ...response, text }
    }
  })
  const events: AgentEvent[] = []
  await runtime.run({ conversationId: id, signal: AbortSignal.timeout(9000), text: '验证', emit: e => events.push(e) })
  expect(events.at(-1)?.type).toBe('trace.end')
  expect(requests.map(r => r.model)).toEqual(['test', 'worker', 'worker', 'test'])
  expect(requests[1].layers[1].tools.some(t => t.name === 'run_terminal')).toBe(true)
  expect(requests.at(-1)?.layers[1].tools).toEqual([])
  expect(readFileSync(join(root, 'result.txt'), 'utf8')).toBe('verified\n')
  terminals.close()
})

it.runIf(supported && process.env.STUDIO_TEST_SANDBOX)('stops background process groups and captures output', async () => {
  const terminals = createTerminals(config.terminal, ':memory:')
  const id = crypto.randomUUID()
  try {
    const first = await terminals.run({ root, projectId, conversationId, store, sanitize, verify() {} },
      { command: 'echo ready; sleep 20', background: true }, id, AbortSignal.timeout(4000))
    expect(first).toMatchObject({ running: true, stdout: 'ready\n' })
    terminals.stopProject(projectId)
    await expect.poll(() => terminals.lookup(id).read().running).toBe(false)
    expect(terminals.lookup(id).read().passed).toBe(false)
  } finally { terminals.close() }
})

it('blocks local web targets and keeps downloads out of read-only projects', async () => {
  const { outputs } = await run([
    ['read_web_page', { url: 'https://127.0.0.1:8787/login' }],
    ['read_web_page', { url: 'https://[::1]/' }],
    ['download_asset', { url: 'https://example.invalid/image.png', path: '../escape.png' }]
  ], 'auto')
  expect(outputs.map(m => m.result)).toMatchObject([
    { code: 'WEB_ADDRESS_BLOCKED' }, { code: 'WEB_ADDRESS_BLOCKED' }, { code: 'FILE_FORBIDDEN' }
  ])
  store.setExecutionMode(projectId, 'readonly')
  const blocked = await run([['download_asset', { url: 'https://example.invalid/image.png', path: 'image.png' }]], 'auto')
  expect(blocked.outputs[0].result).toMatchObject({ code: 'TOOL_FORBIDDEN' })
})

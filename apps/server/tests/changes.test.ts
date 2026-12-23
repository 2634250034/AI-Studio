import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import Fastify from 'fastify'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { StudioError, type Store } from '@studio/shared'
import { registerChanges } from '../src/repositories/changes'
import * as git from '../src/repositories/git'

let app: ReturnType<typeof Fastify>
let root: string
let allowed: boolean
let writable: boolean
let protect: boolean
const id = randomUUID()
const base = '/api/projects/' + id + '/git/'

function run(...args: string[]) {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', ...args], {
    cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
  }).trim()
}
function save(name: string, text: string) {
  writeFileSync(join(root, name), text)
}
async function status() { return (await app.inject(base + 'status')).json() }
async function diff(file: string, side = 'worktree') {
  return (await app.inject({ url: base + 'diff', query: { side, file } })).json()
}
async function change(action: string, body: object) {
  const payload = { revision: (await status()).revision, ...body }
  return (await app.inject({ method: 'POST', url: base + action, payload })).json()
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'studio-change-')))
  run('init', '--template=', '-b', 'main')
  allowed = true
  writable = true
  protect = true
  const instance = Fastify()
  app = instance
  instance.addHook('onRequest', async req => {
    req.user = { id: 'tester', name: '测试成员', provider: 'wecom', admin: false }
  })
  instance.setErrorHandler((e, _, reply) => reply.code(400).send({ code: e instanceof StudioError ? e.code : 'INVALID' }))
  const scope = () => ({ listProjects: () => allowed ? [{ id, path: root, protectLargeFiles: protect }] : [] }) as Store
  registerChanges(app, { scope, canWrite: () => writable, sanitize: v => v })
})
afterEach(async () => {
  vi.restoreAllMocks()
  await app.close()
  rmSync(root, { recursive: true, force: true })
})

it('applies literal pathspecs, supports an unborn branch and commits only the confirmed index', async () => {
  const file = '新 页面[1].ts'
  save(file, 'initial\n')
  save('新 页面1.ts', 'unstaged\n')
  expect((await status()).branch).toBe('main')
  expect((await diff(file)).text).toContain('+initial')
  expect(await change('stage', { file })).toEqual({ ok: true })
  expect(run('diff', '--cached', '--name-only', '-z')).toEqual(file + '\0')
  expect(await change('unstage', { file })).toEqual({ ok: true })
  expect(run('ls-files')).toEqual('')
  await change('stage', { file })
  save(file, 'updated\n')
  expect((await diff(file, 'staged')).text).toContain('+initial')
  expect((await diff(file)).text).toContain('+updated')
  expect(await change('commit', { message: 'title' })).toEqual({ code: 'INVALID' })
  expect(await change('commit', { message: 'title', confirmed: true })).toEqual({ ok: true })
  expect(run('log', '-1', '--format=%an %s')).toBe('测试成员 title')
  expect(run('show', 'HEAD:' + file)).toBe('initial')
  expect(await change('stage', { file })).toEqual({ ok: true })
  expect(await change('unstage', { file })).toEqual({ ok: true })
  expect(run('diff', '--cached', '--name-only')).toBe('')
  expect(readFileSync(join(root, file), 'utf8')).toBe('updated\n')
})

it('rejects hidden files, links, nested metadata, credentials, and unconfirmed commits', async () => {
  save('config.json', 'private')
  save('safe.txt', 'test')
  save('key.txt', 'api_key = "synthetic-credential"')
  symlinkSync('safe.txt', join(root, 'link.txt'))
  const state = await status()
  expect(state.hidden).toBe(2)
  expect(JSON.stringify(state)).not.toContain('config.json')
  for (const file of ['link.txt', '../safe.txt', '.git/HEAD', 'config.json', 'key.txt']) {
    expect(await diff(file)).toEqual({ code: 'GIT_PROTECTED' })
    expect(await change('stage', { file })).toEqual({ code: 'GIT_PROTECTED' })
  }
  run('add', 'config.json')
  expect((await status()).blockedIndex).toBe(true)
  expect(await change('commit', { confirmed: true, message: 'test' })).toEqual({ code: 'GIT_PROTECTED' })
})

it('blocks writes to read-only repositories, stale state, executable filters and revoked membership', async () => {
  save('test', 'initial')
  const state = await status()
  writable = false
  expect(await change('stage', { file: 'test' })).toEqual({ code: 'GIT_READ_ONLY' })
  writable = true
  save('new', 'second')
  expect(await change('stage', { file: 'test', revision: state.revision })).toEqual({ code: 'GIT_STALE' })
  run('config', '--local', 'filter.test.clean', 'false')
  expect(await status()).toEqual({ code: 'GIT_UNSAFE_REPO' })
  allowed = false
  expect(await status()).toEqual({ code: 'NOT_FOUND' })
  expect(await diff('test')).toEqual({ code: 'NOT_FOUND' })
  expect(await change('commit', { confirmed: true, message: 'test' })).toEqual({ code: 'NOT_FOUND' })
})

it('permits a fast-forward only after a clean check, and refuses divergence', async () => {
  save('file.txt', 'before\n')
  run('add', 'file.txt')
  run('commit', '-qm', 'start')
  expect(await change('pull', { confirmed: true })).toEqual({ code: 'GIT_NO_UPSTREAM' })
  const initial = run('rev-parse', 'HEAD')
  run('remote', 'add', 'origin', 'https://github.com/example/fixture.git')
  run('update-ref', 'refs/remotes/origin/main', initial)
  run('branch', '--set-upstream-to=origin/main')
  run('checkout', '-qb', 'new-work')
  save('file.txt', 'next\n')
  run('commit', '-qam', 'next')
  const next = run('rev-parse', 'HEAD')
  run('checkout', '-q', 'main')
  const actual = git.git
  let fetched = next
  let calls = 0
  vi.spyOn(git, 'git').mockImplementation((cwd, args, signal) => {
    if (!args.includes('fetch')) return actual(cwd, args, signal)
    calls++
    expect(args.slice(-2)).toEqual(['https://github.com/example/fixture.git', 'refs/heads/main:refs/remotes/origin/main'])
    run('fetch', '--quiet', '.', fetched + ':refs/remotes/origin/main')
    return Promise.resolve('')
  })
  save('file.txt', 'dirty\n')
  expect(await change('pull', { confirmed: true })).toEqual({ code: 'GIT_DIRTY' })
  expect(calls).toBe(0)
  save('file.txt', 'before\n')
  expect(await change('pull', { confirmed: true })).toEqual({ ok: true })
  expect(run('rev-parse', 'HEAD')).toBe(next)
  expect((await status()).ahead).toBe(0)
  expect(readFileSync(join(root, 'file.txt'), 'utf8')).toBe('next\n')
  run('commit', '--allow-empty', '-qm', 'local change')
  const local = run('rev-parse', 'HEAD')
  run('checkout', '-qb', 'divergent', next)
  run('commit', '--allow-empty', '-qm', 'different')
  fetched = run('rev-parse', 'HEAD')
  run('checkout', '-q', 'main')
  expect(await change('pull', { confirmed: true })).toEqual({ code: 'GIT_DIVERGED' })
  expect(run('rev-parse', 'HEAD')).toBe(local)
}, 15000)

const limit = 10 * 1024 * 1024
it('filters staged blobs by exact size, escapes local excludes and preserves a different working copy', async () => {
  const file = '视频 [1].bin'
  writeFileSync(join(root, file), Buffer.alloc(limit + 1))
  writeFileSync(join(root, 'boundary.bin'), Buffer.alloc(limit))
  run('add', '--', file, 'boundary.bin')
  save(file, 'smaller version')
  expect((await status()).large).toEqual([file])
  expect(await change('commit', { confirmed: true, message: 'boundary' }))
    .toEqual({ ok: true, skipped: [file], committed: true })
  expect(run('ls-tree', '--name-only', 'HEAD')).toBe('boundary.bin')
  expect(run('-c', 'core.quotePath=false', 'check-ignore', '--', file)).toBe(file)
  expect(readFileSync(join(root, file), 'utf8')).toBe('smaller version')
  save('视频 1.bin', 'other')
  expect((await status()).entries.map((e: {file: string}) => e.file)).toContain('视频 1.bin')
})

it('does not create an empty commit or delete a tracked file when the only change is above 10 MiB', async () => {
  save('tracked.bin', 'original')
  run('add', '--', 'tracked.bin')
  run('commit', '-qm', 'base')
  const head = run('rev-parse', 'HEAD')
  writeFileSync(join(root, 'tracked.bin'), Buffer.alloc(limit + 1))
  run('add', '--', 'tracked.bin')
  expect(await change('commit', { confirmed: true, message: 'large' }))
    .toEqual({ ok: true, committed: false, skipped: ['tracked.bin'] })
  expect(run('rev-parse', 'HEAD')).toBe(head)
  expect(run('diff', '--cached', '--name-only')).toBe('')
  expect(run('show', ':tracked.bin')).toBe('original')
  expect(readFileSync(join(root, 'tracked.bin'))).toHaveLength(limit + 1)
  protect = false
  expect(await change('stage', { file: 'tracked.bin' })).toEqual({ ok: true })
  expect(await change('commit', { confirmed: true, message: 'allow' })).toEqual({ ok: true })
  expect(Number(run('cat-file', '-s', 'HEAD:tracked.bin'))).toBe(limit + 1)
})

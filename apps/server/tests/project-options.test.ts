import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { parseConfig } from '@studio/config'
import { type Bot, type Project, largeFileLimit } from '@studio/shared'
import { createServer } from '../src'

let root: string
let app: ReturnType<typeof createServer>
const headers = { host: '127.0.0.1:4173', origin: 'http://127.0.0.1:4173' }
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'studio-new-')))
  const config = parseConfig({
    protocol: 'openai', API_KEY: 'test-credential', API_URL: 'https://models.invalid', models: { main: 'test' },
    trace: { enabled: true, logLevel: 'silent' }
  })
  app = createServer({ config, database: ':memory:', preview: true })
})
afterEach(async () => {
  await app.close()
  await rm(root, { recursive: true, force: true })
})
async function session(as: 'admin' | 'member') {
  const login = await app.inject({ method: 'POST', url: '/api/auth/preview', headers, payload: { as } })
  const cookie = String(login.headers['set-cookie']).split(';')[0]
  return (url: string, payload?: object) => app.inject({
    method: payload ? 'POST' : 'GET', url: '/api/' + url, headers: { ...headers, cookie }, payload
  })
}
function git(...args: string[]) {
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd: root, encoding: 'utf8',
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } }).trim()
}

it('initializes only an opted-in new directory, excludes secrets, links and large files, and honors the baseline', async () => {
  const admin = await session('admin')
  await writeFile(join(root, 'app.ts'), 'const app = true')
  await writeFile(join(root, 'config.json'), 'private')
  await writeFile(join(root, 'password.txt'), 'api_key="testing-secret"')
  await writeFile(join(root, 'ignored.ts'), 'ignored')
  await writeFile(join(root, '.gitignore'), '/ignored.ts\n')
  await symlink('app.ts', join(root, 'link.ts'))
  await writeFile(join(root, 'huge.bin'), Buffer.alloc(largeFileLimit + 1))
  const body = { name: 'demo', path: root, initializeGit: true, protectLargeFiles: true, baselineBranch: 'release/v1' }
  const res = await admin('projects', body)
  expect(res.statusCode).toBe(201)
  const project = res.json<Project>()
  expect(project.baselineBranch).toBe(body.baselineBranch)
  expect(git('branch', '--show-current')).toBe(body.baselineBranch)
  expect(git('ls-tree', '--name-only', 'HEAD')).toBe('app.ts')
  expect(git('check-ignore', '--', 'huge.bin')).toBe('huge.bin')
  expect((await readFile(join(root, 'huge.bin'))).length).toBe(largeFileLimit + 1)
  expect((await admin('projects/' + project.id + '/git/status')).json()).toMatchObject({
    repository: true, baselineBranch: body.baselineBranch, protectLargeFiles: true
  })
  expect((await admin('projects', body)).statusCode).toBe(409)
})

it('keeps the current branch, index and history of an existing repository', async () => {
  const admin = await session('admin')
  git('init', '-q', '--template=', '-b', 'work')
  await writeFile(join(root, 'keep.txt'), 'initial')
  git('add', 'keep.txt')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base')
  const head = git('rev-parse', 'HEAD')
  await writeFile(join(root, 'keep.txt'), 'current')
  git('add', 'keep.txt')
  const res = await admin('projects', { name: 'existing', path: root, initializeGit: true, baselineBranch: 'main', protectLargeFiles: false })
  expect(res.statusCode).toBe(201)
  expect(git('rev-parse', 'HEAD')).toBe(head)
  expect(git('branch', '--show-current')).toBe('work')
  expect(git('diff', '--cached', '--name-only')).toBe('keep.txt')
  expect((await admin('projects')).json()[0]).toMatchObject({ baselineBranch: 'main', protectLargeFiles: false })
})

it('rejects invalid branch names before modifying the folder and defaults to no initialization', async () => {
  const admin = await session('admin')
  for (const baselineBranch of ['--unsafe', 'a..b', 'abc def', 'HEAD']) {
    const res = await admin('projects', { path: root, name: 'demo', initializeGit: true, baselineBranch })
    expect(res.json().code).toBe('INVALID_BRANCH')
  }
  expect((await admin('projects', { path: root, name: 'demo' })).statusCode).toBe(201)
  expect((await admin('projects/' + (await admin('projects')).json()[0].id + '/git/status')).json()).toEqual({ repository: false })
})

it('allows only approved Bots for member uploads, starts new project memory empty and respects explicit ordinary chats', async () => {
  const admin = await session('admin')
  const source = (await admin('projects', { name: 'source', path: root })).json<Project>()
  const body = { name: 'Fox', title: '产品', avatar: 'product', department: '', style: '', duties: '分析需求',
    models: ['test'], defaultModel: 'test', skills: [], tools: [], enabled: true,
    projects: [{ projectId: source.id, memory: 'do not copy' }] }
  const privateBot = (await admin('bots', body)).json<Bot>()
  const shared = (await admin('bots', { ...body, name: 'Panda', allowNewProjects: true })).json<Bot>()
  const member = await session('member')
  const choices = await member('bots/assignable')
  expect(choices.body).not.toContain('do not copy')
  expect(choices.json().map((b: Bot) => b.id)).toEqual([shared.id])
  const login = await app.inject({ method: 'POST', url: '/api/auth/preview', headers, payload: { as: 'member' } })
  const cookie = String(login.headers['set-cookie']).split(';')[0]
  const upload = (defaultBotId: string) => app.inject({
    method: 'POST', url: '/api/projects/upload',
    headers: { ...headers, cookie, 'content-type': 'multipart/form-data; boundary=test' },
    payload: Buffer.from('--test\r\nContent-Disposition: form-data; name="name"\r\n\r\nDemo\r\n' +
      '--test\r\nContent-Disposition: form-data; name="options"\r\n\r\n' +
      JSON.stringify({ defaultBotId, initializeGit: true, baselineBranch: 'develop' }) + '\r\n' +
      '--test\r\nContent-Disposition: form-data; name="files"; filename="demo.txt"\r\n\r\nOK\r\n--test--\r\n')
  })
  expect((await upload(privateBot.id)).statusCode).toBe(403)
  const created = await upload(shared.id)
  expect(created.statusCode).toBe(201)
  const project = created.json<Project>()
  expect(project).toMatchObject({ defaultBotId: shared.id, baselineBranch: 'develop' })
  expect((await member('bots')).json().bots[0].projects).toEqual([{ projectId: project.id, memory: '' }])
  expect((await member('projects/' + project.id + '/commits')).json().items).toHaveLength(1)
  const chat = { role: 'ui', mode: 'project', projectId: project.id }
  expect((await member('conversations', chat)).json().botId).toBe(shared.id)
  expect((await member('conversations', { ...chat, botId: null })).json().botId).toBeUndefined()
})

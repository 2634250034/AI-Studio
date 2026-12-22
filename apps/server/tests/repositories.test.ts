import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import Fastify from 'fastify'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { StudioError, type Project, type Store } from '@studio/shared'
import { registerRepositories } from '../src/repositories'
import { commitHistory, githubUrl } from '../src/repositories/git'
import * as git from '../src/repositories/git'

let app: ReturnType<typeof Fastify>
let root: string
let projects: Project[]
let permitted: boolean

function setup(preview = false) {
  const instance = Fastify()
  const store = {
    listProjects: () => permitted ? projects : [],
    addProject(name: string, path: string) {
      const project = { name, path, id: randomUUID(), conversationCount: 0, createdAt: Date.now() }
      projects.push(project)
      return project
    }
  } as Store
  registerRepositories(instance, {
    root, scope: () => store, preview,
    sanitize: <T>(input: T) => JSON.parse(JSON.stringify(input).replaceAll('test-secret', '***')) as T
  })
  instance.setErrorHandler((error, _, reply) => {
    const code = error instanceof StudioError ? error.code : 'UNKNOWN'
    return reply.code(400).send({ code })
  })
  return instance
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'studio-git-')))
  projects = []
  permitted = true
  app = setup()
})
afterEach(async () => {
  vi.restoreAllMocks()
  await app.close()
  rmSync(root, { recursive: true, force: true })
})

function upload(entries: string[], content = 'example') {
  const chunks = [
    '--boundary\r\nContent-Disposition: form-data; name="name"\r\n\r\n新建项目\r\n'
  ]
  for (const entry of entries) {
    chunks.push('--boundary\r\nContent-Disposition: form-data; name="files"; filename="' +
      encodeURIComponent(entry) + '"\r\nContent-Type: application/octet-stream\r\n\r\n' + content + '\r\n')
  }
  return app.inject({
    method: 'POST', url: '/api/projects/upload',
    headers: { 'content-type': 'multipart/form-data; boundary=boundary' },
    payload: Buffer.from(chunks.join('') + '--boundary--\r\n')
  })
}

it('stores browser uploads outside the static site, preserves paths and hides every server directory', async () => {
  const res = await upload(['文件夹/index.ts', 'web/index.ts'])
  expect(res.statusCode).toBe(201)
  expect(res.body).not.toContain(root)
  const { path, name, id } = projects[0]
  expect(name).toBe('新建项目')
  expect(readFileSync(join(path, '文件夹/index.ts'), 'utf8')).toBe('example')
  expect(readFileSync(join(path, 'web/index.ts'), 'utf8')).toBe('example')
  const page = await app.inject('/api/projects/' + id + '/commits')
  expect(page.json()).toEqual({ items: [], repository: false, nextOffset: null })
})

it.each([
  ['../escape'], ['src/../../escape'], ['/etc/file'], ['C:\\test'], ['.GiT/config'],
  ['config.json'], ['app/.env.production'], ['a/key.pem'], ['node_modules/abc'],
  ['src/a.ts', 'src/a.ts'], ['src/a.ts', 'src/a.ts/other.ts']
])('rejects unsafe and ambiguous uploads and removes any partial copies: %s', async (...entries) => {
  expect((await upload(entries)).json()).toEqual({ code: 'INVALID_UPLOAD' })
  expect(projects).toHaveLength(0)
  expect(readdirSync(root)).toEqual([])
})

it('rejects embedded credentials and oversized input', async () => {
  expect((await upload(['file.md'], '-----BEGIN PRIVATE KEY-----')).json()).toEqual({ code: 'INVALID_UPLOAD' })
  expect((await upload(['file.txt'], 'a'.repeat(10 * 1024 * 1024 + 1))).json()).toEqual({ code: 'UPLOAD_LIMIT' })
  expect(readdirSync(root)).toEqual([])
})

it('refuses a project path replaced with a symlink and ignores linked Git marker directories', async () => {
  const real = join(root, 'real')
  const link = join(root, 'link')
  mkdirSync(real)
  symlinkSync(real, link, 'dir')
  await expect(commitHistory(link, 0, 5)).rejects.toThrow('GIT_HISTORY_FAILED')
  symlinkSync(join(process.cwd(), '.git'), join(real, '.git'), 'dir')
  expect(await commitHistory(real, 0, 5)).toEqual({ items: [], repository: false, nextOffset: null })
})

it('canonicalizes public clone URLs and rejects private credentials, options, alternate hosts and redirects', () => {
  for (const url of ['org/repo', 'https://github.com/org/repo.git', 'git@github.com:org/repo.git']) {
    expect(githubUrl(url)).toBe('https://github.com/org/repo.git')
  }
  for (const url of ['https://user:token@github.com/org/repo', 'https://github.com.example.org/org/repo',
    'org/..', 'org/.git', 'file:///private', 'http://github.com/org/repo', '--exec/a', 'org/name.git?x', 'org/%2F']) {
    expect(() => githubUrl(url)).toThrow('INVALID_GITHUB_URL')
  }
})

it('registers a project only after a clone succeeds, and isolates unsuccessful operations', async () => {
  const clone = vi.spyOn(git, 'cloneGithub').mockRejectedValueOnce(new Error('private information')).mockResolvedValue(undefined)
  const run = () => app.inject({ method: 'POST', url: '/api/projects/clone', payload: { name: 'hello', url: 'org/repo' } })
  expect((await run()).json()).toEqual({ code: 'IMPORT_FAILED' })
  expect(readdirSync(root)).toHaveLength(0)
  expect(projects).toHaveLength(0)
  const response = await run()
  expect(response.statusCode).toBe(201)
  expect(response.json()).toMatchObject({ name: 'hello', path: 'org/repo' })
  expect(clone.mock.calls[1][1]).toBe(projects[0].path)
  expect(response.body).not.toContain(root)
})

it('does not access Github in preview mode', async () => {
  const clone = vi.spyOn(git, 'cloneGithub')
  await app.close()
  app = setup(true)
  const res = await app.inject({ method: 'POST', url: '/api/projects/clone', payload: { name: 'test', url: 'org/repo' } })
  expect(res.json().code).toBe('PREVIEW_CLONE_DISABLED')
  expect(clone).not.toHaveBeenCalled()
})

it('paginates a real Git repository, scopes access and never follows parent repository discovery', async () => {
  function command(...args: string[]) {
    return execFileSync('git', ['-c', 'user.name=本地测试', '-c', 'user.email=test@example.invalid',
      '-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=/dev/null', ...args], {
      cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
    })
  }
  command('init', '-q', '--template=')
  expect(await commitHistory(root, 0, 5)).toEqual({ items: [], repository: true, nextOffset: null })
  mkdirSync(join(root, 'subdir'))
  writeFileSync(join(root, 'file.txt'), 'a')
  command('add', 'file.txt')
  command('commit', '-qm', '初始版本')
  command('commit', '--allow-empty', '-qm', '标题 test-secret')
  expect(await commitHistory(join(root, 'subdir'), 0, 2)).toEqual({ items: [], repository: false, nextOffset: null })
  const id = randomUUID()
  projects.push({ id, name: 'local', path: root, createdAt: Date.now(), conversationCount: 0 })
  const route = '/api/projects/' + id + '/commits?limit=1'
  const first = await app.inject(route)
  expect(first.statusCode).toBe(200)
  expect(first.json()).toMatchObject({
    items: [{ hash: command('rev-parse', 'HEAD').trim(), author: '本地测试', subject: '标题 ***' }], nextOffset: 1
  })
  expect(first.body).not.toContain('test@example.invalid')
  expect((await app.inject(route + '&offset=1')).json()).toMatchObject({ items: [{ subject: '初始版本' }], nextOffset: null })
  permitted = false
  expect((await app.inject(route)).json()).toEqual({ code: 'NOT_FOUND' })
})

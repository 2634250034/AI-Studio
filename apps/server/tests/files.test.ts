import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { StudioError, type Store } from '@studio/shared'
import { containsCredential, isAllowedPath, readablePath, registerFiles } from '../src/repositories/files'

const id = randomUUID()
const endpoint = '/api/projects/' + id + '/files'
let root: string
let folder: string
let app: FastifyInstance
let permitted: boolean
let reads: number
let revokeAfterCheck: boolean

beforeEach(() => {
  folder = realpathSync(mkdtempSync(join(tmpdir(), 'studio-tree-')))
  root = join(folder, 'project')
  mkdirSync(join(root, 'source'), { recursive: true })
  writeFileSync(join(root, 'source', '例子 #&?.tsx'), 'const html = "<p>你好</p>"')
  writeFileSync(join(root, 'README.md'), 'example')
  app = Fastify()
  reads = 0
  permitted = true
  revokeAfterCheck = false
  registerFiles(app, {
    scope: () => ({
      listProjects() {
        reads++
        if (!permitted || (revokeAfterCheck && reads > 1)) return []
        return [{ id, path: root, name: 'test' }]
      }
    } as unknown as Store),
    sanitize: <T>(value: T): T => typeof value === 'string'
      ? value.replaceAll('synthetic-private-value', '[hidden]') as T : value
  })
  app.setErrorHandler((error, _req, reply) => {
    reply.code(error instanceof StudioError ? 404 : 400).send({ code: 'unavailable' })
  })
})

afterEach(async () => {
  await app.close()
  rmSync(folder, { recursive: true, force: true })
})

const read = (path: string) => app.inject(endpoint + '/content?' + new URLSearchParams({ path }))

it('returns only the requested directory and reads UTF-8 text including escaped names', async () => {
  const first = await app.inject(endpoint)
  expect(first.json()).toEqual({
    entries: [{ kind: 'directory', name: 'source' }, { name: 'README.md', kind: 'file' }], nextOffset: null
  })
  expect(first.body).not.toContain(folder)
  const next = await app.inject(endpoint + '?path=source')
  expect(next.json().entries).toEqual([{ name: '例子 #&?.tsx', kind: 'file' }])
  const text = (await read('source/例子 #&?.tsx')).json()
  expect(text).toMatchObject({ kind: 'text', text: 'const html = "<p>你好</p>"' })
  expect(await readablePath(root, 'README.md')).toBe(true)
  expect(await readablePath(root, 'source')).toBe(false)
  expect((await read('source')).statusCode).toBe(404)
  expect((await read('')).statusCode).toBe(400)
  expect((await app.inject(endpoint + '?path=README.md')).statusCode).toBe(404)
})

it('does not expose protected files, private names or linked content', async () => {
  for (const path of ['.git', 'data', 'config.json', 'CONFIG.JSON.bak', 'node_modules', 'credentials.json',
    '.env.local', 'private.pem', 'database.sqlite-wal', 'synthetic-private-value', 'id_ed25519']) {
    writeFileSync(join(root, path), 'blocked')
    expect((await read(path)).statusCode).toBe(404)
  }
  writeFileSync(join(folder, 'private'), 'blocked')
  symlinkSync(join(folder, 'private'), join(root, 'linked'))
  symlinkSync(join(root, 'source'), join(root, 'nested'))
  linkSync(join(folder, 'private'), join(root, 'hardlink'))
  for (const path of ['linked', 'hardlink', 'nested/例子 #&?.tsx', '../private', '/tmp/path', 'source/../README.md']) {
    expect((await read(path)).statusCode).toBe(404)
    expect(await readablePath(root, path)).toBe(false)
  }
  expect((await app.inject(endpoint + '?path=nested')).statusCode).toBe(404)
  expect((await app.inject(endpoint)).json().entries.map((e: { name: string }) => e.name)).toEqual(['source','README.md'])
})

it('does not disclose secret, binary, invalid UTF-8 or oversized contents', async () => {
  const examples = [
    ['token.txt', 'prefix synthetic-private-value suffix', 'protected'],
    ['inline.txt', 'client_secret="not-a-real-secret"', 'protected'],
    ['image.png', Buffer.from([0, 1, 2]), 'binary'],
    ['legacy.txt', Buffer.from([0xc3, 0x28]), 'binary'],
    ['large.txt', 'a'.repeat(512 * 1024 + 1), 'large']
  ] as const
  for (const [name, contents, kind] of examples) {
    writeFileSync(join(root, name), contents)
    const response = (await read(name)).json()
    expect(response.kind).toBe(kind)
    expect(response).not.toHaveProperty('text')
  }
  expect(containsCredential('API_KEY = "sample-value"')).toBe(true)
})

it('rechecks permissions after reading and rejects a replaced project root', async () => {
  permitted = false
  expect((await app.inject(endpoint)).statusCode).toBe(404)
  expect((await read('README.md')).statusCode).toBe(404)
  permitted = true
  reads = 0
  revokeAfterCheck = true
  expect((await read('README.md')).statusCode).toBe(404)
  revokeAfterCheck = false
  const alias = join(folder, 'alias')
  symlinkSync(root, alias)
  root = alias
  expect((await read('README.md')).statusCode).toBe(404)
})

it('filters before pagination without cutting off large directories', async () => {
  for (let i = 0; i < 160; i++) writeFileSync(join(root, 'file' + i), '')
  const first = (await app.inject(endpoint)).json()
  expect(first.entries.length).toBe(150)
  const rest = (await app.inject(endpoint + '?offset=' + first.nextOffset)).json()
  expect(rest.entries.length).toBe(12)
  expect(rest.nextOffset).toBeNull()
})

it('applies one relative path policy to nested entries and Git', () => {
  for (const path of ['../x', '.git/config', 'x/.env', 'C:/folder', 'file\\x', 'source//test', 'dir/./example',
    'folder/config.json.old', 'secrets.pem', 'db.sqlite3', 'folder/.npmrc', 'file\u0000name']) {
    expect(isAllowedPath(path)).toBe(false)
  }
  for (const path of ['src/config.ts', 'package.json', 'apps/主应用/配置.ts', 'README.md']) {
    expect(isAllowedPath(path)).toBe(true)
  }
})

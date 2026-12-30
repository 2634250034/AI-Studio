import { constants } from 'node:fs'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { redactAssignments } from '@studio/ai-core'
import { IdParam, StudioError, type Store } from '@studio/shared'
import { z } from 'zod'

export const previewLimit = 512 * 1024
const blocked = /^(?:\.github-bindings[^/]*|node_modules|dist|coverage|logs|config(?:\..*)?\.json(?:[.~_-].*)?|id_(?:rsa|ecdsa|ed25519|dsa).*|credentials?.*|secrets?(?:\..*)?|.*\.(?:pem|key|p12|pfx|jks|keystore|env|db|sqlite\d?|log)(?:[.~-].*)?)$/i
const rootBlocked = /^data$/i
const unsafe = /[\\:\u0000-\u001f\u007f]/

// Syntax policy shared with Git. A successful match is not permission to follow a link.
export function isAllowedPath(relative: string, allowProtected = false): boolean {
  if (!relative || relative.length > 4096) return false
  const parts = relative.split('/')
  return parts.length <= 64 && parts.every((part, index) => {
    const normalized = part.normalize('NFKC')
    if (/^\.github-bindings/i.test(normalized)) return false
    if (!allowProtected && index === 0 && rootBlocked.test(normalized)) return false
    return normalized && normalized !== '.' && normalized !== '..' && (allowProtected || !normalized.startsWith('.')) && (allowProtected || !/[. ~]$/.test(normalized))
      && !normalized.includes('/') && !unsafe.test(normalized) && (allowProtected || !blocked.test(normalized))
      && Buffer.byteLength(part) <= 255
  })
}

export function containsCredential(text: string): boolean {
  return /-----BEGIN [\w ]*PRIVATE KEY-----|gh[pousr]_[a-z0-9]{30,}|github_pat_[a-z0-9_]{30,}|sk-[a-z0-9_-]{30,}/i.test(text)
    || redactAssignments(text) !== text
}

// Inspect both raw source and structured text so duplicate JSON keys cannot hide a credential.
export function textIssue(text: string, sanitize: Options['sanitize']) {
  if (Buffer.byteLength(text) > previewLimit) return 'large'
  if (/[\u0000-\u0008\u000b\u000e-\u001f\u007f]/.test(text) || Buffer.from(text).toString('utf8') !== text) return 'binary'
  const raw = 'source ' + text
  if (containsCredential(text) || sanitize(raw) !== raw || sanitize(text) !== text) return 'protected'
}

export async function locate(root: string, relative: string, allowProtected = false) {
  if (relative && !isAllowedPath(relative, allowProtected)) throw new StudioError('NOT_FOUND')
  const target = join(root, relative)
  if (await realpath(root) !== root || await realpath(target) !== target) throw new StudioError('NOT_FOUND')
  const stat = await lstat(target)
  if (!(stat.isDirectory() || (stat.isFile() && stat.nlink === 1))) throw new StudioError('NOT_FOUND')
  return { target, stat }
}

export async function readablePath(root: string, relative: string, allowProtected = false): Promise<boolean> {
  if (!relative) return false
  try {
    return (await locate(root, relative, allowProtected)).stat.isFile()
  } catch {
    return false
  }
}

const pageSize = 150
const order = new Intl.Collator('zh-CN', { numeric: true })
const fileQuery = z.strictObject({ path: z.string().min(1).max(4096) })
const folderQuery = z.strictObject({
  path: z.string().max(4096).default(''),
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0)
})

interface Options {
  scope(req: FastifyRequest): Store
  sanitize<T>(value: T): T
}

export async function list(root: string, path: string, offset: number, sanitize: Options['sanitize'], allowProtected = false) {
  const { target, stat } = await locate(root, path, allowProtected)
  if (!stat.isDirectory()) throw new StudioError('NOT_FOUND')
  const children = (await readdir(target, { withFileTypes: true }))
    .filter(entry => (entry.isDirectory() || entry.isFile()) && isAllowedPath(path ? path + '/' + entry.name : entry.name, allowProtected)
      && sanitize(entry.name) === entry.name && (allowProtected || !containsCredential(entry.name)))
    .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || order.compare(a.name, b.name))
  const page = await Promise.all(children.slice(offset, offset + pageSize).map(async entry => {
    const info = await lstat(join(target, entry.name)).catch(() => null)
    if (!info || !(info.isDirectory() || (info.isFile() && info.nlink === 1))) return null
    return { name: entry.name, kind: info.isDirectory() ? 'directory' : 'file' }
  }))
  const current = await locate(root, path, allowProtected)
  if (stat.ino !== current.stat.ino || stat.dev !== current.stat.dev) throw new StudioError('NOT_FOUND')
  return {
    entries: page.filter(item => item !== null),
    nextOffset: offset + pageSize < children.length ? offset + pageSize : null
  }
}

export async function content(root: string, path: string, sanitize: Options['sanitize'], allowProtected = false) {
  const { stat, target } = await locate(root, path, allowProtected)
  if (!stat.isFile()) throw new StudioError('NOT_FOUND')
  if (stat.size > previewLimit) return { kind: 'large', size: stat.size }
  const handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const opened = await handle.stat()
    if (opened.ino !== stat.ino || opened.dev !== stat.dev || !opened.isFile() || opened.nlink !== 1) {
      throw new StudioError('NOT_FOUND')
    }
    // Keep the bound even if the file grows between stat and read.
    const bytes = Buffer.alloc(stat.size + 1)
    let size = 0
    while (size < bytes.length) {
      const { bytesRead } = await handle.read(bytes, size, bytes.length - size)
      if (!bytesRead) break
      size += bytesRead
    }
    const current = await locate(root, path, allowProtected)
    if (opened.ino !== current.stat.ino || opened.dev !== current.stat.dev) throw new StudioError('NOT_FOUND')
    if (size !== stat.size || current.stat.size !== size || current.stat.mtimeMs !== opened.mtimeMs) {
      throw new StudioError('VERSION_CONFLICT')
    }
    let text: string
    try {
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, size))
    } catch {
      return { kind: 'binary', size }
    }
    const issue = allowProtected ? undefined : textIssue(text, sanitize)
    if (issue) return issue === 'protected' ? { kind: issue } : { kind: issue, size }
    return { kind: 'text', size, text }
  } finally {
    await handle.close()
  }
}

export function registerFiles(app: FastifyInstance, { scope, sanitize }: Options) {
  async function access<T>(req: FastifyRequest, path: string, read: (directory: string) => Promise<T>) {
    const { id } = IdParam.parse(req.params)
    const permitted = () => scope(req).listProjects().find(p => p.id === id)?.path
    const root = permitted()
    if (!root || sanitize(path) !== path || containsCredential(path)) throw new StudioError('NOT_FOUND')
    try {
      const result = await read(root)
      if (permitted() !== root) throw new StudioError('NOT_FOUND')
      return result
    } catch {
      // Never expose local filesystem paths, even in permission and race errors.
      throw new StudioError('NOT_FOUND')
    }
  }
  app.get('/api/projects/:id/files', async req => {
    const { path, offset } = folderQuery.parse(req.query)
    return access(req, path, root => list(root, path, offset, sanitize))
  })
  app.get('/api/projects/:id/files/content', async req => {
    const { path } = fileQuery.parse(req.query)
    return access(req, path, root => content(root, path, sanitize))
  })
}

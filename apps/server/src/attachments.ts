import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, extname, join } from 'node:path'
import multipart from '@fastify/multipart'
import type { FastifyInstance } from 'fastify'
import {
  IdParam,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_IMAGE_BYTES,
  MAX_TEXT_FILE_BYTES,
  MAX_TOTAL_ATTACHMENT_BYTES,
  StudioError,
  type AllowedImageMime,
  type Attachment,
  type AttachmentResolver,
  type ResolvedAttachment
} from '@studio/shared'
import { z } from 'zod'

const MAX_MODEL_TEXT_CHARS = 200_000
const sensitiveName = /^(?:\.env(?:\..*)?|config(?:\..*)?\.json(?:[.~_-].*)?|id_(?:rsa|ecdsa|ed25519|dsa).*|credentials?.*|secrets?(?:\..*)?|.*\.(?:pem|key|p12|pfx|jks|keystore|db|sqlite\d?)(?:[.~-].*)?)$/i
const credentialPattern = /-----BEGIN [\w ]*PRIVATE KEY-----|gh[pousr]_[a-z0-9]{30,}|github_pat_[a-z0-9_]{30,}|sk-[a-z0-9_-]{30,}/i

const mimeByExt: Record<string, string> = {
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.yaml': 'text/yaml',
  '.yml': 'text/yaml',
  '.xml': 'text/xml',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.css': 'text/css',
  '.scss': 'text/x-scss',
  '.less': 'text/x-less',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.cjs': 'text/javascript',
  '.jsx': 'text/javascript',
  '.ts': 'text/typescript',
  '.tsx': 'text/typescript',
  '.py': 'text/x-python',
  '.go': 'text/x-go',
  '.rs': 'text/x-rust',
  '.java': 'text/x-java',
  '.kt': 'text/x-kotlin',
  '.sql': 'text/x-sql',
  '.sh': 'text/x-shellscript',
  '.zsh': 'text/x-shellscript',
  '.toml': 'text/plain',
  '.ini': 'text/plain',
  '.log': 'text/plain',
  '.txt': 'text/plain',
  '.svg': 'text/plain'
}

const storedMetaSchema = z.strictObject({
  id: z.uuid(),
  ownerId: z.string().min(1),
  kind: z.enum(['image', 'file']),
  name: z.string().min(1).max(255),
  mime: z.string().min(1).max(128),
  size: z.int().positive(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  createdAt: z.int().nonnegative()
})
type StoredMeta = z.infer<typeof storedMetaSchema>

export function detectImageMime(buffer: Buffer): AllowedImageMime | null {
  if (buffer.length >= 8 &&
    buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47 &&
    buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a) {
    return 'image/png'
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg'
  }
  if (buffer.length >= 6) {
    const head = buffer.subarray(0, 6).toString('ascii')
    if (head === 'GIF87a' || head === 'GIF89a') return 'image/gif'
  }
  if (buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp'
  }
  return null
}

function cleanFileName(raw: string): string {
  const base = basename(raw.replace(/\\/g, '/')).normalize('NFC').replace(/[\u0000-\u001f\u007f]/g, '').trim()
  if (!base || base === '.' || base === '..') throw new StudioError('INVALID_ATTACHMENT')
  return base.slice(0, 200)
}

function isUtf8Text(buffer: Buffer): string | null {
  if (buffer.includes(0x00)) return null
  const text = buffer.toString('utf8')
  if (!Buffer.from(text, 'utf8').equals(buffer)) return null
  return text
}

function toPublic(meta: StoredMeta): Attachment {
  return {
    id: meta.id,
    kind: meta.kind,
    name: meta.name,
    mime: meta.mime,
    size: meta.size,
    sha256: meta.sha256,
    url: '/api/attachments/' + meta.id
  }
}

export function createAttachmentStore(database: string, configRoot: string | undefined, sanitize: <T>(value: T) => T) {
  const ephemeral = database === ':memory:'
  const root = ephemeral
    ? mkdtempSync(join(tmpdir(), 'studio-uploads-'))
    : join(configRoot ?? dirname(database), 'data', 'uploads')
  mkdirSync(root, { recursive: true, mode: 0o700 })

  const binPath = (id: string) => join(root, id + '.bin')
  const metaPath = (id: string) => join(root, id + '.meta.json')

  function readMeta(id: string): StoredMeta | null {
    if (!z.uuid().safeParse(id).success) return null
    const path = metaPath(id)
    if (!existsSync(path) || !existsSync(binPath(id))) return null
    try {
      return storedMetaSchema.parse(JSON.parse(readFileSync(path, 'utf8')))
    } catch {
      return null
    }
  }

  function save(ownerId: string, rawName: string, buffer: Buffer): Attachment {
    const name = cleanFileName(rawName)
    if (buffer.length === 0) throw new StudioError('INVALID_ATTACHMENT')
    const ext = extname(name).toLowerCase()
    const imageMime = ext === '.svg' ? null : detectImageMime(buffer)

    let kind: 'image' | 'file'
    let mime: string
    if (imageMime) {
      if (buffer.length > MAX_IMAGE_BYTES) throw new StudioError('UPLOAD_LIMIT')
      kind = 'image'
      mime = imageMime
    } else {
      if (sensitiveName.test(name)) throw new StudioError('FILE_SENSITIVE')
      if (buffer.length > MAX_TEXT_FILE_BYTES) throw new StudioError('UPLOAD_LIMIT')
      const text = isUtf8Text(buffer)
      if (text === null) throw new StudioError('INVALID_ATTACHMENT')
      if (credentialPattern.test(text)) throw new StudioError('FILE_SENSITIVE')
      kind = 'file'
      mime = mimeByExt[ext] ?? 'text/plain'
    }

    const id = randomUUID()
    const sha256 = createHash('sha256').update(buffer).digest('hex')
    const meta: StoredMeta = {
      id, ownerId, kind, name, mime, size: buffer.length, sha256, createdAt: Date.now()
    }
    writeFileSync(binPath(id), buffer, { flag: 'wx', mode: 0o600 })
    writeFileSync(metaPath(id), JSON.stringify(meta), { flag: 'wx', mode: 0o600 })
    return toPublic(meta)
  }

  function resolve(ownerId: string, ids: string[] | undefined): Attachment[] {
    if (!ids?.length) return []
    const unique = [...new Set(ids)]
    if (unique.length !== ids.length || unique.length > MAX_ATTACHMENTS_PER_MESSAGE) {
      throw new StudioError('INVALID_ATTACHMENT')
    }
    let total = 0
    const result: Attachment[] = []
    for (const id of unique) {
      const meta = readMeta(id)
      if (!meta || meta.ownerId !== ownerId) throw new StudioError('NOT_FOUND')
      total += meta.size
      if (total > MAX_TOTAL_ATTACHMENT_BYTES) throw new StudioError('UPLOAD_LIMIT')
      result.push(toPublic(meta))
    }
    return result
  }

  function resolverFor(ownerId: string): AttachmentResolver {
    return async (attachment: Attachment): Promise<ResolvedAttachment | null> => {
      const meta = readMeta(attachment.id)
      if (!meta || meta.ownerId !== ownerId) return null
      const buffer = readFileSync(binPath(meta.id))
      if (meta.kind === 'image') {
        const mime = detectImageMime(buffer)
        if (!mime) return null
        return { kind: 'image', name: meta.name, mime, data: buffer.toString('base64') }
      }
      const raw = buffer.toString('utf8')
      const cleaned = sanitize(raw)
      const truncated = cleaned.length > MAX_MODEL_TEXT_CHARS
      return {
        kind: 'file',
        name: meta.name,
        mime: meta.mime,
        text: truncated ? cleaned.slice(0, MAX_MODEL_TEXT_CHARS) : cleaned,
        ...(truncated && { truncated: true })
      }
    }
  }

  function register(app: FastifyInstance) {
    app.register(async instance => {
      await instance.register(multipart, {
        limits: { fields: 0, files: 1, parts: 1, fileSize: MAX_IMAGE_BYTES + 1 }
      })
      instance.post('/api/attachments', async (req, reply) => {
        if (!req.isMultipart()) throw new StudioError('INVALID_ATTACHMENT')
        let part
        try {
          part = await req.file()
        } catch (error) {
          if ((error as { statusCode?: number }).statusCode === 413) throw new StudioError('UPLOAD_LIMIT')
          throw new StudioError('INVALID_ATTACHMENT')
        }
        if (!part || !part.filename) throw new StudioError('INVALID_ATTACHMENT')
        let buffer: Buffer
        try {
          buffer = await part.toBuffer()
        } catch {
          throw new StudioError('UPLOAD_LIMIT')
        }
        if (part.file.truncated) throw new StudioError('UPLOAD_LIMIT')
        const saved = save(req.user.id, part.filename, buffer)
        return reply.code(201).send(saved)
      })
    })

    app.get('/api/attachments/:id', async (req, reply) => {
      const { id } = IdParam.parse(req.params)
      const meta = readMeta(id)
      if (!meta || meta.ownerId !== req.user.id) throw new StudioError('NOT_FOUND')
      const buffer = readFileSync(binPath(id))
      reply.header('X-Content-Type-Options', 'nosniff')
      reply.header('Cache-Control', 'private, no-store')
      if (meta.kind === 'image') {
        reply.header('Content-Type', meta.mime)
      } else {
        reply.header('Content-Type', 'text/plain; charset=utf-8')
        reply.header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(meta.name)}`)
      }
      return reply.send(buffer)
    })
  }

  function close() {
    if (ephemeral) rmSync(root, { recursive: true, force: true })
  }

  return { register, save, resolve, resolverFor, close }
}

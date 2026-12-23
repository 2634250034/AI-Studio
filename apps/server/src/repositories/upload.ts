import { createWriteStream } from 'node:fs'
import { mkdir, readFile, stat } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'
import { dirname, join } from 'node:path'
import type { FastifyRequest } from 'fastify'
import { projectOptions, StudioError } from '@studio/shared'
import { z } from 'zod'

const MB = 1024 * 1024
export const uploadLimits = {
  fields: 2, fieldSize: 2048, files: Infinity, parts: Infinity, fileSize: Infinity
}
export const projectName = z.string().trim().min(1).max(120).regex(/^[^\u0000-\u001f]+$/)
const blocked = /^(?:node_modules|dist|coverage|config(?:\..*)?\.json|id_(?:rsa|ecdsa|ed25519|dsa).*|credentials?.*|secrets?(?:\..*)?|.*\.(?:pem|key|p12|pfx|jks|keystore|env|db|sqlite\d?)(?:-.*)?)$/i
const credential = /-----BEGIN [\w ]*PRIVATE KEY-----|gh[pousr]_[a-z0-9]{30,}|github_pat_[a-z0-9_]{30,}|sk-[a-z0-9_-]{30,}|(?:api[_-]?key|client[_-]?secret|password|access[_-]?token)["']?\s*[:=]\s*["'][^\s"'<]{8,}["']/i

function destination(root: string, encoded: string, trusted = false) {
  let path: string
  try { path = decodeURIComponent(encoded).normalize('NFC') } catch { throw new StudioError('INVALID_UPLOAD') }
  const parts = path.split('/')
  if (path.length > 1024 || parts.length > 64 || parts.some(part =>
    !part || part === '.' || part === '..' || (!trusted && (part.startsWith('.') || /[. ]$/.test(part))) || /[\\:\u0000-\u001f\u007f]/.test(part)
    || (!trusted && blocked.test(part)) || Buffer.byteLength(part) > 255)) throw new StudioError('INVALID_UPLOAD')
  return join(root, ...parts)
}

export async function upload(request: FastifyRequest, root: string, signal: AbortSignal) {
  if (!request.isMultipart()) throw new StudioError('INVALID_UPLOAD')
  let name = ''
  let options: ReturnType<typeof projectOptions.parse> | undefined
  let files = 0
  let total = 0
  try {
    for await (const part of request.parts({ preservePath: true })) {
      signal.throwIfAborted()
      if (part.type === 'field') {
        if (part.valueTruncated) throw new StudioError('INVALID_UPLOAD')
        if (part.fieldname === 'name' && !name) name = projectName.parse(part.value)
        else if (part.fieldname === 'options' && !options && !files) options = projectOptions.parse(JSON.parse(String(part.value)))
        else throw new StudioError('INVALID_UPLOAD')
        continue
      }
      if (part.fieldname !== 'files' || !part.filename) {
        throw new StudioError('INVALID_UPLOAD')
      }
      const trusted = options?.trusted ?? false
      const path = destination(root, part.filename, trusted)
      // The destination is a freshly allocated private directory. No links or replacements are accepted.
      await mkdir(dirname(path), { recursive: true, mode: 0o700 })
      const output = createWriteStream(path, { flags: 'wx', mode: 0o600 })
      try { await pipeline(part.file, output, { signal }) }
      catch (error) { output.destroy(); throw error }
      files++
      const size = (await stat(path)).size
      total += size
      if (!trusted && (size > 10 * MB || total > 50 * MB)) throw new StudioError('UPLOAD_LIMIT')
      if (!trusted && credential.test((await readFile(path)).toString('utf8'))) throw new StudioError('INVALID_UPLOAD')
    }
  } catch (error) {
    if (signal.aborted) throw new StudioError('IMPORT_TIMEOUT')
    if (error instanceof StudioError) throw error
    if ((error as { statusCode?: number }).statusCode === 413) throw new StudioError('UPLOAD_LIMIT')
    throw new StudioError('INVALID_UPLOAD')
  }
  if (!name || !files) throw new StudioError('INVALID_UPLOAD')
  return { name, options: options ?? projectOptions.parse({}) }
}

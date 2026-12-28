import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, fchmodSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readSync, realpathSync,
  renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { FileChange, StudioError, type FileSnapshot, type SpanRef, type Store } from '@studio/shared'
import { structuredPatch, formatPatch } from 'diff'
import { z } from 'zod'
import { containsCredential, isAllowedPath, previewLimit, textIssue } from '../repositories/files'

export const filePath = z.string().min(1).max(4096)
const version = z.string().regex(/^[0-9a-f]{64}$/)
export const create = z.strictObject({ path: filePath, text: z.string().max(100000) })
export const patch = z.strictObject({
  path: filePath, version, oldText: z.string().min(1).max(100000), newText: z.string().max(100000)
})
export const remove = z.strictObject({ path: filePath, version })
type Edit = z.infer<typeof create> | z.infer<typeof patch> | z.infer<typeof remove>

export const digest = (text: string) => createHash('sha256').update(text).digest('hex')

export interface Workspace {
  store: Store
  projectId: string
  conversationId: string
  root: string
  trusted?: boolean
  sanitize<T>(value: T): T
  verify(): void
}

export function verifyPath(workspace: Workspace, path: string) {
  if (!isAllowedPath(path, workspace.trusted) || workspace.sanitize(path) !== path || (!workspace.trusted && containsCredential(path))) {
    throw new StudioError('FILE_FORBIDDEN')
  }
}

export function rejectContent(kind: string): never {
  if (kind === 'protected') throw new StudioError('FILE_SENSITIVE')
  if (kind === 'large') throw new StudioError('FILE_TOO_LARGE')
  throw new StudioError('FILE_BINARY')
}

export function checkText({ sanitize, trusted }: Workspace, text: string) {
  const issue = trusted ? undefined : textIssue(text, sanitize)
  if (issue) rejectContent(issue)
}

export function difference({ path, before, after }: Pick<FileSnapshot, 'path' | 'before' | 'after'>) {
  const diff = structuredPatch(before === null ? '/dev/null' : 'a/' + path, after === null ? '/dev/null' : 'b/' + path,
    before ?? '', after ?? '', '', '', { timeout: 200, context: 3 })
  if (!diff) throw new StudioError('DIFF_TOO_LARGE')
  let added = 0
  let removed = 0
  for (const hunk of diff.hunks) {
    for (const line of hunk.lines) {
      if (line.startsWith('+')) added++
      if (line.startsWith('-')) removed++
    }
  }
  const lines = diff.hunks.flatMap(hunk => {
    let before = hunk.oldStart
    let after = hunk.newStart
    let changed = false
    const starts: { before: number; after: number }[] = []
    for (const line of hunk.lines) {
      const edit = line.startsWith('+') || line.startsWith('-')
      if (edit && !changed) starts.push({ before: Math.max(before, 1), after: Math.max(after, 1) })
      changed = edit
      if (line.startsWith(' ') || line.startsWith('-')) before++
      if (line.startsWith(' ') || line.startsWith('+')) after++
    }
    return starts
  })
  return { added, removed, lines, diff: formatPatch(diff) }
}

export function readCurrent(target: string) {
  const stat = lstatSync(target, { throwIfNoEntry: false })
  if (!stat) return null
  if (stat.size > previewLimit) rejectContent('large')
  if (realpathSync(target) !== target || !stat.isFile() || stat.nlink !== 1) {
    throw new StudioError('FILE_FORBIDDEN')
  }
  const fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const opened = fstatSync(fd)
    if (!opened.isFile() || opened.nlink !== 1 || opened.ino !== stat.ino ||
        opened.dev !== stat.dev || opened.size !== stat.size) throw new StudioError('VERSION_CONFLICT')
    const buffer = Buffer.alloc(stat.size + 1)
    let size = 0
    while (size < buffer.length) {
      const n = readSync(fd, buffer, size, buffer.length - size, null)
      if (!n) break
      size += n
    }
    if (size !== stat.size) throw new StudioError('VERSION_CONFLICT')
    const bytes = buffer.subarray(0, size)
    const text = bytes.toString('utf8')
    if (!Buffer.from(text).equals(bytes)) rejectContent('binary')
    return { stat, text }
  } finally { closeSync(fd) }
}

function replaceOnce(text: string, oldText: string, newText: string) {
  const index = text.indexOf(oldText)
  if (index === -1 || index !== text.lastIndexOf(oldText)) throw new StudioError('PATCH_NOT_UNIQUE')
  if (oldText === newText) throw new StudioError('PATCH_UNCHANGED')
  return text.slice(0, index) + newText + text.slice(index + oldText.length)
}

function ensureParentDir(root: string, relativePath: string) {
  if (realpathSync(root) !== root) throw new StudioError('FILE_FORBIDDEN')
  const parts = relativePath.split('/').slice(0, -1)
  let current = root
  for (const part of parts) {
    current = join(current, part)
    const stat = lstatSync(current, { throwIfNoEntry: false })
    if (!stat) {
      mkdirSync(current, { mode: 0o755 })
    } else if (!stat.isDirectory()) {
      throw new StudioError('FILE_FORBIDDEN')
    }
    if (realpathSync(current) !== current) throw new StudioError('FILE_FORBIDDEN')
  }
  return current
}

// Keep the final version check and publication synchronous to serialize competing local runs.
export function applyEdit(workspace: Workspace, input: Edit, span: SpanRef, signal: AbortSignal): FileChange {
  const { projectId, conversationId, root, store } = workspace
  const { path } = input
  verifyPath(workspace, path)
  const target = join(root, path)
  const parent = 'text' in input ? ensureParentDir(root, path) : dirname(target)
  if (realpathSync(root) !== root || realpathSync(parent) !== parent) throw new StudioError('FILE_FORBIDDEN')
  const original = readCurrent(target)
  const before = original?.text ?? null
  if (before !== null) checkText(workspace, before)
  const beforeVersion = before === null ? null : digest(before)
  if ('version' in input) {
    if (!original) throw new StudioError('FILE_NOT_FOUND')
    if (beforeVersion !== input.version) throw new StudioError('VERSION_CONFLICT')
  } else if (original) throw new StudioError('FILE_EXISTS')
  const after = 'text' in input ? input.text : 'oldText' in input ? replaceOnce(before!, input.oldText, input.newText) : null
  if (after !== null) checkText(workspace, after)
  const { added, removed } = difference({ path, before, after })
  const change = FileChange.parse({
    id: randomUUID(), path, kind: before === null ? 'create' : after === null ? 'delete' : 'modify',
    added, removed, beforeVersion, afterVersion: after === null ? null : digest(after), createdAt: Date.now()
  })
  signal.throwIfAborted()
  workspace.verify()
  const beforeMode = original ? original.stat.mode & 0o777 : null
  const afterMode = after === null ? null : beforeMode ?? 0o600
  const finish = store.fileChanges.prepare({ ...change, projectId, conversationId, ...span, before, after, beforeMode, afterMode })
  let applied = false
  try {
    publish(target, original, after, afterMode)
    applied = true
    return change
  } finally { finish(applied) }
}

export function publish(target: string, original: ReturnType<typeof readCurrent>, after: string | null, mode: number | null) {
  const parent = dirname(target)
  if (realpathSync(parent) !== parent) throw new StudioError('FILE_FORBIDDEN')
  const temp = join(parent, '.studio-' + randomUUID())
  let staged = false
  try {
    if (after !== null) {
      const fd = openSync(temp, 'wx', 0o600)
      staged = true
      try {
        writeFileSync(fd, after)
        if (mode !== null) fchmodSync(fd, mode & 0o777)
      } finally { closeSync(fd) }
    }
    if (realpathSync(parent) !== parent) throw new StudioError('FILE_FORBIDDEN')
    const current = readCurrent(target)
    if (current?.stat.ino !== original?.stat.ino || current?.stat.dev !== original?.stat.dev ||
        current?.text !== original?.text || current?.stat.mode !== original?.stat.mode) throw new StudioError('VERSION_CONFLICT')
    if (after === null) unlinkSync(target)
    else if (!original) linkSync(temp, target)
    else {
      renameSync(temp, target)
      staged = false
    }
  } finally {
    if (staged) unlinkSync(temp)
  }
}

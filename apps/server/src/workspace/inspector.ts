import { realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { ChangeDetail, IdParam, StudioError, type FileSnapshot, type Store } from '@studio/shared'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { checkText, difference, digest, publish, readCurrent, verifyPath, type Workspace } from './edits'

const detailParam = IdParam.extend({ changeId: z.uuid() })
const confirmation = z.strictObject({ ids: z.array(z.uuid()).min(1), confirmed: z.literal(true) })

function validate(workspace: Workspace, entry: FileSnapshot) {
  if (entry.projectId !== workspace.projectId || entry.conversationId !== workspace.conversationId) {
    throw new StudioError('NOT_FOUND')
  }
  verifyPath(workspace, entry.path)
  for (const [text, hash] of [[entry.before, entry.beforeVersion], [entry.after, entry.afterVersion]] as const) {
    if (text !== null) checkText(workspace, text)
    if ((text === null ? null : digest(text)) !== hash) throw new StudioError('VERSION_CONFLICT')
  }
}

function workspaceFor(store: Store, snapshot: FileSnapshot, sanitize: Workspace['sanitize']): Workspace {
  const { projectId, conversationId } = snapshot
  const root = store.listProjects().find(project => project.id === projectId)?.path
  if (!root || store.getBinding(conversationId)?.projectId !== projectId) throw new StudioError('NOT_FOUND')
  return {
    root, projectId, conversationId, store, sanitize,
    verify() {
      if (realpathSync(root) !== root) throw new StudioError('FILE_FORBIDDEN')
    }
  }
}

export function revertTurn(store: Store, traceId: string, ids: string[], sanitize: Workspace['sanitize']) {
  const journal = store.fileChanges
  const changes = journal.list(traceId)
  if (!changes.length || changes.length !== ids.length ||
      changes.some((c, i) => c.id !== ids[i] || c.revertedAt != null)) throw new StudioError('VERSION_CONFLICT')

  // Do not combine a chain across an intervening user edit, even if its final version still matches.
  const files = new Map<string, FileSnapshot>()
  const workspace = workspaceFor(store, journal.snapshot(traceId, changes[0].id), sanitize)
  for (const { id } of changes) {
    const entry = journal.snapshot(traceId, id)
    validate(workspace, entry)
    const first = files.get(entry.path)
    if (first && (first.after !== entry.before || first.afterMode !== entry.beforeMode)) {
      throw new StudioError('VERSION_CONFLICT')
    }
    files.set(entry.path, first ? { ...entry, before: first.before, beforeMode: first.beforeMode } : entry)
  }

  const rollback: (() => void)[] = []
  try {
    workspace.verify()
    const plans = Array.from(files.values(), entry => {
      const target = join(workspace.root, entry.path)
      if (realpathSync(dirname(target)) !== dirname(target)) throw new StudioError('FILE_FORBIDDEN')
      const original = readCurrent(target)
      if ((original?.text ?? null) !== entry.after ||
          (entry.afterMode != null && original && (original.stat.mode & 0o777) !== entry.afterMode)) {
        throw new StudioError('VERSION_CONFLICT')
      }
      return { entry, target, original }
    })
    const revertedAt = journal.revert(traceId, ids, () => {
      for (const { entry, target, original } of plans) {
        const mode = original ? original.stat.mode & 0o777 : null
        if (entry.before === entry.after && (entry.beforeMode ?? mode) === mode) continue
        publish(target, original, entry.before, entry.beforeMode ?? mode)
        rollback.push(() => {
          const restored = readCurrent(target)
          if ((restored?.text ?? null) !== entry.before) throw new StudioError('VERSION_CONFLICT')
          publish(target, restored, entry.after, mode)
        })
      }
    })
    return { revertedAt, files: plans.length }
  } catch (error) {
    let failed = false
    for (const restore of rollback.reverse()) {
      try { restore() } catch { failed = true }
    }
    if (failed) throw new StudioError('ROLLBACK_INCOMPLETE')
    if (error instanceof StudioError) throw error
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new StudioError('VERSION_CONFLICT')
    throw new StudioError('FILE_ACCESS_DENIED')
  }
}

export function registerInspector(app: FastifyInstance, scope: (req: FastifyRequest) => Store,
  sanitize: Workspace['sanitize']) {
  app.get('/api/traces/:id/files/:changeId', async req => {
    const { id, changeId } = detailParam.parse(req.params)
    const store = scope(req)
    const entry = store.fileChanges.snapshot(id, changeId)
    validate(workspaceFor(store, entry, sanitize), entry)
    const { lines } = difference(entry)
    return ChangeDetail.parse({
      id: entry.id, path: entry.path, kind: entry.kind, added: entry.added, removed: entry.removed,
      beforeVersion: entry.beforeVersion, afterVersion: entry.afterVersion, createdAt: entry.createdAt,
      revertedAt: entry.revertedAt, before: entry.before, after: entry.after, lines
    })
  })

  app.post('/api/traces/:id/revert', async req => {
    const { id } = IdParam.parse(req.params)
    const { ids } = confirmation.parse(req.body)
    return revertTurn(scope(req), id, ids, sanitize)
  })
}

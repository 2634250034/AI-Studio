import { createHash } from 'node:crypto'
import { lstat, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { IdParam, largeFileLimit, StudioError, type Store } from '@studio/shared'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { containsCredential, isAllowedPath, readablePath } from './files'
import { authorArgs, excludeFiles } from './setup'
import { git, githubUrl } from './git'

interface Options {
  scope(req: FastifyRequest): Store
  sanitize<T>(value: T): T
  canWrite(directory: string): boolean
}

const revision = z.string().regex(/^[a-f0-9]{64}$/)
const file = z.string().min(1).max(4096)
const diffInput = z.strictObject({ file, side: z.enum(['worktree', 'staged']) })
const changeInput = z.strictObject({ file, revision })
const message = z.string().trim().min(1).max(1000).refine(text => !text.includes('\0'))
const commitInput = z.strictObject({ revision, message, confirmed: z.literal(true) })
const pullInput = z.strictObject({ revision, confirmed: z.literal(true) })
const maxDiff = 512 * 1024

type Change = { file: string; staged: string; worktree: string; conflict: boolean }
type Side = z.infer<typeof diffInput>['side']

async function exists(path: string) {
  return lstat(path).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return null
    throw e
  })
}

function command(root: string, args: string[], timeout = 10000) {
  return git(root, ['--git-dir=.git', '--work-tree=.', ...args], AbortSignal.timeout(timeout))
}

export async function validRepository(root: string) {
  if (await realpath(root) !== root) throw new StudioError('GIT_UNSAFE_REPO')
  const marker = join(root, '.git')
  const dir = await exists(marker)
  if (!dir) return false
  if (!dir.isDirectory()) throw new StudioError('GIT_UNSAFE_REPO')
  // Do not run worktree commands against repositories with executable local drivers or URL rewrites.
  const keys = (await command(root, ['config', '--local', '--no-includes', '--name-only', '--list', '-z'])).split('\0')
  const unsafe = /^(?:extensions\.worktreeconfig$|filter\.|include(?:if)?\.|url\.|http\.|credential\.|diff\..*\.(?:command|textconv)$|merge\..*\.driver$|core\.(?:worktree|sshcommand|gitproxy|alternateRefsCommand)$|remote\..*\.(?:uploadpack|receivepack|proxy|vcs)$)/i
  if (keys.some(key => unsafe.test(key))) throw new StudioError('GIT_UNSAFE_REPO')
  return true
}

// Check the staged object, which can differ from the file currently on disk.
export async function largeEntries(root: string, staged: Change[]) {
  const paths = staged.filter(entry => entry.staged !== 'D').map(entry => entry.file)
  const large = new Set<string>()
  for (let offset = 0; offset < paths.length; offset += 64) {
    const batch = paths.slice(offset, offset + 64)
    const result = await command(root, ['ls-files', '-z', '--format=%(objectsize) %(path)', '--', ...batch])
      .catch(async error => {
        // Apple Git 2.39 understands --format but lacks the objectsize atom.
        if (!/bad ls-files format: %\(objectsize\)|unknown option .format/.test(error.stderr ?? '')) throw error
        const index = await command(root, ['ls-files', '-z', '--stage', '--', ...batch])
        const rows: string[] = []
        for (const entry of index.split('\0').filter(Boolean)) {
          const match = /^\d+ ([a-f0-9]{40,64}) 0\t(.+)$/s.exec(entry)
          if (!match || !batch.includes(match[2])) throw new StudioError('GIT_STALE')
          const bytes = (await command(root, ['cat-file', '-s', match[1]])).trim()
          rows.push(bytes + ' ' + match[2])
        }
        return rows.join('\0')
      })
    const rows = result.split('\0').filter(Boolean)
    if (rows.length !== batch.length) throw new StudioError('GIT_STALE')
    for (const row of rows) {
      const space = row.indexOf(' ')
      const size = Number(row.slice(0, space))
      const file = row.slice(space + 1)
      if (!batch.includes(file) || space < 1 || !Number.isSafeInteger(size)) throw new StudioError('GIT_STALE')
      if (size > largeFileLimit) large.add(file)
    }
  }
  return staged.filter(entry => large.has(entry.file))
}

export async function readStatus(root: string, sanitize: Options['sanitize']) {
  const raw = await command(root, ['status', '--porcelain=v2', '-z', '--branch', '--no-renames',
    '--untracked-files=all', '--ignore-submodules=all'])
  const entries: Change[] = []
  const stagedObjects = new Map<string, string>()
  let hidden = 0
  let blockedIndex = false
  let head = ''
  let branch = ''
  let upstream = ''
  let ahead = 0
  let behind = 0
  let conflict = false
  for (const line of raw.split('\0')) {
    if (!line) continue
    if (line.startsWith('# ')) {
      const [field, ...values] = line.slice(2).split(' ')
      if (field === 'branch.oid' && values[0] !== '(initial)') head = values[0]
      if (field === 'branch.head' && values[0] !== '(detached)') branch = values[0]
      if (field === 'branch.upstream') upstream = values[0]
      if (field === 'branch.ab') [ahead, behind] = values.map(v => Math.abs(Number(v)))
      continue
    }
    const parts = line.split(' ')
    const unmerged = parts[0] === 'u'
    const unknown = parts[0] === '?'
    if (!unmerged && !unknown && parts[0] !== '1') throw new StudioError('GIT_UNSAFE_REPO')
    const path = parts.slice(unknown ? 1 : unmerged ? 10 : 8).join(' ')
    const staged = unknown || parts[1][0] === '.' ? '' : parts[1][0]
    const worktree = unknown ? '?' : parts[1][1] === '.' ? '' : parts[1][1]
    const regular = unknown || parts.slice(3, unmerged ? 7 : 6).every(m => /^(?:100[0-7]{3}|000000)$/.test(m))
    conflict ||= unmerged
    if (!regular || !isAllowedPath(path) || path.includes('\uFFFD') || sanitize(path) !== path ||
        (worktree !== 'D' && !(staged === 'D' && !worktree) && !(await readablePath(root, path)))) {
      hidden++
      blockedIndex ||= !!staged
      continue
    }
    if (staged) stagedObjects.set(path, parts[4] + ':' + parts[7])
    entries.push({ file: path, staged, worktree, conflict: unmerged })
  }
  for (const state of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer']) {
    if (await exists(join(root, '.git', state))) conflict = true
  }
  return {
    head, branch, upstream, ahead, behind, entries, hidden, blockedIndex, conflict, stagedObjects,
    // Fetch changes upstream ahead/behind counts even when the working state is identical.
    revision: createHash('sha256').update(raw.split('\0').filter(value => !value.startsWith('# branch.ab ')).join('\0')).digest('hex')
  }
}

export async function diffText(root: string, entry: Change, side: Side, sanitize: Options['sanitize'], staging = false) {
  if (!entry[side]) throw new StudioError('GIT_STALE')
  const args = ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--ignore-submodules=all']
  const untracked = side === 'worktree' && entry.worktree === '?'
  if (side === 'staged') args.push('--cached')
  if (untracked) args.push('--no-index', '--', '/dev/null')
  else args.push('--')
  args.push(entry.file)
  let text = ''
  try {
    text = staging
      ? await git(root, ['--git-dir=.git', '--work-tree=.', ...args], AbortSignal.timeout(15000), 64 * 1024 * 1024)
      : await command(root, args)
  } catch (e) {
    const error = e as { code?: number; stdout?: string }
    // --no-index reports a difference as exit code 1, with the patch on stdout.
    if (!untracked || error.code !== 1 || typeof error.stdout !== 'string') throw e
    text = error.stdout
  }
  if (!staging && Buffer.byteLength(text) > maxDiff) throw new StudioError('GIT_TOO_LARGE')
  if (containsCredential(text) || sanitize(text) !== text) throw new StudioError('GIT_PROTECTED')
  return text
}

async function fastForward(root: string, status: Awaited<ReturnType<typeof readStatus>>,
  sanitize: Options['sanitize'], verify: () => void) {
  if (status.entries.length || status.hidden) throw new StudioError('GIT_DIRTY')
  if (!status.branch || !status.head || !status.upstream.startsWith('origin/')) throw new StudioError('GIT_NO_UPSTREAM')
  const ref = 'refs/heads/' + status.upstream.slice('origin/'.length)
  await command(root, ['check-ref-format', ref])
  const url = (await command(root, ['config', '--local', '--get', 'remote.origin.url'])).trim()
  if (!/^(https:\/\/github\.com\/|git@github\.com:)/i.test(url)) throw new StudioError('GIT_NO_UPSTREAM')
  let remote: string
  try { remote = githubUrl(url) } catch { throw new StudioError('GIT_NO_UPSTREAM') }
  verify()
  try {
    const refspec = ref + ':refs/remotes/' + status.upstream
    await command(root, ['fetch', '--no-tags', '--no-recurse-submodules', '--no-auto-maintenance', '--', remote, refspec], 45000)
  } catch { throw new StudioError('GIT_FETCH_FAILED') }
  const next = (await command(root, ['rev-parse', '--verify', 'FETCH_HEAD^{commit}'])).trim()
  if (!/^[0-9a-f]{40,64}$/.test(next)) throw new StudioError('GIT_FETCH_FAILED')
  try {
    await command(root, ['merge-base', '--is-ancestor', status.head, next])
  } catch {
    try { await command(root, ['merge-base', '--is-ancestor', next, status.head]); return }
    catch { throw new StudioError('GIT_DIVERGED') }
  }
  const paths = await command(root, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-only', '-z', status.head, next])
  if (paths.split('\0').some(path => path && !isAllowedPath(path))) throw new StudioError('GIT_PROTECTED')
  const fresh = await readStatus(root, sanitize)
  if (fresh.conflict || status.revision !== fresh.revision) throw new StudioError('GIT_STALE')
  verify()
  await command(root, ['merge', '--no-edit', '--ff-only', '--no-autostash', '--no-overwrite-ignore', next])
}

export const activeGitWrites = new Set<string>()

export function registerChanges(app: FastifyInstance, { scope, sanitize, canWrite }: Options) {
  const active = activeGitWrites
  const prefix = '/api/projects/:id/git/'
  async function perform(req: FastifyRequest, operation: 'status' | 'diff' | 'stage' | 'unstage' | 'commit' | 'pull') {
    const { id } = IdParam.parse(req.params)
    const project = () => scope(req).listProjects().find(p => p.id === id)
    const lookup = () => project()?.path
    const current = project()
    const root = current?.path
    const protect = current?.protectLargeFiles !== false
    if (!root) throw new StudioError('NOT_FOUND')
    const verify = () => {
      if (lookup() !== root) throw new StudioError('NOT_FOUND')
      if (!canWrite(root)) throw new StudioError('GIT_READ_ONLY')
    }
    const write = operation !== 'status' && operation !== 'diff'
    if (write) {
      verify()
      if (active.has(root)) throw new StudioError('GIT_BUSY')
      active.add(root)
    }
    try {
      if (!await validRepository(root)) {
        if (operation === 'status') return { repository: false }
        throw new StudioError('GIT_NOT_REPOSITORY')
      }
      const status = await readStatus(root, sanitize)
      if (lookup() !== root) throw new StudioError('NOT_FOUND')
      if (operation === 'status') {
        const { stagedObjects, ...view } = status
        const large = protect && !status.conflict ? await largeEntries(root, status.entries.filter(e => e.staged)) : []
        if (lookup() !== root) throw new StudioError('NOT_FOUND')
        return sanitize({ ...view, repository: true, writable: canWrite(root), large: large.map(e => e.file),
          baselineBranch: current?.baselineBranch ?? null, protectLargeFiles: protect })
      }
      if (operation === 'diff') {
        const params = diffInput.parse(req.query)
        const entry = status.entries.find(item => item.file === params.file)
        if (!entry) throw new StudioError('GIT_PROTECTED')
        const text = await diffText(root, entry, params.side, sanitize)
        if (lookup() !== root) throw new StudioError('NOT_FOUND')
        return { text }
      }
      if (status.conflict) throw new StudioError('GIT_CONFLICT')
      const input = operation === 'commit' ? { action: operation, ...commitInput.parse(req.body) }
        : operation === 'pull' ? { action: operation, ...pullInput.parse(req.body) }
        : { action: operation, ...changeInput.parse(req.body) }
      if (status.revision !== input.revision) throw new StudioError('GIT_STALE')
      if (input.action === 'stage' || input.action === 'unstage') {
        const entry = status.entries.find(item => item.file === input.file)
        if (!entry) throw new StudioError('GIT_PROTECTED')
        if (operation === 'stage') {
          if (protect && entry.worktree !== 'D' && (await lstat(join(root, entry.file))).size > largeFileLimit) {
            verify()
            if (entry.worktree === '?') await excludeFiles(join(root, '.git'), [entry.file])
            return { ok: true, skipped: [entry.file] }
          }
          await diffText(root, entry, 'worktree', sanitize, true)
          verify()
          await command(root, ['add', '--', entry.file])
        } else {
          if (!entry.staged) throw new StudioError('GIT_STALE')
          verify()
          await command(root, status.head ? ['restore', '--staged', '--', entry.file]
            : ['update-index', '--force-remove', '--', entry.file])
        }
      } else if (input.action === 'commit') {
        if (!status.branch || status.blockedIndex) throw new StudioError('GIT_PROTECTED')
        if (sanitize(input.message) !== input.message || containsCredential(input.message)) throw new StudioError('GIT_PROTECTED')
        const staged = status.entries.filter(item => item.staged)
        if (!staged.length) throw new StudioError('GIT_STALE')
        // Inspect the full index independently of the UI, including gitlinks omitted from ordinary status.
        const index = ['diff', '--cached', '--no-color', '--no-renames', '--no-ext-diff',
          '--no-textconv', '--ignore-submodules=none']
        const names = (await command(root, [...index, '--name-only', '-z'])).split('\0').filter(Boolean)
        const checked = new Set(staged.map(entry => entry.file))
        if (names.length !== checked.size || names.some(name => !checked.has(name))) throw new StudioError('GIT_PROTECTED')
        const large = protect ? await largeEntries(root, staged) : []
        const skipped = large.map(entry => entry.file)
        let expected = status
        if (large.length) {
          if ((await readStatus(root, sanitize)).revision !== status.revision) throw new StudioError('GIT_STALE')
          verify()
          await excludeFiles(join(root, '.git'), large.filter(e => e.staged === 'A').map(e => e.file))
          for (let i = 0; i < skipped.length; i += 64) {
            verify()
            const paths = skipped.slice(i, i + 64)
            await command(root, status.head ? ['restore', '--staged', '--', ...paths]
              : ['update-index', '--force-remove', '--', ...paths])
          }
          expected = await readStatus(root, sanitize)
          for (const file of skipped) checked.delete(file)
          if (expected.head !== status.head || expected.branch !== status.branch || expected.conflict || expected.blockedIndex
            || expected.stagedObjects.size !== checked.size
            || [...checked].some(file => expected.stagedObjects.get(file) !== status.stagedObjects.get(file))) {
            throw new StudioError('GIT_STALE')
          }
          if (!checked.size) return { ok: true, skipped, committed: false }
        }
        const patch = await git(root, ['--git-dir=.git', '--work-tree=.', ...index], AbortSignal.timeout(15000), 64 * 1024 * 1024)
        if (containsCredential(patch) || sanitize(patch) !== patch) throw new StudioError('GIT_PROTECTED')
        const fresh = await readStatus(root, sanitize)
        if (expected.revision !== fresh.revision || fresh.conflict) throw new StudioError('GIT_STALE')
        verify()
        await command(root, [...authorArgs(req.user.name), 'commit', '--no-gpg-sign', '--no-status', '-m', input.message])
        if (skipped.length) return { ok: true, skipped, committed: true }
      } else {
        await fastForward(root, status, sanitize, verify)
      }
      return { ok: true }
    } catch (error) {
      if (error instanceof StudioError || error instanceof z.ZodError) throw error
      if ((error as { code?: string }).code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw new StudioError('GIT_TOO_LARGE')
      throw new StudioError('GIT_OPERATION_FAILED')
    } finally {
      if (write) active.delete(root)
    }
  }

  for (const action of ['status', 'diff'] as const) app.get(prefix + action, req => perform(req, action))
  for (const action of ['stage', 'unstage', 'commit', 'pull'] as const) app.post(prefix + action, req => perform(req, action))
}

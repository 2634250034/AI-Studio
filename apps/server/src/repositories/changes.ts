import { createHash } from 'node:crypto'
import { lstat, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { IdParam, StudioError, type Store } from '@studio/shared'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { containsCredential, isAllowedPath, readablePath } from './files'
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

async function validRepository(root: string) {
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

async function readStatus(root: string, sanitize: Options['sanitize']) {
  const raw = await command(root, ['status', '--porcelain=v2', '-z', '--branch', '--no-renames',
    '--untracked-files=all', '--ignore-submodules=all'])
  const entries: Change[] = []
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
    entries.push({ file: path, staged, worktree, conflict: unmerged })
  }
  for (const state of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer']) {
    if (await exists(join(root, '.git', state))) conflict = true
  }
  return {
    head, branch, upstream, ahead, behind, entries, hidden, blockedIndex, conflict,
    // Fetch changes upstream ahead/behind counts even when the working state is identical.
    revision: createHash('sha256').update(raw.split('\0').filter(value => !value.startsWith('# branch.ab ')).join('\0')).digest('hex')
  }
}

async function diffText(root: string, entry: Change, side: Side, sanitize: Options['sanitize']) {
  if (!entry[side]) throw new StudioError('GIT_STALE')
  const args = ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--ignore-submodules=all']
  const untracked = side === 'worktree' && entry.worktree === '?'
  if (side === 'staged') args.push('--cached')
  if (untracked) args.push('--no-index', '--', '/dev/null')
  else args.push('--')
  args.push(entry.file)
  let text = ''
  try {
    text = await command(root, args)
  } catch (e) {
    const error = e as { code?: number; stdout?: string }
    // --no-index reports a difference as exit code 1, with the patch on stdout.
    if (!untracked || error.code !== 1 || typeof error.stdout !== 'string') throw e
    text = error.stdout
  }
  if (Buffer.byteLength(text) > maxDiff) throw new StudioError('GIT_TOO_LARGE')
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

export function registerChanges(app: FastifyInstance, { scope, sanitize, canWrite }: Options) {
  const active = new Set<string>()
  const prefix = '/api/projects/:id/git/'
  async function perform(req: FastifyRequest, operation: 'status' | 'diff' | 'stage' | 'unstage' | 'commit' | 'pull') {
    const { id } = IdParam.parse(req.params)
    const lookup = () => scope(req).listProjects().find(p => p.id === id)?.path
    const root = lookup()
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
      if (operation === 'status') return sanitize({ ...status, repository: true, writable: canWrite(root) })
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
          await diffText(root, entry, 'worktree', sanitize)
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
        const patch = await command(root, index)
        if (containsCredential(patch) || sanitize(patch) !== patch) throw new StudioError('GIT_PROTECTED')
        const fresh = await readStatus(root, sanitize)
        if (status.revision !== fresh.revision || fresh.conflict) throw new StudioError('GIT_STALE')
        verify()
        const author = req.user.name.replace(/[<>\x00-\x1f\x7f]/g, '').trim().slice(0, 80) || 'AI Studio'
        await command(root, ['-c', 'user.name=' + author, '-c', 'user.email=noreply@studio.invalid',
          'commit', '--no-gpg-sign', '--no-status', '-m', input.message])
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

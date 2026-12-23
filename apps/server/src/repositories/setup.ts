import { constants } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, realpath, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { largeFileLimit, StudioError, type ProjectOptions } from '@studio/shared'
import { containsCredential, isAllowedPath, readablePath } from './files'
import { git } from './git'

type Sanitize = <T>(value: T) => T
export function authorArgs(name: string) {
  const author = name.replace(/[<>\x00-\x1f\x7f]/g, '').trim().slice(0, 80) || 'AI Studio'
  return ['-c', 'user.name=' + author, '-c', 'user.email=noreply@studio.invalid']
}

export async function validateBranch(root: string, branch: string | null, signal: AbortSignal) {
  if (!branch) return
  if (branch.startsWith('-') || branch.startsWith('refs/') || branch === 'HEAD' || branch.includes('\0')) {
    throw new StudioError('INVALID_BRANCH')
  }
  try {
    const result = await git(root, ['check-ref-format', '--branch', branch], signal)
    if (result.trim() !== branch) throw new Error()
  } catch { throw new StudioError('INVALID_BRANCH') }
}

// Local, literal excludes only. Never change a project's shared .gitignore.
export async function excludeFiles(gitDir: string, paths: string[]) {
  if (!paths.length) return
  const info = join(gitDir, 'info')
  await mkdir(info, { mode: 0o700 }).catch(error => {
    if (error.code !== 'EEXIST') throw error
  })
  if (await realpath(info) !== info) throw new StudioError('GIT_UNSAFE_REPO')
  const file = await open(join(info, 'exclude'), constants.O_RDWR | constants.O_CREAT |
    constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600)
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 2 * 1024 * 1024) throw new StudioError('GIT_UNSAFE_REPO')
    const known = new Set((await file.readFile('utf8')).split('\n'))
    const lines = paths.map(path => '/' + path.replace(/[?*\[\]]/g, '\\$&')).filter(line => !known.has(line))
    if (lines.length) await file.appendFile('\n' + lines.join('\n') + '\n')
  } finally { await file.close() }
}

function marker(root: string) {
  return lstat(join(root, '.git')).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null
    throw error
  })
}

async function safeToCommit(root: string, path: string, sanitize: Sanitize, trusted = false) {
  const handle = await open(join(root, path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 50 * 1024 * 1024) throw new StudioError('GIT_TOO_LARGE')
    const content = await handle.readFile('utf8')
    return trusted || (!containsCredential(content) && sanitize(content) === content)
  } finally { await handle.close() }
}

export async function initializeRepository(root: string, options: ProjectOptions, name: string,
  sanitize: Sanitize, signal: AbortSignal) {
  if (options.baselineBranch && (sanitize(options.baselineBranch) !== options.baselineBranch ||
    containsCredential(options.baselineBranch))) throw new StudioError('INVALID_BRANCH')
  await validateBranch(root, options.baselineBranch, signal)
  if (!options.initializeGit || await marker(root)) return options
  const branch = options.baselineBranch ?? 'main'
  const staging = await mkdtemp(join(root, '.studio-initial-'))
  const gitDir = join(staging, '.git')
  const run = (...args: string[]) => git(root, ['--git-dir=' + gitDir, '--work-tree=.', ...args], signal)
  try {
    // Prepare metadata in isolation so failed imports cannot leave an index in the target.
    await git(staging, ['init', '--quiet', '--template=', '-b', branch], signal)
    const files = (await run('ls-files', '--others', '--exclude-standard', '-z')).split('\0')
    const include: string[] = []
    const large: string[] = []
    for (const path of files) {
      signal.throwIfAborted()
      if (!isAllowedPath(path, options.trusted) || path.includes('\uFFFD') || (!options.trusted && containsCredential(path)) ||
        sanitize(path) !== path || !await readablePath(root, path)) continue
      if (options.protectLargeFiles && (await lstat(join(root, path))).size > largeFileLimit) {
        large.push(path)
      } else if (await safeToCommit(root, path, sanitize, options.trusted)) include.push(path)
    }
    await excludeFiles(gitDir, large)
    for (let i = 0; i < include.length; i += 64) await run('add', '--', ...include.slice(i, i + 64))
    if (include.length) {
      await run(...authorArgs(name), 'commit', '--quiet', '--no-gpg-sign', '--no-status', '-m', 'Initial commit')
    }
    signal.throwIfAborted()
    if (await marker(root) || await realpath(root) !== root) throw new StudioError('GIT_STALE')
    await rename(gitDir, join(root, '.git'))
    return { ...options, baselineBranch: branch }
  } catch (error) {
    if (error instanceof StudioError) throw error
    throw new StudioError('GIT_INIT_FAILED')
  } finally { await rm(staging, { recursive: true, force: true }) }
}

import { execFile } from 'node:child_process'
import { lstat, realpath, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import { StudioError } from '@studio/shared'

const run = promisify(execFile)

export function githubUrl(input: string) {
  const parsed = /^(?:https:\/\/github\.com\/|git@github\.com:)?([a-z\d](?:[a-z\d-]{0,37}[a-z\d])?)\/([a-z0-9._-]{1,104})\/?$/i.exec(input.trim())
  if (!parsed) throw new StudioError('INVALID_GITHUB_URL')
  const [, owner, repository] = parsed
  const name = repository.replace(/\.git$/i, '')
  if (!name || name.length > 100 || /^\.+$/.test(name)) throw new StudioError('INVALID_GITHUB_URL')
  return 'https://github.com/' + owner + '/' + name + '.git'
}

export async function git(cwd: string, args: string[], signal: AbortSignal, maxBuffer = 2 * 1024 * 1024, githubToken?: string) {
  // Do not inherit shell credentials, local credential helpers, URL rewrites, Git hooks or askpass.
  const { stdout } = await run('git', [
    '--no-pager', '--no-replace-objects', '--literal-pathspecs',
    '-c', 'credential.helper=', '-c', 'core.hooksPath=/dev/null',
    '-c', 'core.fsmonitor=false', '-c', 'core.symlinks=false', '-c', 'core.quotePath=false',
    '-c', 'commit.gpgSign=false', '-c', 'submodule.recurse=false', '-c', 'gc.auto=0',
    '-c', 'fetch.fsckObjects=true', '-c', 'core.protectHFS=true', '-c', 'core.protectNTFS=true',
    '-c', 'http.followRedirects=false', '-c', 'protocol.allow=never',
    '-c', 'protocol.https.allow=always', ...args
  ], {
    cwd, signal, maxBuffer,
    env: {
      PATH: '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin', HOME: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      ...(githubToken && {
        GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.https://github.com/.extraHeader',
        GIT_CONFIG_VALUE_0: 'Authorization: Basic ' + Buffer.from('x-access-token:' + githubToken).toString('base64')
      }),
      GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C'
    }
  })
  return stdout
}

export async function cloneGithub(url: string, directory: string, signal: AbortSignal, branch?: string | null, token?: string) {
  const remote = githubUrl(url)
  try {
    await git(directory, ['clone', '--quiet', '--single-branch', '--no-tags', '--no-recurse-submodules',
      '--template=', ...(branch ? ['--branch', branch] : []), '--', remote, '.'], signal, undefined, token)
    if (branch) await git(directory, ['--git-dir=.git', 'symbolic-ref', '--quiet', 'HEAD'], signal)
  } catch {
    throw new StudioError(signal.aborted ? 'IMPORT_TIMEOUT' : 'GITHUB_CLONE_FAILED')
  }
}

const commit = z.object({
  hash: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
  author: z.string(),
  time: z.iso.datetime({ offset: true }),
  subject: z.string()
})

export async function commitHistory(directory: string, offset: number, limit: number) {
  const current = await realpath(directory).catch(() => null)
  if (current !== directory || !(await stat(directory).catch(() => null))?.isDirectory()) {
    throw new StudioError('GIT_HISTORY_FAILED')
  }
  const marker = await lstat(join(directory, '.git')).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null
    throw new StudioError('GIT_HISTORY_FAILED')
  })
  const items: z.infer<typeof commit>[] = []
  if (!marker || !(marker.isDirectory() || marker.isFile())) return { items, nextOffset: null, repository: false }
  // Explicit metadata path prevents discovering the server's parent repository for ordinary uploads.
  const read = (...args: string[]) => git(directory, ['--git-dir=.git', ...args], AbortSignal.timeout(6000))
  try {
    const head = await read('rev-parse', '--verify', '--quiet', 'HEAD').catch(error => {
      if (error.code === 1) return ''
      throw error
    })
    if (head.trim()) {
      const data = await read('log', '--no-show-signature', '--no-decorate', '--no-color',
        '--format=%H%x00%an%x00%aI%x00%s', '-z', '--skip=' + offset, '-n', String(limit + 1), 'HEAD', '--')
      const fields = data.split('\0')
      for (let i = 0; i < fields.length - 1; i += 4) {
        items.push(commit.parse({
          hash: fields[i], author: fields[i + 1].slice(0, 120),
          time: fields[i + 2], subject: fields[i + 3].slice(0, 500)
        }))
      }
    }
  } catch {
    throw new StudioError('GIT_HISTORY_FAILED')
  }
  return { items: items.slice(0, limit), nextOffset: items.length > limit ? offset + limit : null, repository: true }
}

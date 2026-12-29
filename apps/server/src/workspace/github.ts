import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { largeFileLimit, StudioError } from '@studio/shared'
import { activeGitWrites, diffText, largeEntries, readStatus, validRepository } from '../repositories/changes'
import { containsCredential, isAllowedPath } from '../repositories/files'
import { githubUrl, git } from '../repositories/git'
import { authorArgs } from '../repositories/setup'
import { githubClient, type GitHubAppConfig } from '../repositories/githubApp'
import { filePath, type Workspace } from './edits'

const branch = z.string().regex(/^studio\/[a-z0-9][a-z0-9-]{0,63}$/)
const commit = z.string().regex(/^[a-f0-9]{40}$/)
const title = z.string().trim().min(1).max(120).refine(t => !/[\r\n\0]/.test(t))
export const branchInput = z.strictObject({ branch })
export const commitInput = z.strictObject({ message: title, files: z.array(filePath).min(1).max(50) })
export const baselineInput = z.strictObject({ message: title, files: z.array(filePath).min(1).max(50) })
export const baselineOutput = z.strictObject({ repository: z.string(), base: z.string(), commit, initialized: z.literal(true) })
export const publishInput = z.strictObject({
  repository: z.string(), branch, base: z.string(), commit, title, description: z.string().max(6000)
})
export const gitOutput = z.strictObject({ repository: z.string(), base: z.string(), branch, commit })
export const publishOutput = gitOutput.extend({ number: z.int(), url: z.url() })

export function githubWorkspace(workspace: Workspace, app: GitHubAppConfig, binding: GitHubAppConfig['projects'][string]) {
  const { root, sanitize } = workspace
  const { repository, baseBranch: base } = binding
  function safe(text: string) {
    if (containsCredential(text) || sanitize(text) !== text) throw new StudioError('GIT_PROTECTED')
  }
  async function locked<T>(signal: AbortSignal, action: (run: (args: string[], token?: string) => Promise<string>) => Promise<T>) {
    if (activeGitWrites.has(root)) throw new StudioError('GIT_BUSY')
    activeGitWrites.add(root)
    try {
      if (!await validRepository(root)) throw new StudioError('GIT_NOT_REPOSITORY')
      const run = (args: string[], token?: string) => {
        workspace.verify()
        signal.throwIfAborted()
        return git(root, ['--git-dir=.git', '--work-tree=.', ...args], signal, 8 * 1024 * 1024, token)
          .catch(() => { throw new StudioError('GIT_OPERATION_FAILED') })
      }
      const origin = (await run(['config', '--local', '--get', 'remote.origin.url'])).trim()
      if (githubUrl(origin).toLowerCase() !== githubUrl(repository).toLowerCase()) throw new StudioError('GITHUB_REPOSITORY_MISMATCH')
      return await action(run)
    } finally { activeGitWrites.delete(root) }
  }
  return {
    initBaseline(input: z.infer<typeof baselineInput>, signal: AbortSignal) {
      return locked(signal, async run => {
        safe(input.message)
        const files = [...new Set(input.files)]
        const status = await readStatus(root, sanitize)
        if (status.head || status.branch !== base || status.conflict || status.blockedIndex || status.stagedObjects.size) {
          throw new StudioError('GIT_PROTECTED')
        }
        for (const file of files) {
          if (!isAllowedPath(file)) throw new StudioError('GIT_PROTECTED')
          const entry = status.entries.find(change => change.file === file && change.worktree)
          if (!entry) throw new StudioError('GIT_PROTECTED')
          if (entry.worktree !== 'D' && (await lstat(join(root, file))).size > largeFileLimit) throw new StudioError('GIT_TOO_LARGE')
          await diffText(root, entry, 'worktree', sanitize, true)
        }
        const client = githubClient(app, repository, signal)
        const token = await client.installToken()
        const remoteBase = await client.baseHeadOptional(base, token)
        if (remoteBase !== null) throw new StudioError('GIT_STALE')
        try {
          await run(['add', '--', ...files])
          const staged = await readStatus(root, sanitize)
          if (staged.head || staged.branch !== base || staged.blockedIndex ||
              files.length !== staged.stagedObjects.size || files.some(file => !staged.stagedObjects.has(file))) {
            throw new StudioError('GIT_STALE')
          }
          if ((await largeEntries(root, staged.entries.filter(entry => entry.staged))).length) throw new StudioError('GIT_TOO_LARGE')
          safe(await run(['diff', '--cached', '--no-ext-diff', '--no-textconv', '--binary']))
          if ((await readStatus(root, sanitize)).revision !== staged.revision) throw new StudioError('GIT_STALE')
          await run([...authorArgs('AI Studio'), 'commit', '--no-gpg-sign', '--no-status', '-m', input.message])
        } catch (error) {
          const current = await readStatus(root, sanitize)
          if (!current.head && current.branch === base) {
            await run(['restore', '--staged', '--', ...files]).catch(() => {})
          }
          throw error
        }
        const initialCommit = (await run(['rev-parse', 'HEAD'])).trim()
        await run(['push', '--no-verify', '--no-follow-tags', '--recurse-submodules=no', '--signed=false', '--porcelain', githubUrl(repository), initialCommit + ':refs/heads/' + base], token)
        return { repository, base, commit: initialCommit, initialized: true as const }
      })
    },
    branch(input: z.infer<typeof branchInput>, signal: AbortSignal) {
      return locked(signal, async run => {
        const status = await readStatus(root, sanitize)
        if (!status.head || status.branch !== base || status.conflict || status.blockedIndex || status.stagedObjects.size) {
          throw new StudioError('GIT_PROTECTED')
        }
        await run(['switch', '-c', input.branch, status.head])
        return { repository, base, branch: input.branch, commit: status.head }
      })
    },
    commit(input: z.infer<typeof commitInput>, signal: AbortSignal) {
      return locked(signal, async run => {
        safe(input.message)
        const files = [...new Set(input.files)]
        const status = await readStatus(root, sanitize)
        const task = branch.safeParse(status.branch)
        if (!task.success || !status.head || status.conflict || status.blockedIndex || status.stagedObjects.size) {
          throw new StudioError('GIT_PROTECTED')
        }
        for (const file of files) {
          const entry = status.entries.find(change => change.file === file && change.worktree)
          if (!entry) throw new StudioError('GIT_PROTECTED')
          if (entry.worktree !== 'D' && (await lstat(join(root, file))).size > largeFileLimit) throw new StudioError('GIT_TOO_LARGE')
          await diffText(root, entry, 'worktree', sanitize, true)
        }
        try {
          await run(['add', '--', ...files])
          const staged = await readStatus(root, sanitize)
          if (staged.head !== status.head || staged.branch !== status.branch || staged.blockedIndex ||
              files.length !== staged.stagedObjects.size || files.some(file => !staged.stagedObjects.has(file))) {
            throw new StudioError('GIT_STALE')
          }
          if ((await largeEntries(root, staged.entries.filter(entry => entry.staged))).length) throw new StudioError('GIT_TOO_LARGE')
          safe(await run(['diff', '--cached', '--no-ext-diff', '--no-textconv', '--binary']))
          if ((await readStatus(root, sanitize)).revision !== staged.revision) throw new StudioError('GIT_STALE')
          await run([...authorArgs('AI Studio'), 'commit', '--no-gpg-sign', '--no-status', '-m', input.message])
        } catch (error) {
          // The index was empty before staging. Leave unrelated paths untouched.
          const current = await readStatus(root, sanitize)
          if (current.head === status.head && current.branch === status.branch) {
            await run(['restore', '--staged', '--', ...files]).catch(() => {})
          }
          throw error
        }
        return { repository, base, branch: task.data, commit: (await run(['rev-parse', 'HEAD'])).trim() }
      })
    },
    publish(input: z.infer<typeof publishInput>, signal: AbortSignal) {
      return locked(signal, async run => {
        if (input.repository !== repository || input.base !== base) throw new StudioError('GITHUB_REPOSITORY_MISMATCH')
        safe(input.title)
        safe(input.description)
        const localRef = 'refs/heads/' + input.branch
        if ((await run(['rev-parse', '--verify', localRef])).trim() !== input.commit) throw new StudioError('GIT_STALE')
        const client = githubClient(app, repository, signal)
        const token = await client.installToken()
        const baseCommit = await client.baseHead(base, token)
        if (baseCommit === input.commit) throw new StudioError('GIT_STALE')
        await run(['merge-base', '--is-ancestor', baseCommit, input.commit])
        const range = baseCommit + '..' + input.commit
        for (const file of (await run(['log', '--format=', '--name-only', '--no-renames', '-z', range])).split('\0').filter(Boolean)) {
          if (!isAllowedPath(file)) throw new StudioError('GIT_PROTECTED')
        }
        safe(await run(['log', '--format=%B', '--no-ext-diff', '--no-textconv', '--binary', '-p', '--full-history', '-m', range]))
        await run(['push', '--no-verify', '--no-follow-tags', '--recurse-submodules=no', '--signed=false', '--porcelain', githubUrl(repository), input.commit + ':' + localRef], token)
        const pr = await client.openPull(input, token)
        return { repository, base, branch: input.branch, commit: input.commit, ...pr }
      })
    }
  }
}

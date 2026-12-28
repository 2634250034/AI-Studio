import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { join } from 'node:path'
import multipart from '@fastify/multipart'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { IdParam, projectOptions, StudioError, type ProjectOptions, type Store } from '@studio/shared'
import { z } from 'zod'
import type { githubCredentials } from './githubCredentials'
import { cloneGithub, commitHistory, git, githubUrl } from './git'
import { initializeRepository, validateBranch } from './setup'
import { projectName, upload, uploadLimits } from './upload'

interface Options {
  scope(req: FastifyRequest): Store
  sanitize<T>(value: T): T
  preview: boolean
  root: string
  githubImport?: ReturnType<typeof githubCredentials>['authorizeImport']
  githubLink?: ReturnType<typeof githubCredentials>['linkExisting']
  githubCreateRepo?: ReturnType<typeof githubCredentials>['createRepository']
}

const cloneInput = projectOptions.extend({ name: projectName, url: z.string().trim().max(256) })
const repoName = z.string().trim().min(1).max(100).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/)
const blankInput = projectOptions.extend({
  name: projectName,
  github: z.discriminatedUnion('mode', [
    z.strictObject({
      mode: z.literal('existing'),
      repository: z.string().max(150),
      installationId: z.string().regex(/^\d{1,20}$/)
    }),
    z.strictObject({
      mode: z.literal('create'),
      repoName,
      private: z.boolean().default(true),
      description: z.string().trim().max(350).optional()
    })
  ]).optional()
})
const page = z.strictObject({
  offset: z.coerce.number().int().nonnegative().max(1_000_000).default(0),
  limit: z.coerce.number().int().min(1).max(50).default(10)
})

export function registerRepositories(app: FastifyInstance, { scope, sanitize, preview, root, githubImport, githubLink, githubCreateRepo }: Options) {
  const importInput = projectOptions.extend({ name: projectName, repository: z.string().max(150),
    installationId: z.string().regex(/^\d{1,20}$/) })
  const shutdown = new AbortController()
  let active = 0
  app.addHook('preClose', async () => shutdown.abort())

  async function create(
    req: FastifyRequest, prepare: (directory: string, signal: AbortSignal) => Promise<{ name: string; options: ProjectOptions; onCreated?: (id: string) => void }>
  ) {
    const store = scope(req)
    if (active >= 2) throw new StudioError('IMPORT_BUSY')
    active++
    const aborted = new AbortController()
    const cancel = () => aborted.abort()
    req.raw.once('aborted', cancel)
    const signal = AbortSignal.any([shutdown.signal, aborted.signal, AbortSignal.timeout(120_000)])
    let directory: string | undefined
    try {
      await mkdir(root, { recursive: true, mode: 0o700 })
      directory = await mkdtemp(join(await realpath(root), 'project-'))
      const { name, options, onCreated } = await prepare(directory, signal)
      const prepared = await initializeRepository(directory, options, req.user?.name ?? 'AI Studio', sanitize, signal)
      signal.throwIfAborted()
      const project = store.addProject(name, directory, prepared)
      directory = undefined
      onCreated?.(project.id)
      return { ...project, path: '' }
    } catch (error) {
      if (signal.aborted) throw new StudioError('IMPORT_TIMEOUT')
      if (error instanceof StudioError) throw error
      throw new StudioError('IMPORT_FAILED')
    } finally {
      active--
      req.raw.off('aborted', cancel)
      if (directory) await rm(directory, { recursive: true, force: true })
    }
  }

  app.post('/api/projects/clone', async (req, reply) => {
    if (preview) throw new StudioError('PREVIEW_CLONE_DISABLED')
    const { name, url, ...options } = cloneInput.parse(req.body)
    const result = await create(req, async (directory, signal) => {
      if (options.baselineBranch && sanitize(options.baselineBranch) !== options.baselineBranch) throw new StudioError('INVALID_BRANCH')
      await validateBranch(directory, options.baselineBranch, signal)
      await cloneGithub(url, directory, signal, options.baselineBranch)
      return { name, options: { ...options, initializeGit: false } }
    })
    return reply.code(201).send({ ...result, path: githubUrl(url).slice('https://github.com/'.length, -4) })
  })

  app.post('/api/projects/blank', async (req, reply) => {
    if (preview || !req.user.admin) throw new StudioError('FORBIDDEN')
    const { name, github: link, ...options } = blankInput.parse(req.body)
    const store = scope(req)
    if (options.defaultBotId && !store.bots.assignable().some(b => b.id === options.defaultBotId)) {
      throw new StudioError('BOT_UNAVAILABLE')
    }
    const result = await create(req, async (directory, signal) => {
      if (!link) {
        // Pure local blank project: do not create .git or git config unless explicitly requested.
        if (options.initializeGit && options.baselineBranch) {
          if (sanitize(options.baselineBranch) !== options.baselineBranch) throw new StudioError('INVALID_BRANCH')
          await validateBranch(directory, options.baselineBranch, signal)
        }
        return { name, options: { ...options, baselineBranch: options.initializeGit ? options.baselineBranch : null } }
      }
      if (!githubLink || !githubCreateRepo) throw new StudioError('LOGIN_NOT_CONFIGURED')
      const linked = link.mode === 'existing'
        ? await githubLink(req, link.repository, link.installationId, signal)
        : await githubCreateRepo(req, { name: link.repoName, private: link.private, description: link.description }, signal)
      const baselineBranch = options.baselineBranch ?? linked.baseBranch
      if (sanitize(baselineBranch) !== baselineBranch) throw new StudioError('INVALID_BRANCH')
      await validateBranch(directory, baselineBranch, signal)
      await git(directory, ['init', '--quiet', '--template=', '-b', baselineBranch], signal)
      await git(directory, ['remote', 'add', 'origin', githubUrl(linked.repository)], signal)
      return {
        name,
        options: { ...options, initializeGit: false, baselineBranch },
        onCreated: id => linked.bind(id, baselineBranch)
      }
    })
    return reply.code(201).send(result)
  })

  app.post('/api/projects/github-import', async (req, reply) => {
    if (preview || !githubImport || !req.user.admin) throw new StudioError('FORBIDDEN')
    const { name, repository, installationId, ...options } = importInput.parse(req.body)
    const result = await create(req, async (directory, signal) => {
      const authorized = await githubImport(req, repository, installationId, signal)
      const baselineBranch = options.baselineBranch ?? authorized.baseBranch
      if (sanitize(baselineBranch) !== baselineBranch) throw new StudioError('INVALID_BRANCH')
      await validateBranch(directory, baselineBranch, signal)
      await cloneGithub(authorized.repository, directory, signal, baselineBranch, authorized.token)
      return { name, options: { ...options, initializeGit: false, baselineBranch }, onCreated: id => authorized.bind(id, baselineBranch) }
    })
    return reply.code(201).send(result)
  })

  app.register(async instance => {
    await instance.register(multipart, { limits: uploadLimits })
    instance.post('/api/projects/upload', async (req, reply) => {
      const result = await create(req, (directory, signal) => upload(req, directory, signal))
      return reply.code(201).send(result)
    })
  })

  app.get('/api/projects/:id/commits', async req => {
    const { id } = IdParam.parse(req.params)
    const { limit, offset } = page.parse(req.query)
    const permitted = () => scope(req).listProjects().find(project => project.id === id)?.path
    const directory = permitted()
    if (!directory) throw new StudioError('NOT_FOUND')
    const history = await commitHistory(directory, offset, limit)
    if (permitted() !== directory) throw new StudioError('NOT_FOUND')
    return sanitize(history)
  })
}

import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { join } from 'node:path'
import multipart from '@fastify/multipart'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { IdParam, StudioError, type Store } from '@studio/shared'
import { z } from 'zod'
import { cloneGithub, commitHistory, githubUrl } from './git'
import { projectName, upload, uploadLimits } from './upload'

interface Options {
  scope(req: FastifyRequest): Store
  sanitize<T>(value: T): T
  preview: boolean
  root: string
}

const cloneInput = z.strictObject({ name: projectName, url: z.string().trim().max(256) })
const page = z.strictObject({
  offset: z.coerce.number().int().nonnegative().max(1_000_000).default(0),
  limit: z.coerce.number().int().min(1).max(50).default(10)
})

export function registerRepositories(app: FastifyInstance, { scope, sanitize, preview, root }: Options) {
  const shutdown = new AbortController()
  let active = 0
  app.addHook('preClose', async () => shutdown.abort())

  async function create(
    req: FastifyRequest, prepare: (directory: string, signal: AbortSignal) => Promise<string>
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
      const name = await prepare(directory, signal)
      signal.throwIfAborted()
      const project = store.addProject(name, directory)
      directory = undefined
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
    const { name, url } = cloneInput.parse(req.body)
    const result = await create(req, async (directory, signal) => {
      await cloneGithub(url, directory, signal)
      return name
    })
    return reply.code(201).send({ ...result, path: githubUrl(url).slice('https://github.com/'.length, -4) })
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

import { access, constants, realpath, stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { executionMode, IdParam, projectOptions, ProjectStatusSchema, StudioError, TaskChanges, TaskInput, type Store } from '@studio/shared'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { initializeRepository } from './repositories/setup'

const project = projectOptions.extend({
  name: z.string().trim().min(1).max(120),
  path: z.string().trim().min(1).max(4096),
})
const binding = z.strictObject({ projectId: z.uuid() })
const taskParam = IdParam.extend({ taskId: z.uuid() })
const projectUpdate = z.strictObject({ status: ProjectStatusSchema })

async function localDirectory(path: string) {
  if (!isAbsolute(path) || path.startsWith('//') || path.startsWith('\\\\')) {
    throw new StudioError('INVALID_PROJECT_PATH')
  }
  try {
    const canonical = await realpath(path)
    if (!(await stat(canonical)).isDirectory()) throw new Error()
    await access(canonical, constants.R_OK | constants.X_OK)
    return canonical
  } catch {
    throw new StudioError('INVALID_PROJECT_PATH')
  }
}

const stageParam = IdParam.extend({ index: z.coerce.number().int().min(0).max(4) })
const schedule = z.strictObject({ start: z.iso.date(), end: z.iso.date() })
const grant = z.strictObject({ userId: z.string().min(1), enabled: z.boolean() })

export function registerProjects(app: FastifyInstance, scope: (req: FastifyRequest) => Store, restricted = false, sanitize: <T>(v: T) => T = v => v, preview = false) {
  app.put('/api/projects/:id/execution', async req => {
    if (!req.user.admin || restricted || preview) throw new StudioError('FORBIDDEN')
    const { id } = IdParam.parse(req.params)
    const { mode } = z.strictObject({ mode: executionMode }).parse(req.body)
    scope(req).setExecutionMode(id, mode)
    return { ok: true }
  })
  app.get('/api/projects', async req => scope(req).listProjects()
    .map(project => req.user.admin ? project : { ...project, path: '' }))
  app.get('/api/projects/overview', async req => scope(req).progress.overview()
    .map(project => req.user.admin ? project : { ...project, path: '' }))
  app.get('/api/projects/:id/access', async req => {
    const repo = scope(req).collaboration
    const details = repo.access(IdParam.parse(req.params).id)
    return { ...details, candidates: details.canManage ? repo.users().filter(user => !user.admin) : [] }
  })
  app.put('/api/projects/:id/members', async req => {
    const { userId, enabled } = grant.parse(req.body)
    const { id } = IdParam.parse(req.params)
    const repo = scope(req).collaboration
    repo.setMember(id, userId, enabled)
    return repo.access(id)
  })
  app.patch('/api/projects/:id/stages/:index', async req => {
    const { id, index } = stageParam.parse(req.params)
    const { start, end } = schedule.parse(req.body)
    const repo = scope(req).collaboration
    repo.schedule(id, index, start, end)
    return repo.access(id)
  })
  app.post('/api/projects/:id/stages/:index/complete', async req => {
    const { id, index } = stageParam.parse(req.params)
    const repo = scope(req).collaboration
    repo.complete(id, index)
    return repo.access(id)
  })
  app.patch('/api/projects/:id', async req => {
    const { id } = IdParam.parse(req.params)
    const updated = scope(req).progress.setStatus(id, projectUpdate.parse(req.body).status)
    return req.user.admin ? updated : { ...updated, path: '' }
  })
  app.get('/api/projects/:id/tasks', async req => scope(req).progress.listTasks(IdParam.parse(req.params).id))
  app.post('/api/projects/:id/tasks', async (req, reply) => {
    const { id } = IdParam.parse(req.params)
    return reply.code(201).send(scope(req).progress.addTask(id, TaskInput.parse(req.body).title))
  })
  app.patch('/api/projects/:id/tasks/:taskId', async req => {
    const { id, taskId } = taskParam.parse(req.params)
    return scope(req).progress.updateTask(id, taskId, TaskChanges.parse(req.body))
  })
  app.delete('/api/projects/:id/tasks/:taskId', async req => {
    const { id, taskId } = taskParam.parse(req.params)
    scope(req).progress.deleteTask(id, taskId)
    return { ok: true }
  })
  app.post('/api/projects', async (req, reply) => {
    if (restricted || !req.user.admin) throw new StudioError('FORBIDDEN')
    const { name, path, ...options } = project.parse(req.body)
    const directory = await localDirectory(path)
    const store = scope(req)
    if (store.listProjects().some(p => p.path === directory)) throw new StudioError('PROJECT_EXISTS')
    if (sanitize(directory) !== directory) throw new StudioError('INVALID_PROJECT_PATH')
    if (options.defaultBotId && !store.bots.assignable().some(b => b.id === options.defaultBotId)) {
      throw new StudioError('BOT_UNAVAILABLE')
    }
    const prepared = await initializeRepository(directory, options, req.user.name, sanitize, AbortSignal.timeout(120_000))
    return reply.code(201).send(store.addProject(name, directory, prepared))
  })
  app.put('/api/conversations/:id/project', async req => {
    const { id } = IdParam.parse(req.params)
    const { projectId } = binding.parse(req.body)
    scope(req).bindProject(id, projectId)
    return { mode: 'project', projectId }
  })
}

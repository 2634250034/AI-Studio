import { access, constants, realpath, stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { IdParam, ProjectStatusSchema, StudioError, TaskChanges, TaskInput, type Store } from '@studio/shared'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'

const project = z.strictObject({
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

export function registerProjects(app: FastifyInstance, store: Store) {
  const { progress } = store
  app.get('/api/projects', async () => store.listProjects())
  app.get('/api/projects/overview', async () => progress.overview())
  app.patch('/api/projects/:id', async req => {
    const { id } = IdParam.parse(req.params)
    return progress.setStatus(id, projectUpdate.parse(req.body).status)
  })
  app.get('/api/projects/:id/tasks', async req => progress.listTasks(IdParam.parse(req.params).id))
  app.post('/api/projects/:id/tasks', async (req, reply) => {
    const { id } = IdParam.parse(req.params)
    return reply.code(201).send(progress.addTask(id, TaskInput.parse(req.body).title))
  })
  app.patch('/api/projects/:id/tasks/:taskId', async req => {
    const { id, taskId } = taskParam.parse(req.params)
    return progress.updateTask(id, taskId, TaskChanges.parse(req.body))
  })
  app.delete('/api/projects/:id/tasks/:taskId', async req => {
    const { id, taskId } = taskParam.parse(req.params)
    progress.deleteTask(id, taskId)
    return { ok: true }
  })
  app.post('/api/projects', async (req, reply) => {
    const { name, path } = project.parse(req.body)
    return reply.code(201).send(store.addProject(name, await localDirectory(path)))
  })
  app.put('/api/conversations/:id/project', async req => {
    const { id } = IdParam.parse(req.params)
    const { projectId } = binding.parse(req.body)
    store.bindProject(id, projectId)
    return { mode: 'project', projectId }
  })
}

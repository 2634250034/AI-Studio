import { access, constants, realpath, stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { IdParam, StudioError, type Store } from '@studio/shared'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'

const project = z.strictObject({
  name: z.string().trim().min(1).max(120),
  path: z.string().trim().min(1).max(4096),
})
const binding = z.strictObject({ projectId: z.uuid() })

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
  app.get('/api/projects', async () => store.listProjects())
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

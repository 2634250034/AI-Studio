import type { FastifyInstance } from 'fastify'
import { ConversationInput, IdParam, MeetingInput, ProfileInput } from '@studio/shared'
import { z } from 'zod'
import { createMeetingService } from './service'

const update = MeetingInput.extend({ revision: z.int().positive() })
const page = z.strictObject({
  offset: z.coerce.number().int().nonnegative().default(0),
  limit: z.coerce.number().int().min(1).max(100).default(20)
})
const projection = IdParam.extend(ConversationInput.shape)

export function registerMeetingRoutes(
  app: FastifyInstance, dependencies: Parameters<typeof createMeetingService>[0],
  sanitize: <T>(value: T) => T
) {
  const shutdown = new AbortController()
  app.addHook('preClose', async () => shutdown.abort())
  const { store } = dependencies
  const repo = store.meetings
  const service = createMeetingService(dependencies, shutdown.signal)

  app.get('/api/profiles/:role', async req => store.getProfile(ConversationInput.parse(req.params).role))
  app.put('/api/profiles/:role', async req =>
    repo.updateProfile(ConversationInput.parse(req.params).role, ProfileInput.parse(req.body)))

  app.post('/api/meetings', async (req, reply) => {
    const result = await service.extract(repo.create(MeetingInput.parse(req.body)))
    return reply.code(201).send(result)
  })
  app.get('/api/meetings', async req => {
    const { offset, limit } = page.parse(req.query)
    const items = repo.list(offset, limit + 1)
    return { items: items.slice(0, limit), nextOffset: items.length > limit ? offset + limit : null }
  })
  app.get('/api/meetings/:id', async req => service.get(IdParam.parse(req.params).id))
  app.put('/api/meetings/:id', async req => {
    const { revision, ...input } = update.parse(req.body)
    return service.extract(repo.replace(IdParam.parse(req.params).id, revision, input))
  })
  app.post('/api/meetings/:id/extract', async req =>
    service.extract(service.get(IdParam.parse(req.params).id)))
  app.post('/api/meetings/:id/summaries/:role', async req => {
    const { id, role } = projection.parse(req.params)
    return sanitize(await service.project(id, role))
  })
}

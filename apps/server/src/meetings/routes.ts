import type { FastifyInstance } from 'fastify'
import { ConversationInput, IdParam, MeetingInput, ProfileInput, StudioError } from '@studio/shared'
import { z } from 'zod'
import type { Scope } from '../scopes'

const update = MeetingInput.extend({ revision: z.int().positive() })
const page = z.strictObject({
  offset: z.coerce.number().int().nonnegative().default(0),
  limit: z.coerce.number().int().min(1).max(100).default(20)
})
const projection = IdParam.extend(ConversationInput.shape)

export function registerMeetingRoutes(app: FastifyInstance, scope: Scope, sanitize: <T>(value: T) => T, personalOnly = false) {
  function requireSystem() {
    if (personalOnly) throw new StudioError('SYSTEM_MODEL_REQUIRED')
  }
  app.get('/api/profiles/:role', async req => scope(req).personal.getProfile(ConversationInput.parse(req.params).role))
  app.put('/api/profiles/:role', async req =>
    scope(req).personal.meetings.updateProfile(ConversationInput.parse(req.params).role, ProfileInput.parse(req.body)))

  app.post('/api/meetings', async (req, reply) => {
    requireSystem()
    const { meetings, personal } = scope(req)
    const result = await meetings.extract(personal.meetings.create(MeetingInput.parse(req.body)))
    return reply.code(201).send(result)
  })
  app.get('/api/meetings', async req => {
    const { offset, limit } = page.parse(req.query)
    const items = scope(req).personal.meetings.list(offset, limit + 1)
    return { items: items.slice(0, limit), nextOffset: items.length > limit ? offset + limit : null }
  })
  app.get('/api/meetings/:id', async req => scope(req).meetings.get(IdParam.parse(req.params).id))
  app.put('/api/meetings/:id', async req => {
    requireSystem()
    const { revision, ...input } = update.parse(req.body)
    const { personal, meetings } = scope(req)
    return meetings.extract(personal.meetings.replace(IdParam.parse(req.params).id, revision, input))
  })
  app.post('/api/meetings/:id/extract', async req => {
    requireSystem()
    const { meetings } = scope(req)
    return meetings.extract(meetings.get(IdParam.parse(req.params).id))
  })
  app.post('/api/meetings/:id/summaries/:role', async req => {
    requireSystem()
    const { id, role } = projection.parse(req.params)
    return sanitize(await scope(req).meetings.project(id, role))
  })
}

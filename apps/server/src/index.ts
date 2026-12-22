import Fastify from 'fastify'
import { connectTools, createProvider, createRedactor, createRuntime, createSkillRegistry } from '@studio/ai-core'
import type { RuntimeConfig } from '@studio/config'
import { openDatabase } from '@studio/database'
import { ChatInput, CreateConversation, ConversationPage, HistoryPage, IdParam, StudioError,
  type AgentEvent, type Provider, type Tool, type Role, type WorkspaceInfo } from '@studio/shared'
import { registerProjects } from './projects'
import { createQuotaReader } from './quota'
import { z, ZodError } from 'zod'
import { registerMeetingRoutes } from './meetings/routes'
import { registerWeb } from './web'
import { MeetingError } from './meetings/service'

interface Options {
  config: RuntimeConfig
  database: string
  provider?: Provider
  tools?: Tool[]
  web?: boolean
  preview?: boolean
}

export async function createConfiguredServer(options: Options) {
  const external = await connectTools(options.config)
  try {
    const server = createServer({ ...options, tools: [...(options.tools ?? []), ...external.tools] })
    server.addHook('onClose', async () => external.close())
    return server
  } catch (error) {
    await external.close()
    throw error
  }
}

export function createServer({ config, database, provider, tools = [], web = false, preview = false }: Options) {
  const app = Fastify({
    bodyLimit: 512 * 1024,
    logController: new Fastify.LogController({ disableRequestLogging: true }),
    logger: { level: config.trace.logLevel }
  })
  const { stream, sanitize } = createRedactor(config)
  const skills = createSkillRegistry()
  const store = openDatabase(database, { details: config.trace.enabled, sanitize })
  const dependencies = { config, store, provider: provider ?? createProvider(config), skills }
  let runtime: ReturnType<typeof createRuntime>
  try {
    runtime = createRuntime({ ...dependencies, tools })
  } catch (error) {
    store.close()
    throw error
  }
  const active = new Set<AbortController>()
  app.addHook('preClose', async () => { for (const request of active) request.abort() })
  app.addHook('onClose', async () => store.close())
  app.addHook('onRequest', async (request, reply) => {
    const { host, origin } = request.headers
    if (!host || !/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host)
      || (origin !== undefined && origin !== 'http://' + host)) {
      return reply.code(403).send({ code: 'FORBIDDEN' })
    }
    reply.header('Cache-Control', 'no-store')
  })
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof ZodError) return reply.code(400).send({ code: 'INVALID_INPUT' })
    if (err instanceof StudioError) {
      const statuses: Record<string, number> = {
        CONVERSATION_BUSY: 409, VERSION_CONFLICT: 409, FACTS_NOT_READY: 409, NOT_FOUND: 404,
        INVALID_PROJECT_PATH: 400, PROJECT_EXISTS: 409, BINDING_LOCKED: 409, INVALID_BINDING: 400,
        PROJECT_REQUIRED: 409, INVALID_MODEL: 400, INVALID_EFFORT: 400, REVIEW_EXPIRED: 409,
        SKILL_FORBIDDEN: 403, AGENT_TIMEOUT: 504, CONTEXT_OVERFLOW: 413, AGENT_CANCELLED: 503
      }
      const details = err instanceof MeetingError ? { meetingId: err.meetingId, traceId: err.traceId } : {}
      return reply.code(statuses[err.code] ?? 502).send({ code: err.code, ...details })
    }
    const status = (err as { statusCode?: number }).statusCode
    if (status && status >= 400 && status < 500) return reply.code(status).send({ code: 'BAD_REQUEST' })
    app.log.error({ code: 'INTERNAL_ERROR' })
    return reply.code(500).send({ code: 'INTERNAL_ERROR' })
  })
  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ code: 'NOT_FOUND' }))
  if (web) registerWeb(app)
  registerProjects(app, store)
  registerMeetingRoutes(app, dependencies, sanitize)
  const quota = createQuotaReader(store, config.quota)
  app.get('/api/quota', async () => sanitize(await quota()))
  const catalog = new Map<string, WorkspaceInfo['skills'][number]>()
  for (const role of ['frontend', 'ui', 'backend'] as Role[]) {
    for (const entry of skills.index('chat', role)) {
      const skill = catalog.get(entry.name) ?? { ...entry, roles: [] as Role[] }
      skill.roles.push(role)
      catalog.set(entry.name, skill)
    }
  }
  app.get('/api/workspace', async () => sanitize({
    main: config.models.main, modelOptions: config.modelOptions, reviewDefault: config.reviewDefault,
    skills: [...catalog.values()],
    meetingSkills: [...skills.index('extract', null), ...skills.index('project', null)]
  }))
  app.post('/api/traces/:traceId/reviews/:requestId', async req => {
    const { traceId, requestId } = z.object({ traceId: z.uuid(), requestId: z.uuid() }).parse(req.params)
    const { approved } = z.strictObject({ approved: z.boolean() }).parse(req.body)
    if (!runtime.review(traceId, requestId, approved)) throw new StudioError('REVIEW_EXPIRED')
    return { ok: true }
  })
  app.get('/api/health', async () => ({ ok: true, preview }))
  app.get('/api/conversations', async req => {
    const { offset, limit, ...filter } = ConversationPage.parse(req.query)
    const items = store.listConversations(offset, limit + 1, filter)
    return { items: items.slice(0, limit), nextOffset: items.length > limit ? offset + limit : null }
  })
  app.post('/api/conversations', async (req, reply) => {
    const { role, mode, projectId } = CreateConversation.parse(req.body)
    return reply.code(201).send({ conversationId: store.createConversation(role, { mode, projectId }), role, mode, projectId })
  })
  app.get('/api/conversations/:id', async req => {
    const { id } = IdParam.parse(req.params)
    const { after, limit } = HistoryPage.parse(req.query)
    const role = store.getRole(id)
    if (!role) throw new StudioError('NOT_FOUND')
    const rows = store.history(id, after, limit + 1)
    return {
      conversationId: id, role, ...store.getBinding(id), messages: rows.slice(0, limit),
      nextAfter: rows.length > limit ? rows[limit - 1].seq : null,
      traces: store.listTraces(id)
    }
  })
  app.get('/api/traces/:id', async req => {
    const trace = await store.tracer.read(IdParam.parse(req.params).id)
    if (!trace) throw new StudioError('NOT_FOUND')
    return sanitize(trace)
  })
  app.post('/api/chat', async (req, reply) => {
    const input = ChatInput.parse(req.body)
    const controller = new AbortController()
    active.add(controller)
    const raw = reply.raw
    const buffer = stream()
    let traceId: string | undefined
    let ended = false
    let seq = 0
    function write(event: AgentEvent) {
      if (raw.destroyed || raw.writableEnded || ended) return
      const json = JSON.stringify({ ...sanitize(event), seq: ++seq })
      raw.write('event: ' + event.type + '\ndata: ' + json + '\n\n')
      if (raw.writableLength > 1024 * 1024) controller.abort()
    }
    function emit(event: AgentEvent) {
      if (event.type === 'trace.start') {
        traceId = event.traceId
        reply.hijack()
        raw.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no'
        })
        app.log.info({ traceId, event: event.type })
      }
      if (event.type === 'message.delta') {
        const text = buffer.push(event.text)
        if (text) write({ ...event, text })
        return
      }
      if (event.type === 'trace.end' || event.type === 'error') {
        const tail = buffer.finish()
        if (tail) write({ type: 'message.delta', traceId: event.traceId, text: tail })
        app.log.info({ traceId, event: event.type })
      }
      write(event)
      ended = event.type === 'trace.end' || event.type === 'error'
    }

    raw.once('close', () => { if (!raw.writableFinished) controller.abort() })
    try {
      await runtime.run({ ...input, signal: controller.signal, emit })
    } catch (error) {
      if (!traceId) throw error
      if (!ended) emit({ type: 'error', traceId, code: 'INTERNAL_ERROR' })
    } finally {
      active.delete(controller)
      if (traceId && !raw.destroyed) raw.end()
    }
  })
  return app
}

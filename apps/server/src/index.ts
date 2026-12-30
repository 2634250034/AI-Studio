import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import { mkdtempSync, rmSync } from 'node:fs'
import { cp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { registerInspector } from './workspace/inspector'
import { workspaceNames } from './workspace'
import { GenerationManager } from './tasks/manager'
import { registerBots } from './bots'
import { createAttachmentStore } from './attachments'
import { createModelCenter } from './models'
import { registerAuth } from './auth'
import { registerFigmaBridge } from './figma-bridge/routes'
import { createFigmaBridgeHub } from './figma-bridge/hub'
import { registerChanges } from './repositories/changes'
import { registerFiles } from './repositories/files'
import { registerRunners } from './runners'
import { seedWorkspace } from './demoProject'
import { registerRepositories } from './repositories'
import { administrator, createScopes } from './scopes'
import { connectTools, createProvider, createSkillRegistry, skillRoot } from '@studio/ai-core'
import type { RuntimeConfig } from '@studio/config'
import { openDatabase } from '@studio/database'
import { ChatInput, CreateConversation, ConversationPage, DEFAULT_ATTACHMENT_PROMPT, HistoryPage, IdParam, StudioError,
  type AgentEvent, type Provider, type Tool, type Role, type Store, type WorkspaceInfo } from '@studio/shared'
import { githubCredentials } from './repositories/githubCredentials'
import { userCredentials } from './repositories/userCredentials'
import { registerProjects } from './projects'
import { createQuotaReader } from './quota'
import { z, ZodError } from 'zod'
import { registerMeetingRoutes } from './meetings/routes'
import { registerWeb } from './web'
import { MeetingError } from './meetings/service'

interface Options {
  config: RuntimeConfig
  database: string
  configRoot?: string
  provider?: Provider
  tools?: Tool[]
  // Isolated tests and CLI fixtures only. Never enabled by runtime configuration.
  fixture?: true
  web?: boolean
  preview?: boolean
  playground?: boolean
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

export function createServer({ config, database, configRoot, provider, tools = [], web = false, preview = false, fixture, playground = false }: Options) {
  if (fixture && (web || preview || config.auth)) throw new Error('INVALID_FIXTURE')
  if (!fixture && !preview && !config.auth) throw new Error('AUTH_NOT_CONFIGURED')
  if (preview && database !== ':memory:') throw new Error('PREVIEW_REQUIRES_MEMORY')
  if (!preview && tools.some(tool => workspaceNames.includes(tool.name))) throw new StudioError('DUPLICATE_TOOL')
  const app = Fastify({
    bodyLimit: 512 * 1024,
    logController: new Fastify.LogController({ disableRequestLogging: true }),
    logger: { level: config.trace.logLevel }
  })
  const models = createModelCenter({ config, preview, provider, root: configRoot })
  const { stream, sanitize } = models
  const skills = createSkillRegistry()
  const store = openDatabase(database, { details: config.trace.enabled, sanitize })
  const dependencies = { config, store, provider: provider ?? createProvider(config), skills }
  const github = githubCredentials(config.githubApp, preview ? undefined : configRoot)
  const credentials = userCredentials(preview ? undefined : configRoot)
  const publicOrigin = config.auth?.publicOrigin
  const figmaHub = createFigmaBridgeHub(
    credentials.findUserByBridgeHash,
    publicOrigin ? new URL(publicOrigin).host : undefined
  )
  figmaHub.attach(app.server)
  const previewRef: { current: ReturnType<typeof registerRunners> | null } = { current: null }
  const attachments = createAttachmentStore(database, preview ? undefined : configRoot, sanitize)
  const { scope, stop, close, terminals } = createScopes(dependencies, database, tools, sanitize, models, !preview, github.current, credentials.figmaToken, figmaHub, () => previewRef.current, attachments.resolverFor)
  const taskManager = new GenerationManager()
  const localRoot = database === ':memory:' ? mkdtempSync(join(tmpdir(), 'studio-repos-')) : null
  app.addHook('preClose', async () => {
    stop()
    figmaHub.close()
    taskManager.close()
  })
  app.addHook('onClose', async () => {
    close()
    attachments.close()
    if (localRoot) rmSync(localRoot, { recursive: true, force: true })
  })
  app.addHook('onRequest', async (request, reply) => {
    const { host, origin } = request.headers
    const loopback = !!host && /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host)
    const expected = publicOrigin ? (new URL(publicOrigin).host === host ? publicOrigin : null)
      : loopback ? 'http://' + host : null
    const write = !['GET', 'HEAD', 'OPTIONS'].includes(request.method)
    if (!expected || (origin && origin !== expected) ||
        (write && !fixture && (!origin || request.headers['sec-fetch-site'] === 'cross-site'))) {
      return reply.code(403).send({ code: 'FORBIDDEN' })
    }
    reply.header('Cache-Control', 'no-store')
    reply.header('X-Content-Type-Options', 'nosniff')
    if (!request.url.startsWith('/preview-view/')) {
      reply.header('X-Frame-Options', 'DENY')
    }
    reply.header('Referrer-Policy', 'no-referrer')
  })
  let isCurrentSession: (req: FastifyRequest) => boolean = () => true
  if (fixture) {
    app.addHook('onRequest', async req => { req.user = administrator })
  } else {
    isCurrentSession = registerAuth(app, config.auth, preview, user => store.collaboration.upsertUser(user), store.authSessions)
  }
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof ZodError) return reply.code(400).send({ code: 'INVALID_INPUT' })
    if (err instanceof StudioError) {
      const statuses: Record<string, number> = {
        FILE_ACCESS_DENIED: 403, FILE_SENSITIVE: 403, FILE_FORBIDDEN: 403, FILE_NOT_FOUND: 404, FILE_EXISTS: 409, FILE_TOO_LARGE: 413, FILE_BINARY: 415,
        ROLLBACK_INCOMPLETE: 500, DIFF_TOO_LARGE: 413,
        ACCOUNT_UNAUTHORIZED: 403, ACCOUNT_FORBIDDEN: 403, ACCOUNT_REFRESH_FAILED: 502, PROVIDER_NETWORK_ERROR: 502,
        ACCOUNT_EXPIRED: 403, LOGIN_NOT_CONFIGURED: 400, ACCOUNT_LIMIT: 429, ACCOUNT_STORE_FAILED: 500,
        SYSTEM_MODEL_REQUIRED: 400, MODEL_LIST_FAILED: 502,
        INVALID_BRANCH: 400, GIT_INIT_FAILED: 500,
        BOT_UNAVAILABLE: 403, TOOL_FORBIDDEN: 403,
        INVALID_INPUT: 400, INVALID_CATALOG: 400, INVALID_MEMBER: 400, KEY_REQUIRED: 400, TEST_BUSY: 429,
        CONFIG_WRITE_FAILED: 500, MODEL_TEST_FAILED: 502,
        GIT_READ_ONLY: 403, GIT_PROTECTED: 403, GIT_BUSY: 409, GIT_STALE: 409, GIT_DIRTY: 409,
        GIT_CONFLICT: 409, GIT_NO_UPSTREAM: 409, GIT_NOT_REPOSITORY: 409, GIT_UNSAFE_REPO: 409,
        GIT_FETCH_FAILED: 502, GIT_OPERATION_FAILED: 500, GIT_TOO_LARGE: 413, GIT_DIVERGED: 409,
        PREVIEW_NOT_CONFIGURED: 403, PREVIEW_BUSY: 409, PREVIEW_UNSAFE: 400, PREVIEW_LIMIT: 429,
        UNAUTHORIZED: 401, FORBIDDEN: 403, INVALID_STAGE: 400, STAGE_CONFLICT: 409, OWNER_REQUIRED: 409,
        GITHUB_DEVICE_FAILED: 409, GITHUB_DEVICE_BUSY: 429, GITHUB_APP_ACCESS_DENIED: 403, GITHUB_NETWORK_ERROR: 502,
        GITHUB_REPOSITORY_MISMATCH: 409, GITHUB_APP_KEY_INVALID: 503,
        GITHUB_REPO_CREATE_DENIED: 403, GITHUB_REPO_EXISTS: 409,
        FIGMA_TOKEN_INVALID: 401, FIGMA_NOT_CONFIGURED: 400, FIGMA_URL_INVALID: 400, FIGMA_NETWORK_ERROR: 502,
        CREDENTIAL_EXISTS: 409, CREDENTIALS_UNSAFE: 500,
        INVALID_GITHUB_URL: 400, PREVIEW_CLONE_DISABLED: 403, IMPORT_TIMEOUT: 504, GITHUB_CLONE_FAILED: 502,
        INVALID_UPLOAD: 400, INVALID_ATTACHMENT: 400, UPLOAD_LIMIT: 413, IMPORT_FAILED: 500, GIT_HISTORY_FAILED: 502, IMPORT_BUSY: 429,
        CONVERSATION_BUSY: 409, VERSION_CONFLICT: 409, TASK_INTERRUPTED: 409, SERVER_RESTARTED: 409, FACTS_NOT_READY: 409, NOT_FOUND: 404,
        INVALID_PROJECT_PATH: 400, PROJECT_EXISTS: 409, BINDING_LOCKED: 409, INVALID_BINDING: 400,
        PROJECT_REQUIRED: 409, INVALID_MODEL: 400, INVALID_EFFORT: 400, REVIEW_EXPIRED: 409,
        SKILL_FORBIDDEN: 403, AGENT_TIMEOUT: 504, CONTEXT_OVERFLOW: 413, AGENT_CANCELLED: 503, SANDBOX_UNAVAILABLE: 503
      }
      const details = err instanceof MeetingError ? { meetingId: err.meetingId, traceId: err.traceId } : {}
      return reply.code(statuses[err.code] ?? 502).send({ code: err.code, ...details })
    }
    const status = (err as { statusCode?: number }).statusCode
    if (status && status >= 400 && status < 500) {
      app.log.warn({
        code: 'BAD_REQUEST',
        status,
        errorCode: (err as { code?: string }).code,
        method: _req.method,
        url: _req.routeOptions.url,
        contentType: _req.headers['content-type'],
        contentLength: _req.headers['content-length']
      })
      return reply.code(status).send({ code: 'BAD_REQUEST' })
    }
    app.log.error({ code: 'INTERNAL_ERROR' })
    return reply.code(500).send({ code: 'INTERNAL_ERROR' })
  })
  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ code: 'NOT_FOUND' }))
  if (web) registerWeb(app)
  const demo = playground && preview && localRoot ? seedWorkspace(localRoot, store) : null
  const workspace = (req: FastifyRequest) => scope(req).workspace
  app.get('/api/terminals/:id', async req => {
    if (preview || !req.user.admin) throw new StudioError('FORBIDDEN')
    return terminals.lookup(IdParam.parse(req.params).id).read()
  })
  app.post('/api/terminals/:id/stop', async req => {
    if (preview || !req.user.admin) throw new StudioError('FORBIDDEN')
    terminals.lookup(IdParam.parse(req.params).id).stop('用户停止')
    return { ok: true }
  })
  github.register(app, isCurrentSession)
  credentials.register(app, isCurrentSession)
  registerFigmaBridge(app, publicOrigin, {
    hub: figmaHub,
    canUse: () => !preview && Boolean(configRoot),
    isCurrent: isCurrentSession,
    getTokenMeta: credentials.getBridgeTokenMeta,
    issueToken: credentials.issueBridgeToken,
    revokeToken: credentials.revokeBridgeToken
  })
  registerProjects(app, workspace, !!demo, sanitize, preview)
  registerFiles(app, { scope: workspace, sanitize })
  if (!preview) registerInspector(app, workspace, sanitize)
  registerChanges(app, { scope: workspace, sanitize, canWrite: path => !preview || path === demo?.path })
  previewRef.current = registerRunners(app, {
    scope: workspace, sanitize, isCurrentSession,
    commands: !preview ? config.previewCommands : demo ? [{
      projectId: demo.id, name: '响应式网页', command: process.execPath,
      args: ['server.mjs', '{host}', '{port}'], startupTimeoutMs: 10000, maxRuntimeMs: 1800000
    }] : []
  })
  registerRepositories(app, {
    root: localRoot ?? join(dirname(database), 'repositories'),
    scope: req => scope(req).workspace, sanitize, preview,
    githubImport: github.authorizeImport,
    githubLink: github.linkExisting,
    githubCreateRepo: github.createRepository
  })
  registerMeetingRoutes(app, scope, sanitize, config.personalOnly)
  models.register(app, () => store.collaboration.users(), isCurrentSession)
  const quota = createQuotaReader(store, config.quota)
  app.get('/api/quota', async req => {
    if (!req.user.admin) throw new StudioError('FORBIDDEN')
    return sanitize(await quota())
  })
  const catalog = new Map<string, WorkspaceInfo['skills'][number]>()
  for (const role of ['frontend', 'ui', 'backend'] as Role[]) {
    for (const entry of skills.index('chat', role)) {
      const skill = catalog.get(entry.name) ?? { ...entry, roles: [] as Role[] }
      skill.roles.push(role)
      catalog.set(entry.name, skill)
    }
  }
  const builtins = preview ? [] : workspaceNames.filter(name => name !== 'run_check' || config.checkCommands.length)
  registerBots(app, scope, models, [...catalog.values()], [...tools.map(t => t.name), ...builtins], sanitize)
  app.get('/api/workspace', async req => sanitize({
    ...models.workspace(req.user), reviewDefault: config.reviewDefault,
    ...(!preview && req.user.admin && { projectReviewDefault: config.projectReviewDefault }),
    skills: [...catalog.values()],
    meetingSkills: [...skills.index('extract', null), ...skills.index('project', null)]
  }))
  app.get('/api/skills/catalog', async req => {
    const role = z.object({ role: z.enum(['frontend', 'ui', 'backend']).optional() }).parse(req.query).role ?? null
    const catalog = [...skills.catalog('chat', role), ...skills.catalog('extract', null), ...skills.catalog('project', null)]
    return sanitize([...new Map(catalog.map(item => [item.name, item])).values()])
  })
  app.post('/api/skills/install', async req => {
    if (!req.user.admin) throw new StudioError('FORBIDDEN')
    const input = z.strictObject({
      name: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/),
      target: z.enum(['project', 'agent']), projectId: z.uuid().optional(), agentId: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/).default('default')
    }).parse(req.body)
    const entry = [...skills.catalog('chat', null), ...skills.catalog('extract', null), ...skills.catalog('project', null)]
      .find(skill => skill.name === input.name)
    if (!entry) throw new StudioError('NOT_FOUND')
    const source = join(skillRoot, input.name)
    const projectRoot = input.projectId && store.listProjects().find(project => project.id === input.projectId)?.path
    if (input.target === 'project' && !projectRoot) throw new StudioError('NOT_FOUND')
    const destination = input.target === 'project'
      ? join(projectRoot!, '.ai-studio', 'skills', input.name)
      : join(configRoot ?? dirname(database), 'data', 'agent-skills', input.agentId, input.name)
    if (input.target === 'project' && !input.projectId) throw new StudioError('PROJECT_REQUIRED')
    if (!destination || destination.startsWith('..')) throw new StudioError('NOT_FOUND')
    await mkdir(dirname(destination), { recursive: true, mode: 0o700 })
    await cp(source, destination, { recursive: true, force: true, errorOnExist: false })
    return { ok: true, name: input.name, target: input.target, location: input.target === 'project' ? '.ai-studio/skills/' + input.name : 'data/agent-skills/' + input.agentId + '/' + input.name }
  })
  const saveSkill = async (input: { manifest: unknown; body: unknown }, admin: boolean) => {
    if (!admin) throw new StudioError('FORBIDDEN')
    const manifest = z.strictObject({ name: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/), when: z.string().trim().min(1).max(256), task: z.enum(['chat', 'extract', 'project']), triggers: z.array(z.string().trim().min(1).max(256)), boundTools: z.array(z.string().trim().min(1).max(256)), roles: z.array(z.enum(['frontend', 'ui', 'backend'])).min(1).optional() }).parse(input.manifest)
    const body = z.strictObject({ instructions: z.string().trim().min(1), outputFormat: z.string().trim().min(1) }).parse(input.body)
    if (manifest.task !== 'chat' && (manifest.roles || manifest.triggers.length || manifest.boundTools.length)) throw new StudioError('INVALID_INPUT')
    const dir = join(skillRoot, manifest.name)
    try { await mkdir(dir, { recursive: false, mode: 0o755 }) } catch { throw new StudioError('PROJECT_EXISTS') }
    try {
      await writeFile(join(dir, 'index.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx', mode: 0o644 })
      await writeFile(join(dir, 'body.json'), JSON.stringify(body, null, 2) + '\n', { flag: 'wx', mode: 0o644 })
      skills.reload()
      return { ok: true, name: manifest.name }
    } catch (error) {
      throw error instanceof StudioError ? error : new StudioError('INVALID_INPUT')
    }
  }
  app.post('/api/skills/create', async req => {
    const input = z.strictObject({ name: z.string(), when: z.string(), instructions: z.string(), outputFormat: z.string(), triggers: z.array(z.string()).default([]) }).parse(req.body)
    return saveSkill({ manifest: { name: input.name, when: input.when, task: 'chat', triggers: input.triggers, boundTools: [] }, body: { instructions: input.instructions, outputFormat: input.outputFormat } }, req.user.admin)
  })
  app.post('/api/skills/import', async req => {
    const input = z.strictObject({ manifest: z.record(z.string(), z.any()), body: z.record(z.string(), z.any()) }).parse(req.body)
    return saveSkill(input, req.user.admin)
  })
  app.post('/api/traces/:traceId/reviews/:requestId', async req => {
    const { traceId, requestId } = z.object({ traceId: z.uuid(), requestId: z.uuid() }).parse(req.params)
    const { approved } = z.strictObject({ approved: z.boolean() }).parse(req.body)
    const { workspace, runtime } = scope(req)
    if (!workspace.collaboration.canReadTrace(traceId)) throw new StudioError('NOT_FOUND')
    if (!runtime.review(traceId, requestId, approved)) throw new StudioError('REVIEW_EXPIRED')
    return { ok: true }
  })
  app.get('/api/health', async () => ({ ok: true, preview }))
  app.get('/api/conversations', async req => {
    const { offset, limit, ...filter } = ConversationPage.parse(req.query)
    const items = scope(req).workspace.listConversations(offset, limit + 1, filter)
    return { items: items.slice(0, limit), nextOffset: items.length > limit ? offset + limit : null }
  })
  app.post('/api/conversations', async (req, reply) => {
    const input = CreateConversation.parse(req.body)
    const { role, mode, projectId } = input
    const workspace = scope(req).workspace
    const botId = input.mode === 'project'
      ? (input.botId === undefined ? workspace.listProjects().find(p => p.id === projectId)?.defaultBotId : input.botId) ?? undefined
      : undefined
    const conversationId = workspace.createConversation(role, { mode, projectId, botId })
    return reply.code(201).send({ conversationId, role, mode, projectId, botId })
  })
  app.get('/api/conversations/:id', async req => {
    const { id } = IdParam.parse(req.params)
    const store = scope(req).workspace
    const { after, limit } = HistoryPage.parse(req.query)
    const role = store.getRole(id)
    if (!role) throw new StudioError('NOT_FOUND')
    const rows = store.history(id, after, limit + 1)
    return {
      conversationId: id, role, ...store.getBinding(id), messages: rows.slice(0, limit),
      nextAfter: rows.length > limit ? rows[limit - 1].seq : null,
      traces: store.listTraces(id)
      ,tasks: store.tasks.list(id)
    }
  })
  app.get('/api/traces/:id/files', async req => {
    const { id } = IdParam.parse(req.params)
    return scope(req).workspace.fileChanges.list(id)
  })
  app.get('/api/traces/:id', async req => {
    const { workspace, personal } = scope(req)
    const { id } = IdParam.parse(req.params)
    const trace = await workspace.tracer.read(id) ?? (!req.user.admin ? await personal.tracer.read(id) : null)
    if (!trace) throw new StudioError('NOT_FOUND')
    return sanitize(trace)
  })
  function taskStream(req: FastifyRequest, reply: FastifyReply, store: Store, taskId: string, after = 0) {
    const existingTask = taskManager.get(store, taskId)
    if (!existingTask) throw new StudioError('NOT_FOUND')
    if (existingTask.status === 'running' && !taskManager.isLive(taskId)) {
      store.tasks.finish(taskId, 'failed', 'SERVER_RESTARTED')
      throw new StudioError('TASK_INTERRUPTED')
    }
    const raw = reply.raw
    const buffer = stream()
    let ended = false
    let requestId: string | undefined
    let outSeq = after
    let unsubscribe = () => {}
    const heartbeat = setInterval(() => {
      if (!raw.destroyed && !raw.writableEnded) raw.write(': heartbeat\n\n')
    }, 15000)
    function write(event: AgentEvent) {
      if (raw.destroyed || raw.writableEnded || ended) return
      const json = JSON.stringify({ ...sanitize(event), seq: ++outSeq, atMs: Date.now() })
      raw.write('event: ' + event.type + '\ndata: ' + json + '\n\n')
    }
    function emit(event: AgentEvent | null, seq: number) {
      if (!event) { clearInterval(heartbeat); buffer.close(); if (!raw.destroyed) raw.end(); unsubscribe(); return }
      if (event.type === 'trace.start') requestId = event.traceId
      if (event.type === 'context.updated') requestId = event.requestId
      if (event.type === 'message.delta') {
        const text = buffer.push(event.text)
        if (text) write({ ...event, text })
        return
      }
      const terminal = event.type === 'trace.end' || event.type === 'error'
      if (terminal || (event.type === 'usage.updated' && requestId === event.requestId)) {
        const tail = buffer.finish(event.type === 'error')
        if (tail) write({ type: 'message.delta', traceId: event.traceId, requestId, text: tail })
      }
      write(event)
      ended = terminal
      if (terminal) { clearInterval(heartbeat); buffer.close(); if (!raw.destroyed) raw.end(); unsubscribe() }
    }
    reply.hijack()
    raw.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' })
    try { unsubscribe = taskManager.subscribe(store, taskId, emit, after) }
    catch (error) { if (!raw.writableEnded) reply.raw.end(); throw error }
    raw.once('close', () => { clearInterval(heartbeat); unsubscribe(); buffer.close() })
  }
  app.get('/api/tasks/:id', async req => {
    const { id } = IdParam.parse(req.params)
    const task = taskManager.get(scope(req).workspace, id)
    if (!task) throw new StudioError('NOT_FOUND')
    return task
  })
  app.post('/api/tasks/:id/cancel', async req => {
    const { id } = IdParam.parse(req.params)
    return taskManager.cancel(scope(req).workspace, id)
  })
  app.get('/api/tasks/:id/events', async (req, reply) => {
    const { id } = IdParam.parse(req.params)
    const after = Number((req.query as { after?: string }).after ?? 0)
    if (!Number.isInteger(after) || after < 0) throw new StudioError('INVALID_INPUT')
    return taskStream(req, reply, scope(req).workspace, id, after)
  })
  attachments.register(app)
  app.post('/api/chat', async (req, reply) => {
    const input = ChatInput.parse(req.body)
    const resolved = attachments.resolve(req.user.id, input.attachmentIds)
    const text = input.text || (resolved.length ? DEFAULT_ATTACHMENT_PROMPT : '')
    const payload = {
      followUp: input.followUp,
      model: input.model,
      effort: input.effort,
      review: input.review,
      conversationId: input.conversationId,
      skill: input.skill,
      text,
      ...(resolved.length && { attachments: resolved })
    }
    const current = scope(req)
    current.runtime.validate(payload)
    const task = taskManager.start(current.runtime, current.workspace, payload)
    reply.header('X-Task-Id', task.taskId)
    return taskStream(req, reply, current.workspace, task.taskId)
  })
  return app
}

import Fastify, { type FastifyRequest } from 'fastify'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { registerInspector } from './workspace/inspector'
import { workspaceNames } from './workspace'
import { registerBots } from './bots'
import { createModelCenter } from './models'
import { registerAuth } from './auth'
import { registerChanges } from './repositories/changes'
import { registerFiles } from './repositories/files'
import { registerRunners } from './runners'
import { seedWorkspace } from './demoProject'
import { registerRepositories } from './repositories'
import { administrator, createScopes } from './scopes'
import { connectTools, createProvider, createSkillRegistry } from '@studio/ai-core'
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
  const { scope, stop, close } = createScopes(dependencies, database, tools, sanitize, models, !preview)
  const active = new Set<AbortController>()
  const localRoot = database === ':memory:' ? mkdtempSync(join(tmpdir(), 'studio-repos-')) : null
  const publicOrigin = config.auth?.publicOrigin
  app.addHook('preClose', async () => {
    stop()
    for (const request of active) request.abort()
  })
  app.addHook('onClose', async () => {
    close()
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
    reply.header('X-Frame-Options', 'DENY')
    reply.header('Referrer-Policy', 'no-referrer')
  })
  let isCurrentSession: (req: FastifyRequest) => boolean = () => true
  if (fixture) {
    app.addHook('onRequest', async req => { req.user = administrator })
  } else {
    isCurrentSession = registerAuth(app, config.auth, preview, user => store.collaboration.upsertUser(user))
  }
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof ZodError) return reply.code(400).send({ code: 'INVALID_INPUT' })
    if (err instanceof StudioError) {
      const statuses: Record<string, number> = {
        FILE_ACCESS_DENIED: 403, FILE_SENSITIVE: 403, FILE_FORBIDDEN: 403, FILE_NOT_FOUND: 404, FILE_EXISTS: 409, FILE_TOO_LARGE: 413, FILE_BINARY: 415,
        FILE_BINARY: 415, ROLLBACK_INCOMPLETE: 500, DIFF_TOO_LARGE: 413,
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
        INVALID_GITHUB_URL: 400, PREVIEW_CLONE_DISABLED: 403, IMPORT_TIMEOUT: 504, GITHUB_CLONE_FAILED: 502,
        INVALID_UPLOAD: 400, UPLOAD_LIMIT: 413, IMPORT_FAILED: 500, GIT_HISTORY_FAILED: 502, IMPORT_BUSY: 429,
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
  const demo = playground && preview && localRoot ? seedWorkspace(localRoot, store) : null
  const workspace = (req: FastifyRequest) => scope(req).workspace
  registerProjects(app, workspace, !!demo, sanitize)
  registerFiles(app, { scope: workspace, sanitize })
  if (!preview) registerInspector(app, workspace, sanitize)
  registerChanges(app, { scope: workspace, sanitize, canWrite: path => !preview || path === demo?.path })
  registerRunners(app, {
    scope: workspace, sanitize, isCurrentSession,
    commands: !preview ? config.previewCommands : demo ? [{
      projectId: demo.id, name: '响应式网页', command: process.execPath,
      args: ['server.mjs', '{host}', '{port}'], startupTimeoutMs: 10000, maxRuntimeMs: 1800000
    }] : []
  })
  registerRepositories(app, {
    root: localRoot ?? join(dirname(database), 'repositories'),
    scope: req => scope(req).workspace, sanitize, preview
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
  app.post('/api/chat', async (req, reply) => {
    const input = ChatInput.parse(req.body)
    const { runtime } = scope(req)
    const controller = new AbortController()
    active.add(controller)
    const raw = reply.raw
    const buffer = stream()
    let traceId: string | undefined
    let ended = false
    let seq = 0
    let requestId: string | undefined
    function write(event: AgentEvent) {
      if (raw.destroyed || raw.writableEnded || ended) return
      const json = JSON.stringify({ ...sanitize(event), seq: ++seq, atMs: Date.now() })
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
      if (terminal) {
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
      buffer.close()
      active.delete(controller)
      if (traceId && !raw.destroyed) raw.end()
    }
  })
  return app
}

### 生成任务与刷新恢复

正式项目会话的生成任务由服务端任务管理器持有，浏览器只负责订阅 SSE。刷新、切换会话或短暂断网只会断开订阅，不会取消后端模型请求。会话接口返回最近任务，页面重新打开时会订阅任务事件并回放已保存事件。

用户点击停止或服务端关闭时才会取消任务。服务重启会把未结束任务标记为中断，不会自动重新发起模型请求，避免重复计费。任务事件、状态和部分可见文本保存在 SQLite，敏感内容仍按现有脱敏规则处理。

### 稳定性与性能

任务事件在服务端按短时间窗口合并文本增量，减少长回答的 SQLite 写放大。SSE 连接每 15 秒发送心跳，断线重连使用事件序号续传和指数退避，不重复模型请求。聊天列表使用浏览器的内容可见性优化长会话渲染，代码面板继续懒加载 Monaco。模型请求已有的有限重试只作用于尚未产生可见输出的瞬态失败，已产生正文或工具调用后不会自动重放。

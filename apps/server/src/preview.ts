import { setTimeout as wait } from 'node:timers/promises'
import Fastify from 'fastify'
import { parseConfig } from '@studio/config'
import { botTemplates, type Fact, type ProjectStatus, type Role, type Summary } from '@studio/shared'
import { createConfiguredServer } from './index'

const roles: Role[] = ['frontend', 'ui', 'backend']
const sample = '项目周五上线。前端周四接入登录页。设计师周三前把图标交给前端。后端单独整理慢查询清单。'

function extract(raw: string) {
  return raw.split(/[。！？；\n]/).map(s => s.trim()).filter(Boolean).map((text, i): Fact => {
    const related = roles.filter(r => ({ frontend: /前端/, ui: /设计|图标|UI/i, backend: /后端/ })[r].test(text))
    return { id: 'f' + (i + 1), text, source: text, target_roles: related.length ? related : roles }
  })
}

function summary(facts: Fact[], role: Role) {
  const result: Summary = { actions: [], decisions: [], dependencies: [] }
  for (const fact of facts) {
    const group = /上线|决定|确定/.test(fact.text) ? 'decisions'
      : role === 'frontend' && /图标|设计/.test(fact.text) ? 'dependencies' : 'actions'
    result[group].push({ text: fact.text, factIds: [fact.id] })
  }
  return result
}

function respond(system: string, text: string) {
  if (system.includes('你是主脑。')) {
    const instruction = JSON.parse(system.split('\n\n')[2]).instruction as string
    const { workers } = JSON.parse(instruction.slice(instruction.lastIndexOf('{"workers":'))) as { workers: string[] }
    return JSON.stringify({ tasks: workers.map(() => '核对以下任务的执行条件：' + text) })
  }
  if (system.includes('仅完成分配的子任务')) return '已核对演示任务，实际执行仍需项目证据。'
  if (system.includes('作为主脑，按用户原始要求')) {
    return JSON.stringify({ passed: true, reason: '已收到协作结果', answer: '离线演示已完成协作与验收。' })
  }
  if (system.includes('meeting-extract')) return JSON.stringify({ facts: extract(JSON.parse(text).rawMinutes) })
  const role = roles.find(r => system.includes('"role":"' + r + '"')) ?? 'frontend'
  if (system.includes('meeting-project')) return JSON.stringify(summary(JSON.parse(text).facts, role))
  if (system.includes('你负责压缩历史')) return JSON.stringify({ rules: [], facts: [], progress: [], todos: [] })
  const bot = system.split('\n\n').map(part => {
    try { return JSON.parse(part)?.bot } catch { return null }
  }).find(Boolean)
  if (bot) return '我是' + bot.name + '，担任' + bot.title + '。\n\n' + bot.duties +
    (bot.memory ? '\n\n**当前项目记忆**\n\n' + bot.memory : '') + '\n\n这是离线身份演示，未调用真实模型。'
  const items = text.split('\n').filter(s => s.startsWith('- '))
  if (items.length) return '根据你提供的会议内容，整理出以下事项。\n\n' + items.join('\n')
  if (/本周上线|周会|登录页|后端待办/.test(text)) {
    return {
      frontend: '项目计划于**周五上线**。前端有两件事需要跟进。\n\n1. 周三前向设计师确认图标交付。\n2. 周四完成登录页接入。\n\n建议收到图标后，先核对尺寸与深色背景下的显示效果。',
      ui: '请在**周三前**把图标交付给前端，为周五上线预留联调时间。',
      backend: '项目计划周五上线。后端需要单独整理慢查询清单，具体截止时间还未确定。'
    }[role]
  }
  return '这是 **AI Studio 离线演示**。你可以用左侧「会议」体验三种角色视角，或打开「本轮详情」查看这次流式请求。\n\n当前没有连接真实模型。'
}

// The preview uses the real SDK, HTTP, SQLite, and trace path, with an isolated local model.
const mock = Fastify({ forceCloseConnections: true })
let seeding = true
mock.get('/balance', async () => ({ data: { remaining: 18.60 } }))
mock.get('/mcp', (_req, reply) => reply.code(405).send())
mock.post('/mcp', (req, reply) => {
  const { id, method, params } = req.body as { id: number; method: string; params: { protocolVersion: string } }
  const send = (result: unknown) => reply.send({ id, jsonrpc: '2.0', result })
  if (method === 'initialize') return send({
    protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'preview', version: '1' }
  })
  if (method === 'tools/list') return send({ tools: [{
    name: 'progress', description: '查看演示项目进度',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    outputSchema: { type: 'object', properties: { progress: { type: 'string' } }, required: ['progress'] }
  }] })
  if (method === 'tools/call') return send({ content: [], structuredContent: { progress: '设计已交付，前端联调中，计划周五上线。' } })
  return reply.code(202).send()
})
mock.post('/v1/chat/completions', async (req, reply) => {
  const { messages, tools } = req.body as {
    messages: { role: string; content: string }[]
    tools?: { function: { name: string } }[]
  }
  const last = messages.at(-1)!
  const tool = tools?.find(entry => entry.function.name === 'demo__progress')
  const call = tool && last.role === 'user' && /查询进度|项目进度/.test(last.content)
  const answer = last.role === 'tool'
    ? (JSON.parse(last.content).progress ?? '本次工具调用未获授权或未成功，未获取进度。')
    : respond(messages[0].content, last.content)
  reply.hijack()
  const raw = reply.raw
  raw.writeHead(200, { 'Content-Type': 'text/event-stream' })
  const frame = (value: unknown) => raw.write('data: ' + JSON.stringify(value) + '\n\n')
  if (call) {
    frame({ choices: [{ delta: { tool_calls: [{ index: 0, type: 'function', id: 'preview-' + Date.now(),
      function: { name: tool.function.name, arguments: '{}' } }] }, finish_reason: 'tool_calls' }] })
    frame({ choices: [], usage: { prompt_tokens: 128, completion_tokens: 12 } })
    raw.end('data: [DONE]\n\n')
    return
  }
  const step = seeding || answer.startsWith('{') ? answer.length : 3
  for (let i = 0; i < answer.length && !raw.destroyed; i += step) {
    if (!seeding) await wait(i ? 66 : 260)
    frame({ choices: [{ delta: { content: answer.slice(i, i + step) } }] })
  }
  if (raw.destroyed) return
  frame({ choices: [{ delta: {}, finish_reason: 'stop' }] })
  frame({ choices: [], usage: {
    prompt_tokens: Math.ceil(JSON.stringify(messages).length / 2),
    completion_tokens: Math.ceil(answer.length / 2), prompt_tokens_details: { cached_tokens: 0 }
  } })
  raw.end('data: [DONE]\n\n')
})
const endpoint = await mock.listen({ host: '127.0.0.1', port: 0 })
const config = parseConfig({
  protocol: 'openai', API_KEY: 'offline-preview-credential', API_URL: endpoint + '/v1',
  models: { main: 'Demo Pro' },
  modelOptions: [
    { name: 'Demo Pro', efforts: ['low', 'medium', 'high'], windowTokens: 32768 },
    { name: 'Demo Lite', windowTokens: 16384 }
  ],
  quota: { monthlyTokens: 10000, provider: { url: endpoint + '/balance', field: 'data.remaining', unit: 'USD' } },
  mcpServers: [{ name: 'demo', transport: 'http', enabled: true, url: endpoint + '/mcp', timeoutMs: 5000 }],
  trace: { enabled: true, logLevel: 'silent' }
})
const app = await createConfiguredServer({ config, database: ':memory:', web: true, preview: true, playground: true })
app.addHook('onClose', async () => mock.close())
try {
  const headers = { host: '127.0.0.1:4173', origin: 'http://127.0.0.1:4173', cookie: '' }
  async function login(as: 'admin' | 'member') {
    const response = await app.inject({ method: 'POST', url: '/api/auth/preview', headers, payload: { as } })
    if (response.statusCode !== 200) throw new Error('Preview login failed')
    headers.cookie = response.cookies.map(item => item.name + '=' + item.value).join('; ')
  }
  await login('member')
  await login('admin')
  async function post(path: string, payload: object, method: 'POST' | 'PATCH' | 'PUT' = 'POST') {
    const response = await app.inject({ method, headers, url: '/api/' + path, payload })
    if (response.statusCode >= 400 || response.body.includes('event: error')) throw new Error('Preview data failed')
    return response
  }
  await post('meetings', { title: '项目上线周会', rawMinutes: sample })
  const projects = (await app.inject({ method: 'GET', url: '/api/projects', headers })).json()
  const projectId = projects.find((item: { name: string }) => item.name === '预览实验室').id as string
  for (const item of projects) {
    if (item.id === projectId) continue
    const design = item.name === '设计系统'
    await post('projects/' + item.id, { status: design ? 'completed' : 'blocked' }, 'PATCH')
    const path = 'projects/' + item.id + '/tasks'
    const task = (await post(path, { title: design ? '确定配色' : '确认接口权限' })).json()
    if (design) await post(path + '/' + task.id, { done: true }, 'PATCH')
  }
  const status: ProjectStatus = 'active'
  await post('projects/' + projectId, { status }, 'PATCH')
  const tasks = 'projects/' + projectId + '/tasks'
  for (const [index, title] of ['完成原型设计', '确认交互细节', '检查响应式布局'].entries()) {
    const task = (await post(tasks, { title })).json()
    if (index === 0) await post(tasks + '/' + task.id, { done: true }, 'PATCH')
  }
  await post('projects/' + projectId + '/members', { userId: 'demo-member', enabled: true }, 'PUT')
  await post('projects/' + projectId + '/stages/0/complete', {})
  for (const [avatar, name, memory] of [
    ['frontend', '阿哲', '页面需要适配桌面和手机，构建完成后检查预览。'],
    ['design', '小雨', '以白色为主，提供深色主题，保留玻璃卡片与胶囊导航。'],
    ['product', '小乔', '周五交付登录页，需覆盖授权失败和取消登录的场景。']
  ]) {
    const [, title, duties] = botTemplates.find(([key]) => key === avatar)!
    await post('bots', { name, avatar, title, department: '体验团队', duties, style: '先给出结论，再列出行动项。',
      enabled: true, allowNewProjects: true, models: ['Demo Pro', 'Demo Lite'], defaultModel: 'Demo Pro',
      skills: ['meeting-notes'], tools: [], projects: [{ projectId, memory }] })
  }
  for (const role of [...roles].reverse()) {
    const { conversationId } = (await post('conversations', { role, mode: 'project', projectId })).json()
    const text = { backend: '后端待办整理', ui: '登录页设计交付', frontend: '本周上线准备' }[role]
    await post('chat', { conversationId, text })
  }
  await post('auth/logout', {})
  seeding = false
  const address = await app.listen({ host: '127.0.0.1', port: 4173 })
  console.log('AI Studio 离线演示', address)
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { void app.close() })
} catch (error) {
  await app.close()
  throw error
}

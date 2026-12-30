import { isAbsolute } from 'node:path'
import { isIP } from 'node:net'
import { AccountInfo, Catalog } from '@studio/shared'
import { z } from 'zod'

const value = z.string().trim().min(1).refine(v => !/^<.*>$/.test(v))
const name = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/)
const positive = z.int().positive()
const endpoint = z.url().refine(raw => {
  if (!URL.canParse(raw)) return false
  const u = new URL(raw)
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)
  return (u.protocol === 'https:' || (local && u.protocol === 'http:'))
    && !u.username && !u.password && !u.search && !u.hash
    && u.hostname !== 'your-relay-endpoint'
})

const outputSchemas = z.record(z.string(), z.record(z.string(), z.json())).optional()
const connection = {
  name,
  enabled: z.boolean().default(false),
  timeoutMs: positive.max(600000),
  headers: z.record(z.string(), value).optional()
}
const mcp = z.discriminatedUnion('transport', [
  z.strictObject({ ...connection, outputSchemas, transport: z.literal('http'), url: endpoint }),
  z.strictObject({
    name, enabled: z.boolean().default(false), timeoutMs: positive.max(600000),
    outputSchemas, transport: z.literal('stdio'), command: value,
    args: z.array(z.string()), env: z.record(z.string(), value).optional()
  })
])
const httpTool = z.strictObject({
  ...connection, url: endpoint, method: z.enum(['GET', 'POST']),
  description: value,
  inputSchema: z.record(z.string(), z.json()),
  outputSchema: z.record(z.string(), z.json())
})
const price = z.strictObject({
  input: z.number().nonnegative(),
  output: z.number().nonnegative(),
  cachedInput: z.number().nonnegative().optional()
})

const oauthApp = z.strictObject({ clientId: value, clientSecret: value })
const managedAccount = AccountInfo.extend({
  API_KEY: value.min(8).max(4096).regex(/^[!-~]+$/),
  API_URL: endpoint.max(1024).refine(raw => {
    if (!URL.canParse(raw)) return false
    const url = new URL(raw)
    return url.protocol === 'https:' && !isIP(url.hostname) && !url.hostname.includes(':')
      && url.hostname.includes('.') && !url.hostname.endsWith('.localhost') && !url.hostname.endsWith('.local')
  })
})
const center = Catalog.extend({ providers: z.array(managedAccount).max(64) })
const auth = z.strictObject({
  publicOrigin: endpoint.refine(raw => URL.canParse(raw) && new URL(raw).pathname === '/').transform(raw => new URL(raw).origin),
  admin: z.strictObject({ username: value.max(128), passwordHash: z.string().regex(/^scrypt\$[a-f0-9]{32}\$[a-f0-9]{128}$/) }),
  wecom: z.strictObject({ corpId: value, agentId: value, secret: value }).optional(),
  dingtalk: oauthApp.optional(),
  feishu: oauthApp.optional()
})

const deployTarget = z.discriminatedUnion('kind', [
  z.strictObject({
    projectId: z.uuid(),
    name,
    kind: z.literal('webhook'),
    url: endpoint,
    headers: z.record(z.string(), value).default({}),
    healthCheckUrl: endpoint.optional(),
    timeoutMs: positive.max(60000).default(30000)
  }),
  z.strictObject({
    projectId: z.uuid(),
    name,
    kind: z.literal('command'),
    command: value.refine(path => isAbsolute(path) && !path.includes('\0')),
    args: z.array(z.string().max(2048).refine(arg => !arg.includes('\0'))).max(48).default([]),
    healthCheckUrl: endpoint.optional(),
    timeoutMs: positive.max(300000).default(120000)
  })
])

const schema = z.strictObject({
  personalOnly: z.boolean().optional(),
  modelAuth: z.strictObject({
    google: oauthApp.extend({ projectId: value.regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/) }).optional()
  }).default({}),
  githubApp: z.strictObject({
    clientId: z.string().regex(/^[A-Za-z0-9_]{8,80}$/).optional(),
    appId: z.string().regex(/^\d{1,20}$/),
    installationId: z.string().regex(/^\d{1,20}$/),
    privateKeyPath: value.refine(isAbsolute),
    projects: z.record(z.uuid(), z.strictObject({
      installationId: z.string().regex(/^\d{1,20}$/).optional(),
      repository: z.string().regex(/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9_.-]{1,100}$/),
      baseBranch: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/).default('main')
    }))
  }).nullable().default(null),
  modelCenter: center.nullable().default(null),
  auth: auth.optional(),
  previewCommands: z.array(z.strictObject({
    projectId: z.uuid(),
    name: value.max(48),
    command: value.refine(path => isAbsolute(path) && !path.includes('\0')),
    args: z.array(z.string().max(2048).refine(arg => !arg.includes('\0'))).max(48)
      .refine(args => args.some(arg => arg.includes('{port}'))),
    startupTimeoutMs: positive.max(120000).default(20000),
    maxRuntimeMs: positive.max(86400000).default(3600000)
  })).default([]),
  API_KEY: z.union([value, z.literal('')]),
  API_URL: z.union([endpoint, z.literal('')]),
  protocol: z.enum(['openai', 'anthropic']),
  models: z.strictObject({
    main: z.union([value, z.literal('')]), light: value.optional(),
    compressor: value.optional(), judge: value.optional()
  }),
  modelOptions: z.array(z.strictObject({
    name: value.max(256),
    windowTokens: positive.optional(),
    maxInputTokens: positive.optional(),
    maxOutputTokens: positive.optional(),
    efforts: z.array(z.enum(['default', 'low', 'medium', 'high'])).default([])
  })).default([]),
  terminal: z.strictObject({
    enabled: z.boolean().default(true),
    backend: z.enum(['auto', 'seatbelt', 'docker']).default('auto'),
    dockerImage: z.string().trim().min(1).max(200).regex(/^[a-zA-Z0-9][a-zA-Z0-9._:/@-]*$/).default('node:22-bookworm'),
    dockerNetwork: z.enum(['none', 'bridge']).default('bridge'),
    allowedRegistries: z.array(z.string().trim().toLowerCase().regex(/^[a-z0-9.-]+$/)).max(16)
      .default(['registry.npmjs.org', 'pypi.org', 'files.pythonhosted.org', 'proxy.golang.org', 'sum.golang.org']),
    timeoutMs: positive.max(600000).default(90000),
    backgroundMs: positive.max(86400000).default(3600000),
    maxOutputChars: positive.max(100000).default(12000),
    maxProcesses: positive.max(16).default(4)
  }).prefault({}),
  projectReviewDefault: z.enum(['manual', 'readonly', 'auto']).default('manual'),
  checkCommands: z.array(z.strictObject({
    projectId: z.uuid(), name, command: value.refine(path => isAbsolute(path) && !path.includes('\0')),
    args: z.array(z.string().max(2048).refine(s => !s.includes('\0'))).max(48),
    timeoutMs: positive.max(120000).default(30000)
  })).max(64).default([]),
  deployTargets: z.array(deployTarget).max(32).default([]),
  reviewDefault: z.enum(['auto', 'manual']).default('auto'),
  quota: z.strictObject({
    monthlyTokens: positive.nullable().default(null),
    provider: z.strictObject({
      url: endpoint, headers: z.record(z.string(), value).default({}),
      field: z.string().regex(/^[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*$/),
      unit: z.string().trim().min(1).max(16), timeoutMs: positive.max(30000).default(5000)
    }).nullable().default(null)
  }).prefault({}),
  context: z.strictObject({
    compressionThresholdRatio: z.number().gt(0).lt(1).default(0.8),
    compressionThresholdTokens: positive.optional(),
    windowTokens: positive,
    outputReserveTokens: positive
  }).default({ compressionThresholdRatio: 0.8, windowTokens: 16384, outputReserveTokens: 2048 }),
  agent: z.strictObject({
    maxSteps: positive.max(500), timeoutMs: positive.max(7200000)
  }).default({ maxSteps: 30, timeoutMs: 300000 }),
  trace: z.strictObject({
    enabled: z.boolean(), logLevel: z.enum(['silent', 'error', 'warn', 'info', 'debug'])
  }).default({ enabled: true, logLevel: 'info' }),
  pricingUsdPerMillion: z.record(value, price).default({}),
  mcpServers: z.array(mcp).default([]),
  tools: z.array(httpTool).default([])
}).superRefine((cfg, ctx) => {
  const c = cfg.context
  if (cfg.personalOnly) {
    if (!cfg.auth || cfg.models.main || cfg.modelOptions.length ||
        cfg.modelCenter?.models.some(m => m.providerId === 'system')) {
      ctx.addIssue({ code: 'custom', path: ['personalOnly'], message: '独立登录模式不使用系统连接' })
    }
  } else {
    for (const field of ['API_KEY', 'API_URL'] as const) {
      if (!cfg[field]) ctx.addIssue({ code: 'custom', path: [field], message: '必填' })
    }
    if (!cfg.models.main) ctx.addIssue({ code: 'custom', path: ['models', 'main'], message: '必填' })
  }
  if (cfg.modelCenter) {
    const { providers, models, defaultModel } = cfg.modelCenter
    const ids = new Set(providers.map(p => p.id))
    const unique = (names: string[]) => names.length === new Set(names).size
    if (ids.size !== providers.length || !unique(providers.map(p => p.name)) || !unique(models.map(m => m.name))
      || models.some(m => m.name.startsWith('personal/') || m.windowTokens <= c.outputReserveTokens ||
        (m.maxInputTokens ?? 0) > m.windowTokens || (m.providerId !== 'system' && !ids.has(m.providerId)))
      || (defaultModel && !models.some(m => m.name === defaultModel && m.enabled &&
        (m.providerId === 'system' || providers.some(p => p.id === m.providerId && p.enabled))))) {
      ctx.addIssue({ code: 'custom', path: ['modelCenter'], message: '模型目录无效' })
    }
  }
  if ((c.compressionThresholdTokens ?? 0) + c.outputReserveTokens >= c.windowTokens) {
    ctx.addIssue({ code: 'custom', path: ['context'], message: '窗口须留出提示词空间' })
  }
  const checks = new Set<string>()
  for (const [i, item] of cfg.checkCommands.entries()) {
    const key = item.projectId + ':' + item.name
    if (checks.has(key)) ctx.addIssue({ code: 'custom', path: ['checkCommands', i], message: '检查名称重复' })
    checks.add(key)
  }
  const deploys = new Set<string>()
  for (const [i, item] of cfg.deployTargets.entries()) {
    const key = item.projectId + ':' + item.name
    if (deploys.has(key)) ctx.addIssue({ code: 'custom', path: ['deployTargets', i], message: '部署目标名称重复' })
    deploys.add(key)
  }
  const commands = new Set<string>()
  for (const [index, entry] of cfg.previewCommands.entries()) {
    const key = entry.projectId + ':' + entry.name
    if (commands.has(key) || entry.startupTimeoutMs >= entry.maxRuntimeMs) {
      ctx.addIssue({ code: 'custom', path: ['previewCommands', index], message: '预览配置重复或超时设置错误' })
    }
    commands.add(key)
  }
  const models = new Set<string>()
  for (const [i, option] of cfg.modelOptions.entries()) {
    const window = option.windowTokens ?? c.windowTokens
    if (models.has(option.name) || (option.maxInputTokens ?? 0) > window || window <= c.outputReserveTokens) {
      ctx.addIssue({ code: 'custom', path: ['modelOptions', i], message: '重复模型或窗口过小' })
    }
    models.add(option.name)
  }
  const seen = new Set<string>()
  for (const section of ['mcpServers', 'tools'] as const) {
    cfg[section].forEach(({ name }, i) => {
      if (seen.has(name)) {
        ctx.addIssue({ code: 'custom', path: [section, i, 'name'], message: '名称重复' })
      }
      seen.add(name)
    })
  }
}).transform(cfg => {
  const catalog = cfg.modelOptions.map(option => ({
    ...option, windowTokens: option.windowTokens ?? cfg.context.windowTokens,
    efforts: [...new Set(['default' as const, ...option.efforts])]
  }))
  if (!cfg.personalOnly && !catalog.some(option => option.name === cfg.models.main)) {
    catalog.unshift({ name: cfg.models.main, windowTokens: cfg.context.windowTokens, efforts: ['default'] })
  }
  return { ...cfg, modelOptions: catalog }
})

// Only the explicit local setup mode may start with no system provider.
export const ConfigSchema = z.preprocess(raw =>
  raw && typeof raw === 'object' && 'personalOnly' in raw && raw.personalOnly === true
    ? { protocol: 'openai', API_URL: '', API_KEY: '', models: { main: '' }, ...raw } : raw, schema)

export type RuntimeConfig = z.output<typeof ConfigSchema>
export interface ConfigLoader {
  load(projectRoot: string): Promise<Readonly<RuntimeConfig>>
}

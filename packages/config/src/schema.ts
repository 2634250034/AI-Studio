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

export const ConfigSchema = z.strictObject({
  API_KEY: value,
  API_URL: endpoint,
  protocol: z.enum(['openai', 'anthropic']),
  models: z.strictObject({
    main: value, light: value.optional(),
    compressor: value.optional(), judge: value.optional()
  }),
  context: z.strictObject({
    compressionThresholdTokens: positive,
    windowTokens: positive,
    outputReserveTokens: positive
  }).default({ compressionThresholdTokens: 12000, windowTokens: 16384, outputReserveTokens: 2048 }),
  agent: z.strictObject({
    maxSteps: positive.max(64), timeoutMs: positive.max(600000)
  }).default({ maxSteps: 8, timeoutMs: 90000 }),
  trace: z.strictObject({
    enabled: z.boolean(), logLevel: z.enum(['silent', 'error', 'warn', 'info', 'debug'])
  }).default({ enabled: true, logLevel: 'info' }),
  pricingUsdPerMillion: z.record(value, price).default({}),
  mcpServers: z.array(mcp).default([]),
  tools: z.array(httpTool).default([])
}).superRefine((cfg, ctx) => {
  const c = cfg.context
  if (c.compressionThresholdTokens + c.outputReserveTokens >= c.windowTokens) {
    ctx.addIssue({ code: 'custom', path: ['context'], message: '窗口须留出提示词空间' })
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
})

export type RuntimeConfig = z.output<typeof ConfigSchema>
export interface ConfigLoader {
  load(projectRoot: string): Promise<Readonly<RuntimeConfig>>
}

# 运行配置与加载器设计

[模板](../config.example.json)供核对字段，含占位符，禁止直接用于请求。现有私有文件已包含两个凭据字段。保留它们，另需确认协议及主模型。启动器不覆盖文件、不推断协议、不自动试发请求。主服务和 Eval 都从项目根目录读取同一份配置。

## 建议的 Zod 4 契约

以下为设计期可校验的 Schema。阶段 2 再实现文件读取与错误映射。首版每个进程只启用一个协议和一组凭据，可为各任务指定不同模型。未填写的辅助模型回退到主模型，示例里不用的占位字段应删除。

```ts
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

const connection = {
  name,
  enabled: z.boolean(),
  timeoutMs: positive,
  headers: z.record(z.string(), value).optional()
}
const mcp = z.discriminatedUnion('transport', [
  z.strictObject({ ...connection, transport: z.literal('http'), url: endpoint }),
  z.strictObject({
    name, enabled: z.boolean(), timeoutMs: positive,
    transport: z.literal('stdio'), command: value,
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
    compressionThresholdTokens: positive.optional(),
    compressionThresholdRatio: z.number().gt(0).lt(1).default(0.8),
    windowTokens: positive,
    outputReserveTokens: positive
  }).default({ compressionThresholdRatio: 0.8, windowTokens: 16384, outputReserveTokens: 2048 }),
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
  if ((c.compressionThresholdTokens ?? 0) + c.outputReserveTokens >= c.windowTokens) {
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
```

## 加载与边界

1. **固定入口**　由服务端启动文件定位工作区根，显式传递给加载器。禁止从 HTTP 参数、浏览器构建变量或当前工作目录猜测文件路径。模板不能作为回退。启动和 CLI 各读取一次，修改后重启。
2. **失败即停**　先读 UTF-8，再解析 JSON 并做严格校验。缺文件、不可读、格式错、字段错分别返回固定错误码。仅输出已知字段路径和修复提示，不输出原始异常、未知字段名、值或整份对象。例如 `CONFIG_INVALID · models.main 缺失`。原两字段配置应同时提示 `protocol` 和 `models.main`，禁止直接覆盖原文件。校验通过才创建外部客户端、启动进程或监听端口。
3. **按需分发**　递归冻结配置。仅适配器拿到凭据，浏览器只能获取允许展示的模型标识和运行状态。OpenAI 适配器接收协议基础路径，Anthropic 适配器按该 SDK 的路径规则配置，禁止把具体请求路径拼两次。阶段 2 对两种路径做本地测试。切换协议需重启。
4. **预算与费用**　窗口取各启用模型均能支持的保守值，模板只是初始建议。发送前还要扣除静态提示、工具和动态层的实际预算。价格按实际模型名配置，单位为美元每百万 Token。缓存读单价只用于明确区分出的缓存读量。无法拆分计费项或缺少必要价格时费用记为未知。用量以供应商报告为准。
5. **追踪开关**　默认开启完整脱敏追踪。关闭时仍保留每轮 ID、父子关系、状态和计时，载荷只保留无敏感内容的必要元数据和省略标记，Debug 明示详情不可用。日志级别独立控制，不影响脱敏。Eval 要求完整追踪，关闭时在执行前提示。
6. **扩展边界**　阶段 2 遇到已启用但尚未支持的外部接入须报错。阶段 3 先校验配置，再检查与内置、远端工具的最终名称冲突。JSON Schema 对象须经严格方言及关键字检查，禁用远程引用；仅接受能可靠映射到 Zod 的子集，不支持的约束拒绝注册。无出参声明的外部工具需补充输出契约后才能开放。Skill 只引用逻辑权限，具体绑定在服务端注册时解析。
7. **执行权限**　远端请求仅能使用配置中已启用的固定目标，禁止自动跟随重定向和模型覆盖鉴权。标准输入输出传输仅启动用户配置的程序及参数，禁用 shell，不继承无关秘密。运行期限取工具和整轮剩余时间的较小值。普通 HTTP、MCP 及模型输出都在进入下一层前校验。

## 设计验收

- 模板直接校验应失败，替换为合成值应通过。保留必填字段并省略可选组时检查默认值。
- 未知字段、缺主模型、非正整数、超预算、重复名称、无效地址和占位符均应失败。
- 阶段 2 再验证真实文件读取、错误脱敏、两个启动入口的一致性与浏览器构建产物隔离。

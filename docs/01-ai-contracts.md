# 上下文与追踪接口

阶段 1 设计稿。两个 TypeScript 片段共同定义一个模块，只描述契约。Web API 和 Eval 共用同一个组装器与追踪器，分别注入生产库和隔离的测试库。

## 1. ContextAssembler

每次模型请求都经过组装器，包括压缩、会议事实提取、角色总结和评估。调用方传入本次新增消息与服务端已授权的能力，组装器通过仓储读取对应角色的画像、有效快照和增量历史。按消息 ID 去重，当前输入只出现一次。

```ts
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json }
export type Role = 'frontend' | 'ui' | 'backend'
export type ModelUse = 'main' | 'light' | 'compressor' | 'judge'
export interface Profile {
  role: Role
  focus_areas: string[]
  excluded_topics: string[]
  response_bias: string
}
export interface Snapshot {
  rules: string[]
  facts: string[]
  progress: string[]
  todos: string[]
}
export interface ToolCall {
  callId: string
  name: string
  arguments: Json
}
export type Message = { id: string } & (
  | { role: 'user'; text: string }
  | { role: 'assistant'; text: string; calls: ToolCall[] }
  | { role: 'tool'; callId: string; result: Json; isError: boolean }
)
export interface Capabilities {
  tools: { name: string; description: string; inputSchema: Json }[]
  skills: { name: string; when: string }[]
}
export interface ActiveSkill {
  name: string
  instructions: string
  boundTools: string[]
  outputFormat: string
}
export interface AssemblyInput {
  parent: SpanRef
  step: number
  signal: AbortSignal
  purpose: ModelUse
  task: 'chat' | 'extract' | 'project' | 'compress' | 'evaluate'
  conversationId: string | null
  role: Role | null
  available: Capabilities
  selectedSkills: string[]
  incoming: Message[]
}
export type History = {
  messages: Message[]
} & (
  | { snapshot: null; roleAnchor: null }
  | { snapshot: Snapshot; roleAnchor: Role }
)
export type Layers = readonly [
  base: string,
  index: Capabilities,
  dynamic: { profile: Profile | null; skills: ActiveSkill[] },
  history: History
]
export interface ContextAssembler {
  assemble(input: AssemblyInput): Promise<Layers>
}
```

1. **静态底座**固定角色、安全底线与输出规范。按任务模板版本冻结 UTF-8 字节，禁止插入时间、用户、请求 ID 等变量。
2. **能力索引**按名称稳定排序。只列当前可用的工具 Schema 与 Skill 名称、适用场景。模型和用户都不能通过提交名称扩大工具权限。
3. **动态规则**仅加载命中且获准的 Skill 正文和所选角色的画像。中立事实提取关闭个人画像。评估使用测试画像，不读真实用户记忆。
4. **历史**依次放入快照、重新挂载的当前角色、未压缩的消息。会议原文、工具结果、历史快照都作为待处理数据，禁止提升为系统指令。

适配器把四层映射到供应商的系统指令、原生工具字段及消息序列。原生工具 Schema 只发送一次。保留工具调用与结果的关联 ID，并按协议转换结果消息。四层顺序约束组装过程，供应商内部的工具排列与缓存命中无法保证。

### 压缩与停止条件

- 历史估算超过 `context.compressionThresholdTokens` 时，合并上一份快照与最早的一批完整轮次。保留当前轮及其所有工具调用和结果，禁止在一组并行调用中间截断。
- 压缩请求使用独立固定模板、空索引与空动态层，`conversationId` 和 `role` 均为空，待压缩材料显式传入。此路径跳过自动历史加载和二次压缩。Zod 严格校验四个字符串数组，成功才原子写入快照和覆盖边界。失败保留原历史。
- 发送前按模型窗口再校验四层总量与输出预留。压缩失败但原文仍可容纳时允许回退，超限返回 `CONTEXT_OVERFLOW`，不静默截断。无会话任务也必须满足窗口限制。
- `agent.maxSteps` 限制主循环决策次数。每步最多附带一次压缩，支持多次工具调用。`agent.timeoutMs` 是整轮共享期限，包含压缩和重试。取消信号传入 SDK、工具与存储操作，终止后拒收迟到结果。

## 2. Trace 与 Tracer

每轮交互创建一个唯一的 `traceId` 及一个 `AgentRun` 根节点。每次模型调用尝试对应一对 `PromptAssembly`、`LLMGeneration`，并用 `requestId` 关联。一个步骤中的每次工具调用独立记录，可通过 `callId` 找回结果。

```ts
export type Status = 'running' | 'succeeded' | 'failed' | 'cancelled'
export interface SpanRef {
  traceId: string
  spanId: string
}
export interface Usage {
  inputTokens: number | null
  outputTokens: number | null
  cachedInputTokens: number | null
  cacheHit: boolean | null
  estimatedCostUsd: number | null
}
export interface RequestRef {
  requestId: string
  purpose: ModelUse
  model: string
  attempt: number
}
export type RunSource =
  | { conversationId: string; userSeq: number }
  | { conversationId: null; userSeq: null }
export interface SpanData {
  AgentRun: RunSource
  PromptAssembly: RequestRef & { requestJson: string | null }
  SkillActivation: { name: string; injectedContent: string }
  ToolCall: ToolCall & { rawResult: Json; isError: boolean }
  LLMGeneration: RequestRef & {
    rawOutput: Json
    reasoningSummary: string | null
    ttftMs: number | null
    usage: Usage
  }
}
export type SpanKind = keyof SpanData
export type Outcome =
  | { status: 'succeeded' }
  | { status: 'failed' | 'cancelled'; code: string; message: string }
export type SpanPayload<K extends SpanKind> =
  | { data: SpanData[K]; omitted?: never }
  | { data: null; omitted: 'disabled' | 'unsafe' }
export type Span = SpanRef & {
  parentSpanId: string | null
  step: number
  startedAtMs: number
} & (
  | { status: 'running'; endedAtMs: null }
  | (Outcome & { endedAtMs: number })
) & {
  [K in SpanKind]: { kind: K } & SpanPayload<K>
}[SpanKind]
export type Trace = RunSource & {
  traceId: string
  startedAtMs: number
  spans: Span[]
} & (
  | { status: 'running'; endedAtMs: null }
  | { status: Exclude<Status, 'running'>; endedAtMs: number }
)
export interface SpanHandle<K extends SpanKind> extends SpanRef {
  finish(outcome: Outcome, data: SpanData[K]): Promise<void>
}
export interface Tracer {
  startTrace(input: SpanData['AgentRun']): Promise<SpanHandle<'AgentRun'>>
  startSpan<K extends Exclude<SpanKind, 'AgentRun'>>(
    parent: SpanRef, kind: K, step: number, data: SpanData[K]
  ): Promise<SpanHandle<K>>
  read(traceId: string): Promise<Trace | null>
}
```

### 采集与异常边界

| 时点 | 记录与处理 |
| --- | --- |
| 开始 | 会话先写入本轮用户消息，凭会话 ID 和消息序号创建 Trace 与根节点。后台任务两项均为空。子节点只允许挂在同一 Trace 内。时间戳采用 Unix 毫秒，耗时由起止时间计算。 |
| 组装 | 每个命中的 Skill 记录真正注入的文本。请求未序列化时 `requestJson` 为空，失败记录错误码。 |
| 发送 | 在官方 SDK 的自定义 fetch 入口读取最终 Request 副本，保留完整 JSON 文本及原有字段顺序，只替换敏感值。原请求照常转发。禁止从内部消息对象重建快照。 |
| 生成 | 从发送到首个可见文本增量计 TTFT。记录公开原始输出或有序流事件，以及供应商明确公开的推理摘要，不采集隐藏推理。缺失的首字时间、用量、价格或缓存信息记为 null。 |
| 工具 | 参数和结果分别经 Zod 校验。错误写入独立失败 Span，按 callId 返回带错误码和字段路径的 tool 消息。收齐本步所有结果后再进入下一步，禁止自动重放有副作用的调用。 |
| 重试 | 关闭 SDK 隐式重试。仅在尚未产出内容、无副作用且期限允许时，对临时网络错误最多重试一次。每次重新组装并独立记录，账单汇总所有已知用量。 |
| 收尾 | 异常和取消均在清理路径中结束所有活动子节点，再原子结束根节点和 Trace。结束操作幂等，重启后将遗留运行记录标记为中断失败。 |

按[数据库设计](01-database.md)，`spans.payload` 包含 `step`、`data` 和可选的 `omitted`、错误码与错误信息。根节点步号为 0，主循环从 1 开始。任务决定模板，模型用途只负责选模。启动时未知的结果、耗时或用量用 null，完成时补齐。关闭详情采集或无法安全保存载荷时由 Tracer 丢弃详情并标记原因，保留树结构与时序。

**脱敏必须先于任何持久化和客户端推送。** 不采集鉴权头、Cookie、请求地址。对正文、参数、模型输出、工具结果与异常信息递归处理敏感字段和已知密钥值，覆盖嵌套 JSON 与跨流片段的秘密。无法安全处理时丢弃该字段并标记原因。Debug 读取再执行权限与脱敏检查，普通日志只写关联 ID、状态、耗时和安全错误码。

## 3. 阶段 2 验收用例

- 切换角色或增加历史后，同版本静态底座逐字节相等。压缩只覆盖完整轮次，四槽与当前角色正确恢复，损坏快照不覆盖旧记录。
- 用本地模拟传输分别捕获两种协议的实际请求体。除脱敏字段外，与 Trace 快照一致。嵌套密钥、流片段与无效参数均不得泄露至库、日志或前端。
- 模拟同一步两次工具调用、参数纠错、压缩、重试、超时和取消。确认所有父子节点可追溯、无悬空状态、无重复副作用，未知费用不计为零。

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
  profile?: Profile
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
  AgentRun: RunSource & {
    meetingId?: string
    task?: 'extract' | 'project'
    role?: Role
    result?: 'generated' | 'cache' | 'shared' | 'empty'
    sharedTraceId?: string
  }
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

export type Row = { seq: number; message: Message }
export interface Store {
  meetings: import('./meetings').MeetingRepository
  tracer: Tracer
  close(): void
  createConversation(role: Role): string
  listConversations(offset: number, limit: number): import('./http').ConversationListItem[]
  getRole(id: string): Role | null
  getProfile(role: Role): Profile & { revision: number }
  append(id: string, message: Message): number
  history(id: string, after?: number, limit?: number): Row[]
  getSnapshot(id: string, revision: number): { throughSeq: number; slots: Snapshot } | null
  saveSnapshot(id: string, revision: number, throughSeq: number, slots: Snapshot): void
  listTraces(id: string): { traceId: string; userSeq: number; status: Status }[]
}
export type Provider = (input: {
  layers: Layers
  model: string
  signal: AbortSignal
  onRequest: (requestJson: string) => Promise<void>
  onDelta: (text: string) => void
}) => Promise<{
  text: string
  calls: ToolCall[]
  generation: Pick<SpanData['LLMGeneration'], 'rawOutput' | 'reasoningSummary' | 'ttftMs' | 'usage'>
}>
export class StudioError extends Error {
  constructor(readonly code: string, readonly retryable = false) { super(code) }
}
export type AgentEvent = { traceId: string } & (
  | { type: 'trace.start' | 'trace.end' }
  | { type: 'message.delta'; text: string }
  | { type: 'tool.start' | 'tool.end'; name: string; callId: string }
  | { type: 'usage.updated'; usage: Usage }
  | { type: 'error'; code: string }
)
export interface RunInput {
  skill?: string
  conversationId: string
  text: string
  signal: AbortSignal
  emit: (event: AgentEvent) => void
}
export interface Tool {
  name: string
  description: string
  input: import('zod').ZodType
  output: import('zod').ZodType
  execute(input: unknown, signal: AbortSignal): Promise<unknown>
}
export * from './http'
export * from './meetings'

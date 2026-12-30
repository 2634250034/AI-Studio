export type Json = null | boolean | number | string | Json[] | { [key: string]: Json }
export type Role = 'frontend' | 'ui' | 'backend'
export type ModelUse = 'main' | 'light' | 'compressor' | 'judge'
export type ReviewMode = 'auto' | 'manual' | 'readonly'
export type Effort = 'default' | 'low' | 'medium' | 'high'
export type ToolSource = 'builtin' | 'http' | 'mcp'
export type Binding = { botId?: string; mode: 'project' | 'workflow' | 'legacy'; projectId: string | null }
export interface Project {
  id: string
  name: string
  path: string
  createdAt: number
  conversationCount: number
  defaultBotId?: string | null
  baselineBranch?: string | null
  protectLargeFiles?: boolean
  executionMode?: ReviewMode | null
  trusted?: boolean
}
export interface WorkspaceInfo {
  main: string
  modelOptions: {
    name: string
    brand?: import('./models').ApiPreset
    source?: import('./models').LoginService
    displayName?: string
    label?: string
    efforts: Effort[]
    windowTokens: number
    maxInputTokens?: number
    inputBudget?: number
    compressionAt?: number
  }[]
  skills: { name: string; when: string; roles: Role[] }[]
  meetingSkills?: { name: string; when: string }[]
  reviewDefault: ReviewMode
  projectReviewDefault?: ReviewMode
}
export interface Quota {
  provider: { status: 'available' | 'unconfigured' | 'unavailable'; remaining: number | null; unit: string }
  local: { used: number; unknown: number; budget: number | null; remaining: number | null; resetsAt: number }
  asOf: number
}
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
  thoughtSignature?: string
  callId: string
  name: string
  arguments: Json
}
export type Message = { id: string } & (
  | { role: 'user'; text: string; attachments?: import('./attachments').Attachment[]; action?: 'regenerate' | 'continue' }
  | { role: 'assistant'; text: string; calls: ToolCall[]; partial?: true }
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
export type BotStage = '分派' | '协作' | '验收' | '返工' | '复验'
export interface AssemblyInput {
  stage?: BotStage
  instruction?: string
  bot?: import('./bots').BotContext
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
  forceCompress?: boolean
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
  dynamic: { bot?: import('./bots').BotContext; profile: Profile | null; skills: ActiveSkill[] },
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
  stage?: BotStage
  effort?: Effort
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
  PromptAssembly: RequestRef & { requestJson: string | null; context?: { used: number; limit: number } }
  SkillActivation: { name: string; injectedContent: string }
  ToolCall: ToolCall & { command?: string; passed?: boolean; rawResult: Json; isError: boolean; source?: ToolSource
    review?: ReviewMode; decision?: 'approved' | 'rejected' }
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
  bots: import('./bots').BotRepository
  collaboration: import('./collaboration').CollaborationRepository
  forUser(user: import('./collaboration').User): Store
  progress: import('./progress').ProgressRepository
  meetings: import('./meetings').MeetingRepository
  tracer: Tracer
  fileChanges: import('./fileChanges').FileJournal
  tasks: import('./tasks').TaskRepository
  authSessions: import('./authSessions').AuthSessionRepository
  close(): void
  createConversation(role: Role, binding?: Binding): string
  getBinding(id: string): Binding | null
  bindProject(id: string, projectId: string): void
  listProjects(): Project[]
  setExecutionMode(id: string, mode: ReviewMode): void
  addProject(name: string, path: string, options?: import('./projectOptions').ProjectOptions): Project
  tokenUsage(fromMs: number, toMs: number): { used: number; unknown: number }
  listConversations(offset: number, limit: number, filter?: { projectId?: string; mode?: 'workflow' | 'legacy' }): import('./http').ConversationListItem[]
  getRole(id: string): Role | null
  getProfile(role: Role): Profile & { revision: number }
  append(id: string, message: Message): number
  history(id: string, after?: number, limit?: number): Row[]
  getSnapshot(id: string, revision: number): { throughSeq: number; slots: Snapshot } | null
  saveSnapshot(id: string, revision: number, throughSeq: number, slots: Snapshot): void
  listTraces(id: string): { traceId: string; userSeq: number; status: Status; changes?: import('./fileChanges').FileChange[] }[]
}
export type Provider = (input: {
  layers: Layers
  model: string
  effort?: Effort
  maxOutputTokens?: number
  signal: AbortSignal
  resolveAttachment?: import('./attachments').AttachmentResolver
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
  | { type: 'message.delta'; text: string; requestId?: string }
  | { type: 'tool.start' | 'tool.end'; terminalId?: string; command?: string; passed?: boolean; name: string; callId: string; source?: ToolSource; isError?: boolean; errorCode?: string; durationMs?: number }
  | { type: 'context.updated'; stage?: BotStage; requestId: string; durationMs: number; attempt: number; effort: Effort; used: number; limit: number; model: string }
  | { type: 'skill.activated'; name: string }
  | { type: 'review.requested'; requestId: string; callId: string; name: string; source: ToolSource; arguments: Json }
  | { type: 'review.resolved'; requestId: string; approved: boolean }
  | { type: 'reasoning.summary'; text: string }
  | { type: 'usage.updated'; requestId: string; usage: Usage; ttftMs: number | null; durationMs: number }
  | { type: 'file.changed'; change: import('./fileChanges').FileChange }
  | { type: 'error'; code: string }
)
export interface RunInput {
  followUp?: { traceId: string; action: 'regenerate' | 'continue' }
  model?: string
  effort?: Effort
  review?: ReviewMode
  skill?: string
  conversationId: string
  text: string
  attachments?: import('./attachments').Attachment[]
  signal: AbortSignal
  emit: (event: AgentEvent) => void
}
export interface Tool {
  requiresReview?: boolean
  emitsFileChange?: boolean
  commandPreview?: (input: unknown) => string
  access?: 'read' | 'write' | 'check' | 'asset' | 'git'
  source?: ToolSource
  name: string
  description: string
  input: import('zod').ZodType
  output: import('zod').ZodType
  execute(input: unknown, signal: AbortSignal, span?: SpanRef): Promise<unknown>
}
export * from './attachments'
export * from './fileChanges'
export * from './http'
export * from './meetings'
export * from './progress'
export * from './collaboration'
export * from './models'
export * from './bots'
export * from './projectOptions'
export * from './tasks'
export * from './authSessions'

export type GenerationTaskStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled'
export interface GenerationTaskSummary {
  taskId: string
  conversationId: string
  traceId: string | null
  status: GenerationTaskStatus
  text: string
  answer: string
  model: string
  startedAtMs: number
  updatedAtMs: number
  endedAtMs: number | null
  errorCode?: string
}
export interface GenerationTaskRecord extends GenerationTaskSummary {
  events: AgentEvent[]
}

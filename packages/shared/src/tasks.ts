import type { AgentEvent, GenerationTaskRecord, GenerationTaskStatus, GenerationTaskSummary } from './index'

export interface TaskRepository {
  create(input: { taskId: string; conversationId: string; text: string; model: string }): GenerationTaskSummary
  append(taskId: string, event: AgentEvent): GenerationTaskRecord
  finish(taskId: string, status: Exclude<GenerationTaskStatus, 'queued' | 'running'>, errorCode?: string): GenerationTaskSummary
  get(taskId: string): GenerationTaskRecord | null
  list(conversationId: string): GenerationTaskSummary[]
}

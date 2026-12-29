import { randomUUID } from 'node:crypto'
import type { Provider, RunInput, Store, GenerationTaskRecord, GenerationTaskSummary, AgentEvent } from '@studio/shared'
import { StudioError } from '@studio/shared'

type Subscriber = (event: AgentEvent | null, seq: number) => void
interface Job {
  controller: AbortController
  subscribers: Set<Subscriber>
  pendingText: string
  pendingEvent?: Extract<AgentEvent, { type: 'message.delta' }>
  flushTimer?: ReturnType<typeof setTimeout>
}

export class GenerationManager {
  private readonly jobs = new Map<string, Job>()
  constructor(private readonly stores: Set<Store> = new Set()) {}

  start(runtime: { run(input: RunInput): Promise<void> }, store: Store, input: Omit<RunInput, 'signal' | 'emit'> & { model?: string }, subscriber?: Subscriber) {
    const taskId = randomUUID()
    const task = store.tasks.create({ taskId, conversationId: input.conversationId, text: input.text, model: input.model ?? 'default' })
    const job: Job = { controller: new AbortController(), subscribers: new Set(), pendingText: '' }
    this.jobs.set(taskId, job)
    this.stores.add(store)
    if (subscriber) job.subscribers.add(subscriber)
    void this.execute(taskId, runtime, store, input, job)
    return task
  }

  get(store: Store, taskId: string) { return store.tasks.get(taskId) }

  isLive(taskId: string) { return this.jobs.has(taskId) }

  cancel(store: Store, taskId: string) {
    const record = store.tasks.get(taskId)
    if (!record) throw new StudioError('NOT_FOUND')
    const job = this.jobs.get(taskId)
    if (!job) return { ok: true, cancelled: false }
    job.controller.abort(new StudioError('AGENT_CANCELLED'))
    return { ok: true, cancelled: true }
  }

  subscribe(store: Store, taskId: string, subscriber: Subscriber, after = 0) {
    const record = store.tasks.get(taskId)
    if (!record) throw new StudioError('NOT_FOUND')
    const job = this.jobs.get(taskId)
    if (!job && record.status === 'running') {
      store.tasks.finish(taskId, 'failed', 'SERVER_RESTARTED')
      throw new StudioError('TASK_INTERRUPTED')
    }
    for (const [index, event] of record.events.slice(after).entries()) subscriber(event, index + after + 1)
    if (!job || record.status === 'succeeded' || record.status === 'failed' || record.status === 'cancelled') {
      subscriber(null, record.events.length)
      return () => {}
    }
    job.subscribers.add(subscriber)
    return () => job.subscribers.delete(subscriber)
  }

  close() {
    for (const job of this.jobs.values()) job.controller.abort(new StudioError('AGENT_CANCELLED'))
    this.jobs.clear()
  }

  private async execute(taskId: string, runtime: { run(input: RunInput): Promise<void> }, store: Store,
    input: Omit<RunInput, 'signal' | 'emit'>, job: Job) {
    let terminal: GenerationTaskSummary | null = null
    const persist = (event: AgentEvent) => {
      const record = store.tasks.append(taskId, event)
      const current = record.events.at(-1)!
      for (const subscriber of [...job.subscribers]) subscriber(current, record.events.length)
      if (event.type === 'trace.end') terminal = store.tasks.finish(taskId, 'succeeded')
      if (event.type === 'error') terminal = store.tasks.finish(taskId, event.code === 'AGENT_CANCELLED' ? 'cancelled' : 'failed', event.code)
      if (terminal) for (const subscriber of [...job.subscribers]) subscriber(null, record.events.length)
    }
    const flush = () => {
      if (!job.pendingText || !job.pendingEvent) return
      persist({ ...job.pendingEvent, text: job.pendingText })
      job.pendingText = ''
      job.pendingEvent = undefined
      if (job.flushTimer) { clearTimeout(job.flushTimer); job.flushTimer = undefined }
    }
    const emit = (event: AgentEvent) => {
      if (event.type === 'message.delta') {
        job.pendingText += event.text
        job.pendingEvent ??= event
        if (!job.flushTimer) job.flushTimer = setTimeout(flush, 80)
        return
      }
      flush()
      persist(event)
    }
    try {
      await runtime.run({ ...input, signal: job.controller.signal, emit })
      if (!terminal) terminal = store.tasks.finish(taskId, 'succeeded')
    } catch (error) {
      if (!terminal) terminal = store.tasks.finish(taskId, job.controller.signal.aborted ? 'cancelled' : 'failed', error instanceof StudioError ? error.code : 'AGENT_ERROR')
    } finally {
      flush()
      if (job.flushTimer) clearTimeout(job.flushTimer)
      for (const subscriber of [...job.subscribers]) subscriber(null, store.tasks.get(taskId)?.events.length ?? 0)
      this.jobs.delete(taskId)
    }
  }
}

import { afterEach, expect, it } from 'vitest'
import { openDatabase } from '@studio/database'
import { GenerationManager } from '../src/tasks/manager'

const stores: ReturnType<typeof openDatabase>[] = []
afterEach(() => { for (const store of stores.splice(0)) store.close() })

it('continues a generation after the first subscriber disconnects and replays events to a refreshed page', async () => {
  const store = openDatabase(':memory:', { details: true, sanitize: value => value })
  stores.push(store)
  const conversationId = store.createConversation('frontend', { mode: 'workflow', projectId: null })
  const manager = new GenerationManager()
  const runtime = { async run(input: any) {
    input.emit({ type: 'trace.start', traceId: 'trace-1' })
    await new Promise(resolve => setTimeout(resolve, 30))
    input.emit({ type: 'message.delta', traceId: 'trace-1', text: 'done' })
    input.emit({ type: 'trace.end', traceId: 'trace-1' })
  } }
  const first: string[] = []
  const task = manager.start(runtime, store, { conversationId, text: 'question', model: 'demo' })
  const unsubscribe = manager.subscribe(store, task.taskId, (event) => { if (event) first.push(event.type) })
  unsubscribe()
  await new Promise(resolve => setTimeout(resolve, 60))
  expect(store.tasks.get(task.taskId)?.status).toBe('succeeded')
  expect(store.tasks.get(task.taskId)?.answer).toBe('done')
  const replay: string[] = []
  manager.subscribe(store, task.taskId, event => { if (event) replay.push(event.type) })
  expect(replay).toEqual(['trace.start', 'message.delta', 'trace.end'])
  const resumed: string[] = []
  manager.subscribe(store, task.taskId, event => { if (event) resumed.push(event.type) }, 1)
  expect(resumed).toEqual(['message.delta', 'trace.end'])
  expect(first).toContain('trace.start')
})

it('coalesces high-frequency text deltas before persisting while preserving final text', async () => {
  const store = openDatabase(':memory:', { details: true, sanitize: value => value })
  stores.push(store)
  const conversationId = store.createConversation('frontend', { mode: 'workflow', projectId: null })
  const manager = new GenerationManager()
  const runtime = { async run(input: any) {
    input.emit({ type: 'trace.start', traceId: 'trace-2' })
    for (let i = 0; i < 100; i++) input.emit({ type: 'message.delta', traceId: 'trace-2', text: 'x' })
    input.emit({ type: 'trace.end', traceId: 'trace-2' })
  } }
  const task = manager.start(runtime, store, { conversationId, text: 'question', model: 'demo' })
  await new Promise(resolve => setTimeout(resolve, 20))
  const record = store.tasks.get(task.taskId)!
  expect(record.answer).toBe('x'.repeat(100))
  expect(record.events.filter(event => event.type === 'message.delta')).toHaveLength(1)
})

import { randomUUID } from 'node:crypto'
import { StudioError, type Outcome, type RunInput, type Tool } from '@studio/shared'
import { createReviews } from './agent/reviews'
import { failure } from './agent/control'
import { generate, type ModelDependencies } from './agent/generate'
import { createToolset } from './agent/tools'
import { createSkillRegistry } from './skills'

export function createRuntime(dependencies: ModelDependencies & {
  tools?: Tool[]
  resolve?: (model?: string) => Pick<ModelDependencies, 'provider' | 'config'>
}) {
  const { store } = dependencies
  const skills = dependencies.skills ?? createSkillRegistry()
  const registered = dependencies.tools ?? []
  const allTools = createToolset(registered)
  const reviews = createReviews()
  const busy = new Set<string>()

  async function run({
    conversationId, text, skill, signal: client, emit,
    model: requested, effort = 'default', review = dependencies.config.reviewDefault
  }: RunInput) {
    const role = store.getRole(conversationId)
    if (!role) throw new StudioError('NOT_FOUND')
    const binding = store.getBinding(conversationId)
    if (!binding || binding.mode === 'legacy' || (binding.mode === 'project' && !binding.projectId)) {
      throw new StudioError('PROJECT_REQUIRED')
    }
    const target = dependencies.resolve?.(requested) ?? dependencies
    const { config } = target
    const model = requested ?? config.models.main
    const option = config.modelOptions.find(item => item.name === model)
    if (!option) throw new StudioError('INVALID_MODEL')
    if (!option.efforts.includes(effort)) throw new StudioError('INVALID_EFFORT')
    if (review !== 'manual' && review !== 'auto') throw new StudioError('INVALID_REVIEW')
    if (busy.has(conversationId)) throw new StudioError('CONVERSATION_BUSY')
    const selected = skills.route(text, role, skill)
    const tools = selected
      ? createToolset(registered.filter(tool => selected.boundTools.includes(tool.name)))
      : allTools
    const available = { tools: tools.index, skills: skills.index('chat', role) }
    busy.add(conversationId)
    const controller = new AbortController()
    const { signal } = controller
    const cancel = () => controller.abort(new StudioError('AGENT_CANCELLED'))
    if (client.aborted) cancel()
    client.addEventListener('abort', cancel, { once: true })
    const timer = setTimeout(() => controller.abort(new StudioError('AGENT_TIMEOUT')), config.agent.timeoutMs)
    try {
      const userSeq = store.append(conversationId, { id: randomUUID(), role: 'user', text })
      const source = { conversationId, userSeq }
      const root = await store.tracer.startTrace(source)
      const { traceId } = root
      let outcome: Outcome = { status: 'succeeded' }
      try {
        emit({ type: 'trace.start', traceId })
        for (let step = 1; ; step++) {
          signal.throwIfAborted()
          if (step > config.agent.maxSteps) throw new StudioError('MAX_STEPS')
          const answer = await generate({ ...target, store, skills }, {
            parent: root, step, signal, task: 'chat', purpose: 'main', conversationId, role,
            available, selectedSkills: selected ? [selected.name] : [], incoming: []
          }, emit, { model, effort })
          signal.throwIfAborted()
          const { calls } = answer
          if (new Set(calls.map(call => call.callId)).size !== calls.length) {
            throw new StudioError('DUPLICATE_CALL_ID')
          }
          store.append(conversationId, { id: randomUUID(), role: 'assistant', text: answer.text, calls })
          if (!calls.length) break
          for (const call of calls) {
            signal.throwIfAborted()
            const result = await tools.invoke(call, store.tracer, root, step, signal, emit,
              review === 'manual' ? reviews.request : undefined)
            signal.throwIfAborted()
            store.append(conversationId, result)
          }
        }
      } catch (error) {
        outcome = failure(error, signal)
      }
      await root.finish(outcome, source)
      emit(outcome.status === 'succeeded'
        ? { type: 'trace.end', traceId }
        : { type: 'error', code: outcome.code, traceId })
    } finally {
      clearTimeout(timer)
      client.removeEventListener('abort', cancel)
      busy.delete(conversationId)
    }
  }
  return { run, review: reviews.review }
}

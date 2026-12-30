import { collaborate, collaborators, planInstruction } from './agent/collaboration'
import { randomUUID } from 'node:crypto'
import { BotIdentity, StudioError, type AssemblyInput, type Bot, type Outcome, type RunInput, type Tool } from '@studio/shared'
import { createCalibration } from './context/tokens'
import { createReviews } from './agent/reviews'
import { failure } from './agent/control'
import { generate, type ModelDependencies } from './agent/generate'
import { createToolset } from './agent/tools'
import { createSkillRegistry } from './skills'

export function createRuntime(dependencies: ModelDependencies & {
  tools?: Tool[]
  projectTools?: (projectId: string, conversationId: string) => Tool[]
  dynamicTools?: () => Tool[]
  resolve?: (model?: string, bot?: Bot) => Pick<ModelDependencies, 'provider' | 'config'>
}) {
  const { store } = dependencies
  const skills = dependencies.skills ?? createSkillRegistry()
  const registered = dependencies.tools ?? []
  const allTools = createToolset(registered)
  const reviews = createReviews()
  const calibration = createCalibration()
  const busy = new Set<string>()

  function validate({ conversationId, model: requested, effort = 'default', review, skill, text, followUp }: Pick<RunInput, 'conversationId' | 'model' | 'effort' | 'review' | 'skill' | 'text' | 'followUp'>) {
    const role = store.getRole(conversationId)
    if (!role) throw new StudioError('NOT_FOUND')
    const binding = store.getBinding(conversationId)
    if (!binding || binding.mode === 'legacy' || (binding.mode === 'project' && !binding.projectId)) {
      throw new StudioError('PROJECT_REQUIRED')
    }
    const bot = binding.botId && binding.projectId ? store.bots.require(binding.botId, binding.projectId) : undefined
    const target = dependencies.resolve?.(requested, bot) ?? dependencies
    const model = requested ?? (bot && !dependencies.resolve ? bot.defaultModel : target.config.models.main)
    if (bot && !bot.models.includes(model)) throw new StudioError('INVALID_MODEL')
    if (bot?.collaboration) collaborators(bot, model, target)
    const option = target.config.modelOptions.find(item => item.name === model)
    if (!option) throw new StudioError('INVALID_MODEL')
    if (!option.efforts.includes(effort)) throw new StudioError('INVALID_EFFORT')
    const finalReview = review ?? (binding.mode === 'project' && dependencies.projectTools
      ? dependencies.config.projectReviewDefault : dependencies.config.reviewDefault)
    if (finalReview !== 'manual' && finalReview !== 'auto' && finalReview !== 'readonly') throw new StudioError('INVALID_REVIEW')
    if (followUp) {
      const last = store.listTraces(conversationId)[0]
      if (!last || last.traceId !== followUp.traceId || last.status === 'running') throw new StudioError('VERSION_CONFLICT')
      const question = store.history(conversationId, last.userSeq - 1, 1)[0]?.message
      if (question?.role !== 'user' || (followUp.action === 'regenerate' && text !== question.text)) throw new StudioError('INVALID_INPUT')
    }
    skills.route(text, role, skill, bot?.skills)
  }

  async function run({
    conversationId, text, attachments, skill, followUp, signal: client, emit,
    model: requested, effort = 'default', review
  }: RunInput) {
    validate({ conversationId, model: requested, effort, review, skill, text, followUp })
    const role = store.getRole(conversationId)
    if (!role) throw new StudioError('NOT_FOUND')
    const binding = store.getBinding(conversationId)
    if (!binding || binding.mode === 'legacy' || (binding.mode === 'project' && !binding.projectId)) {
      throw new StudioError('PROJECT_REQUIRED')
    }
    const bot = binding.botId && binding.projectId ? store.bots.require(binding.botId, binding.projectId) : undefined
    const target = dependencies.resolve?.(requested, bot) ?? dependencies
    const { config } = target
    const model = requested ?? (bot && !dependencies.resolve ? bot.defaultModel : config.models.main)
    if (bot && !bot.models.includes(model)) throw new StudioError('INVALID_MODEL')
    const option = config.modelOptions.find(item => item.name === model)
    if (!option) throw new StudioError('INVALID_MODEL')
    if (!option.efforts.includes(effort)) throw new StudioError('INVALID_EFFORT')
    const mode = binding.projectId && dependencies.projectTools
      ? store.listProjects().find(p => p.id === binding.projectId)?.executionMode : undefined
    if (mode === 'readonly' || (mode === 'manual' && review !== 'readonly')) review = mode
    review ??= mode ?? (binding.mode === 'project' && dependencies.projectTools
      ? dependencies.config.projectReviewDefault : dependencies.config.reviewDefault)
    if (review !== 'manual' && review !== 'auto' && review !== 'readonly') throw new StudioError('INVALID_REVIEW')
    if (busy.has(conversationId)) throw new StudioError('CONVERSATION_BUSY')
    let userAttachments = attachments
    if (followUp) {
      const last = store.listTraces(conversationId)[0]
      if (!last || last.traceId !== followUp.traceId || last.status === 'running') throw new StudioError('VERSION_CONFLICT')
      const question = store.history(conversationId, last.userSeq - 1, 1)[0]?.message
      if (question?.role !== 'user' || (followUp.action === 'regenerate' && text !== question.text)) {
        throw new StudioError('INVALID_INPUT')
      }
      if (followUp.action === 'regenerate' && !userAttachments?.length && question.attachments?.length) {
        userAttachments = question.attachments
      }
      // Replaying a turn must never silently repeat a write; continuing respects the configured review mode.
      if (followUp.action === 'regenerate' && review !== 'readonly') review = 'manual'
    }
    const selected = skills.route(text, role, skill, bot?.skills)
    function checkBot() {
      if (bot && binding?.projectId && store.bots.require(bot.id, binding.projectId).revision !== bot.revision) {
        throw new StudioError('BOT_UNAVAILABLE')
      }
    }
    const project = binding.projectId && binding.mode === 'project' && dependencies.projectTools
      ? dependencies.projectTools(binding.projectId, conversationId) : []
    const taken = new Set([...registered.map(tool => tool.name), ...project.map(tool => tool.name)])
    const dynamic = (dependencies.dynamicTools?.() ?? []).filter(tool => !taken.has(tool.name))
    const scoped = [...registered, ...dynamic, ...project].filter(tool => review !== 'readonly' || tool.access === 'read')
    const permitted = bot ? scoped.filter(tool => bot.tools.includes(tool.name) || (!!mode && project.includes(tool))).map(tool => ({
      ...tool, execute: (...args: Parameters<Tool['execute']>) => {
        checkBot()
        return tool.execute(...args)
      }
    })) : scoped
    const tools = selected
      ? createToolset(permitted.filter(tool => selected.boundTools.includes(tool.name)))
      : bot || project.length || dynamic.length || review === 'readonly' ? createToolset(permitted) : allTools
    const available = { tools: tools.index, skills: skills.index('chat', role).filter(s => !bot || bot.skills.includes(s.name)) }
    const context = bot && {
      ...BotIdentity.strip().parse(bot), id: bot.id, revision: bot.revision, memory: bot.projects[0].memory
    }
    const provider: ModelDependencies['provider'] = input => {
      checkBot()
      return target.provider(input)
    }
    const workers = bot?.collaboration ? collaborators(bot, model, target) : []
    busy.add(conversationId)
    const controller = new AbortController()
    const { signal } = controller
    const cancel = () => controller.abort(new StudioError('AGENT_CANCELLED'))
    if (client.aborted) cancel()
    client.addEventListener('abort', cancel, { once: true })
    const timer = setTimeout(() => controller.abort(new StudioError('AGENT_TIMEOUT')), config.agent.timeoutMs)
    try {
      const userSeq = store.append(conversationId, {
        id: randomUUID(), role: 'user', text,
        ...(userAttachments?.length && { attachments: userAttachments }),
        ...(followUp && { action: followUp.action })
      })
      const source = { conversationId, userSeq }
      const root = await store.tracer.startTrace(source)
      const { traceId } = root
      let outcome: Outcome = { status: 'succeeded' }
      try {
        emit({ type: 'trace.start', traceId })
        for (let step = 1; ; step++) {
          signal.throwIfAborted()
          if (step > config.agent.maxSteps) throw new StudioError('MAX_STEPS')
          const main = { config, provider, store, skills, calibration, resolveAttachment: dependencies.resolveAttachment }
          const request: AssemblyInput = {
            bot: context, parent: root, step, signal, task: 'chat', purpose: 'main', conversationId, role,
            available, selectedSkills: selected ? [selected.name] : [], incoming: [],
            ...(bot?.collaboration && { stage: '分派', instruction: planInstruction(workers, bot.collaboration.criteria) })
          }
          const answer = await generate(main, request, emit, { model, effort })
          signal.throwIfAborted()
          const { calls } = answer
          if (new Set(calls.map(call => call.callId)).size !== calls.length) {
            throw new StudioError('DUPLICATE_CALL_ID')
          }
          if (bot?.collaboration && !calls.length) {
            const final = await collaborate(request, main, { model, effort }, emit, workers, bot.collaboration.criteria, answer.text, name => {
              checkBot()
              const worker = dependencies.resolve?.(name, bot) ?? dependencies
              return { ...worker, store, skills }
            }, mode ? {
              tools: tools.index.filter(t => project.some(p => p.name === t.name)),
              invoke: (call, at) => tools.invoke(call, store.tracer, root, at, signal, emit, review === 'manual' ? reviews.request : undefined, reviews.request)
            } : undefined)
            signal.throwIfAborted()
            checkBot()
            store.append(conversationId, { id: randomUUID(), role: 'assistant', text: final, calls: [] })
            emit({ type: 'message.delta', traceId, text: final })
            break
          }
          store.append(conversationId, { id: randomUUID(), role: 'assistant', text: answer.text, calls })
          if (!calls.length) break
          for (const call of calls) {
            signal.throwIfAborted()
            const autoAllowed = project.some(t => t.name === call.name) || dynamic.some(t => t.name === call.name)
            const result = await tools.invoke(call, store.tracer, root, step, signal, emit,
              review === 'manual' || (mode && !autoAllowed) ? reviews.request : undefined, reviews.request)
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
  return { run, review: reviews.review, validate }
}

import { randomUUID } from 'node:crypto'
import { generate, meetingVersion, type ModelDependencies } from '@studio/ai-core'
import { FactsSchema, StudioError, SummarySchema, type Fact, type Meeting, type Profile,
  type Role, type SpanData, type SpanRef, type Summary } from '@studio/shared'
import { z } from 'zod'

const extraction = z.strictObject({ facts: FactsSchema })
type Dependencies = ModelDependencies & { skills: NonNullable<ModelDependencies['skills']> }
type Run = SpanData['AgentRun']
type Job = { root: SpanRef; meta: Run; signal: AbortSignal }

export class MeetingError extends StudioError {
  constructor(code: string, readonly meetingId: string, readonly traceId: string) {
    super(code)
  }
}

function decode<T>(text: string, schema: z.ZodType<T>, code: string): T {
  try {
    return schema.parse(JSON.parse(text))
  } catch {
    throw new StudioError(code)
  }
}

function excludes(profile: Profile) {
  const normalize = (s: string) => s.normalize('NFKC').toLowerCase()
  const terms = profile.excluded_topics.map(normalize)
  return (text: string) => terms.some(term => normalize(text).includes(term))
}

function validateSummary(summary: Summary, facts: Fact[], blocked: (text: string) => boolean) {
  const allowed = new Set(facts.map(f => f.id))
  for (const item of [...summary.actions, ...summary.dependencies, ...summary.decisions]) {
    if (blocked(item.text) || item.factIds.some(id => !allowed.has(id))) {
      throw new StudioError('INVALID_SUMMARY')
    }
  }
  return summary
}

export function createMeetingService(deps: Dependencies, shutdown: AbortSignal) {
  const { config, store, skills } = deps
  const repo = store.meetings
  const pending = new Map<string, { traceId: string; work: Promise<Summary> }>()

  function get(id: string) {
    const meeting = repo.get(id)
    if (!meeting) throw new StudioError('NOT_FOUND')
    return meeting
  }

  async function traced<T>(
    meetingId: string, role: Role | null, operation: (job: Job) => Promise<T>
  ) {
    const meta: Run = {
      conversationId: null, userSeq: null, meetingId,
      ...(role ? { role, task: 'project' } : { task: 'extract' })
    }
    const root = await store.tracer.startTrace(meta)
    const timeout = new AbortController()
    const timer = setTimeout(() => timeout.abort(new StudioError('AGENT_TIMEOUT')), config.agent.timeoutMs)
    const signal = AbortSignal.any([shutdown, timeout.signal])
    try {
      signal.throwIfAborted()
      const value = await operation({ root, meta, signal })
      await root.finish({ status: 'succeeded' }, meta)
      return { ...value, traceId: root.traceId }
    } catch (error) {
      const code = shutdown.aborted ? 'AGENT_CANCELLED'
        : error instanceof StudioError ? error.code : 'MEETING_FAILED'
      await root.finish({ status: shutdown.aborted ? 'cancelled' : 'failed', code, message: code }, meta)
      throw new MeetingError(code, meetingId, root.traceId)
    } finally {
      clearTimeout(timer)
    }
  }

  async function ask(job: Job, data: { rawMinutes: string } | { facts: Fact[] }, profile?: Profile) {
    const task = profile ? 'project' : 'extract'
    const answer = await generate(deps, {
      task, parent: job.root, step: 1, signal: job.signal, purpose: profile ? 'main' : 'light',
      conversationId: null, role: profile?.role ?? null, profile,
      available: { tools: [], skills: [] }, selectedSkills: ['meeting-' + task],
      incoming: [{ id: randomUUID(), role: 'user', text: JSON.stringify(data) }]
    }, () => {})
    job.signal.throwIfAborted()
    return answer.text
  }

  function extract(meeting: Meeting) {
    const { id, revision, rawMinutes } = meeting
    return traced(id, null, async job => {
      const text = await ask(job, { rawMinutes })
      const { facts } = decode(text, extraction, 'INVALID_FACTS')
      if (facts.some(f => !rawMinutes.includes(f.source))) throw new StudioError('INVALID_FACTS')
      const updated = repo.saveFacts(id, revision, facts)
      job.meta.result = 'generated'
      return { meeting: updated }
    })
  }

  function project(id: string, role: Role) {
    return traced(id, role, async job => {
      const meeting = get(id)
      if (meeting.facts === null) throw new StudioError('FACTS_NOT_READY')
      const { revision, ...profile } = store.getProfile(role)
      const blocked = excludes(profile)
      const facts = meeting.facts.filter(f => f.target_roles.includes(role)
        && !blocked(f.id) && !blocked(f.text) && !blocked(f.source))
      const key = {
        meetingId: id, meetingRevision: meeting.revision, role, profileRevision: revision,
        projectionVersion: JSON.stringify(['v1', config.protocol, config.models.main, meetingVersion(skills)])
      }
      const token = JSON.stringify(key)
      const hit = repo.cached(key)
      const active = pending.get(token)
      let summary: Summary
      if (hit) {
        job.meta.result = 'cache'
        summary = validateSummary(hit, facts, blocked)
      } else if (active) {
        job.meta.result = 'shared'
        job.meta.sharedTraceId = active.traceId
        summary = await active.work
      } else if (facts.length === 0) {
        job.meta.result = 'empty'
        summary = { actions: [], dependencies: [], decisions: [] }
        repo.saveSummary(key, summary)
      } else {
        job.meta.result = 'generated'
        const work = ask(job, { facts }, profile).then(text => {
          const result = validateSummary(decode(text, SummarySchema, 'INVALID_SUMMARY'), facts, blocked)
          job.signal.throwIfAborted()
          repo.saveSummary(key, result)
          return result
        })
        pending.set(token, { traceId: job.root.traceId, work })
        try { summary = await work } finally { pending.delete(token) }
      }
      if (get(id).revision !== meeting.revision || store.getProfile(role).revision !== revision) {
        throw new StudioError('VERSION_CONFLICT')
      }
      return { meetingId: id, role, summary, facts, cached: Boolean(hit), source: job.meta.result }
    })
  }

  return { get, extract, project }
}

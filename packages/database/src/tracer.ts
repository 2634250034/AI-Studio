import { randomUUID } from 'node:crypto'
import type { Outcome, SpanData, SpanHandle, SpanKind, Trace, Tracer } from '@studio/shared'
import { and, eq, sql } from 'drizzle-orm'
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3'
import { messages, spans, tokenLedger, traces } from './schema'

export interface TraceOptions {
  details: boolean
  sanitize: <T>(value: T) => T
}

const interruptedFields = { spanId: spans.spanId, kind: spans.kind, recordedAt: spans.endedAtMs }
type Interrupted = { spanId: string; kind: SpanKind; recordedAt: number | null }

function accountInterrupted(tx: BetterSQLite3Database, rows: Interrupted[]) {
  for (const { kind, spanId, recordedAt } of rows) {
    if (kind === 'LLMGeneration' && recordedAt !== null) {
      tx.insert(tokenLedger).values({ spanId, recordedAt }).run()
    }
  }
}

export function createTracer(db: BetterSQLite3Database, { details, sanitize }: TraceOptions): Tracer {
  // Each database belongs to a single runtime. In-flight work cannot be resumed after a crash.
  db.transaction(tx => {
    const now = Date.now()
    const interrupted = tx.update(spans).set({
      status: 'failed',
      endedAtMs: sql`max(${now}, ${spans.startedAtMs})`,
      payload: sql`json_set(${spans.payload}, '$.code', 'INTERRUPTED', '$.message', 'Runtime stopped')`,
    }).where(eq(spans.status, 'running')).returning(interruptedFields).all()
    accountInterrupted(tx, interrupted)
    tx.update(traces).set({
      status: 'failed', endedAtMs: sql`max(${now}, ${traces.startedAtMs})`,
    }).where(eq(traces.status, 'running')).run()
  })

  function payload(step: number, data: SpanData[SpanKind], outcome?: Outcome) {
    const failed = outcome && outcome.status !== 'succeeded'
    const fallback = failed ? { code: 'OMITTED', message: 'Trace details unavailable' } : {}
    if (!details) return { step, data: null, omitted: 'disabled', ...fallback }
    try {
      const error = failed ? { code: outcome.code, message: outcome.message } : {}
      return sanitize({ step, data, ...error })
    } catch {
      return { step, data: null, omitted: 'unsafe', ...fallback }
    }
  }

  function handle<K extends SpanKind>(
    traceId: string, spanId: string, kind: K, step: number, startedAtMs: number,
  ): SpanHandle<K> {
    return {
      traceId, spanId,
      async finish(outcome, data) {
        const endedAtMs = Math.max(Date.now(), startedAtMs)
        db.transaction(tx => {
          const result = tx.update(spans).set({
            status: outcome.status, endedAtMs, payload: payload(step, data, outcome),
          }).where(and(eq(spans.spanId, spanId), eq(spans.status, 'running'))).run()
          if (!result.changes) return
          if (kind === 'LLMGeneration' && 'usage' in data) {
            const { inputTokens, outputTokens } = data.usage
            tx.insert(tokenLedger).values({ spanId, recordedAt: endedAtMs, inputTokens, outputTokens }).run()
          }
          if (kind !== 'AgentRun') return
          const interrupted = tx.update(spans).set({
            status: outcome.status === 'failed' ? 'failed' : 'cancelled',
            endedAtMs: sql`max(${endedAtMs}, ${spans.startedAtMs})`,
            payload: sql`json_set(${spans.payload}, '$.code', 'RUN_ENDED', '$.message', 'Parent finished')`,
          }).where(and(eq(spans.traceId, traceId), eq(spans.status, 'running')))
            .returning(interruptedFields).all()
          accountInterrupted(tx, interrupted)
          tx.update(traces).set({ status: outcome.status, endedAtMs }).where(eq(traces.traceId, traceId)).run()
        })
      },
    }
  }

  return {
    async startTrace(source) {
      const traceId = randomUUID()
      const spanId = randomUUID()
      const startedAtMs = Date.now()
      db.transaction(tx => {
        if (source.conversationId !== null) {
          const user = tx.select({ role: messages.role }).from(messages).where(and(
            eq(messages.conversationId, source.conversationId), eq(messages.seq, source.userSeq),
          )).get()
          if (user?.role !== 'user') throw new Error('INVALID_TRACE_SOURCE')
        }
        tx.insert(traces).values({ conversationId: source.conversationId, userSeq: source.userSeq, traceId, startedAtMs, status: 'running' }).run()
        tx.insert(spans).values({
          traceId, spanId, kind: 'AgentRun', startedAtMs, status: 'running', payload: payload(0, source),
        }).run()
      })
      return handle(traceId, spanId, 'AgentRun', 0, startedAtMs)
    },
    async startSpan(parent, kind, step, data) {
      const { traceId, spanId: parentSpanId } = parent
      const spanId = randomUUID()
      const startedAtMs = Date.now()
      const active = db.select({ status: traces.status }).from(traces).where(eq(traces.traceId, traceId)).get()
      if (active?.status !== 'running') throw new Error('TRACE_NOT_RUNNING')
      db.insert(spans).values({
        traceId, spanId, parentSpanId, kind, status: 'running', startedAtMs, payload: payload(step, data),
      }).run()
      return handle(traceId, spanId, kind, step, startedAtMs)
    },
    async read(traceId) {
      const trace = db.select().from(traces).where(eq(traces.traceId, traceId)).get()
      if (!trace) return null
      const nodes = db.select().from(spans).where(eq(spans.traceId, traceId))
        .orderBy(spans.startedAtMs, sql`rowid`).all()
      const tree = nodes.map(({ payload, ...node }) => {
        const body = payload as { step: number; data: unknown }
        if (details) return { ...sanitize(body), ...node }
        const failed = node.status === 'failed' || node.status === 'cancelled'
        const error = failed ? { code: 'OMITTED', message: 'Trace details unavailable' } : {}
        return { ...node, step: body.step, data: null, omitted: 'disabled', ...error }
      })
      return { ...trace, spans: tree } as Trace
    },
  }
}

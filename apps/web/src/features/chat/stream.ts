import { FileChange } from '@studio/shared'
import { z } from 'zod'

const ms = z.int().nonnegative()
const envelope = { atMs: ms.optional(), seq: z.int().positive(), traceId: z.string().min(1) }
const tool = {
  terminalId: z.string().optional(), command: z.string().optional(), passed: z.boolean().optional(),
  name: z.string(), callId: z.string(), source: z.enum(['builtin','http','mcp']).default('builtin')
}
const chatEvent = z.discriminatedUnion('type', [
  z.object({ ...envelope, type: z.literal('trace.start') }),
  z.object({ ...envelope, type: z.literal('trace.end') }),
  z.object({ ...envelope, type: z.literal('message.delta'), requestId: z.string().optional(), text: z.string() }),
  z.object({ ...envelope, type: z.literal('tool.start'), ...tool }),
  z.object({ ...envelope, type: z.literal('tool.end'), ...tool, errorCode: z.string().optional(), durationMs: ms.optional(), isError: z.boolean().optional() }),
  z.object({ ...envelope, type: z.literal('skill.activated'), name: z.string() }),
  z.object({ ...envelope, type: z.literal('review.requested'), ...tool, requestId: z.string().min(1), arguments: z.json() }),
  z.object({ ...envelope, type: z.literal('review.resolved'), requestId: z.string(), approved: z.boolean() }),
  z.object({ ...envelope, type: z.literal('reasoning.summary'), text: z.string() }),
  z.object({
    ...envelope, type: z.literal('context.updated'), stage: z.string().optional(), requestId: z.string().optional(), used: ms,
    durationMs: ms.optional(), attempt: z.int().positive().optional(), effort: z.enum(['default','low','medium','high']).optional(),
    limit: z.int().positive(), model: z.string()
  }),
  z.object({
    ...envelope, type: z.literal('usage.updated'), requestId: z.string().optional(),
    durationMs: ms.optional(), ttftMs: ms.nullable().optional(),
    usage: z.object({ inputTokens: ms.nullable(), outputTokens: ms.nullable().optional() }).optional()
  }),
  z.object({ ...envelope, type: z.literal('file.changed'), change: FileChange }),
  z.object({ ...envelope, type: z.literal('error'), code: z.string() })
])
export type ChatEvent = z.infer<typeof chatEvent>

function parseFrame(frame: string): ChatEvent | null {
  const lines = frame.split(/\r?\n/).filter(line => line.startsWith('data:'))
  if (!lines.length) return null
  try {
    return chatEvent.parse(JSON.parse(lines.map(line => line.slice(5)).join('\n')))
  } catch {
    throw new Error('INVALID_STREAM')
  }
}

export async function readChatStream(body: ReadableStream<Uint8Array>, onEvent: (event: ChatEvent) => void,
  options: { startSeq?: number; traceId?: string } = {}) {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let traceId: string | undefined = options.traceId
  let seq = options.startSeq ?? 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) throw new Error('INCOMPLETE_STREAM')
      buffer += decoder.decode(value, { stream: true })
      const frames = buffer.split(/\r?\n\r?\n/)
      buffer = frames.pop()!
      for (const frame of frames) {
        const event = parseFrame(frame)
        if (!event) continue
        if (event.type === 'trace.start' && !traceId) traceId = event.traceId
        if (event.traceId !== traceId || event.seq !== ++seq || (seq > 1 && event.type === 'trace.start')) {
          throw new Error('INVALID_STREAM')
        }
        onEvent(event)
        if (event.type === 'trace.end' || event.type === 'error') return
      }
    }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

// Coalesce small deltas and spread bursts across a few frames. Never delay tool
// approvals or carry text across request boundaries.
export function createTextQueue(append: (text: string) => void, reducedMotion: boolean) {
  let pending = ''
  let timer: ReturnType<typeof setTimeout> | undefined
  let done: (() => void) | undefined
  function tick() {
    timer = undefined
    let n = Math.max(12, Math.ceil(pending.length / 4))
    if (n < pending.length && /[\uD800-\uDBFF]/.test(pending[n - 1])) n++
    append(pending.slice(0, n))
    pending = pending.slice(n)
    if (pending) timer = setTimeout(tick, 32)
    else done?.()
  }
  function flush() {
    clearTimeout(timer)
    timer = undefined
    if (pending) append(pending)
    pending = ''
    done?.()
  }
  return {
    push(text: string) {
      pending += text
      timer ??= setTimeout(reducedMotion ? flush : tick, 24)
    },
    flush,
    async finish(signal: AbortSignal) {
      if (!pending || signal.aborted || document.hidden) return flush()
      const deadline = setTimeout(flush, 240)
      signal.addEventListener('abort', flush, { once: true })
      await new Promise<void>(resolve => { done = resolve })
      clearTimeout(deadline)
      signal.removeEventListener('abort', flush)
    }
  }
}

import { z } from 'zod'

const envelope = { seq: z.int().positive(), traceId: z.string().min(1) }
const tool = {
  name: z.string(), callId: z.string(), source: z.enum(['builtin','http','mcp']).default('builtin')
}
const chatEvent = z.discriminatedUnion('type', [
  z.object({ ...envelope, type: z.literal('trace.start') }),
  z.object({ ...envelope, type: z.literal('trace.end') }),
  z.object({ ...envelope, type: z.literal('message.delta'), text: z.string() }),
  z.object({ ...envelope, type: z.literal('tool.start'), ...tool }),
  z.object({ ...envelope, type: z.literal('tool.end'), ...tool, isError: z.boolean().optional() }),
  z.object({ ...envelope, type: z.literal('skill.activated'), name: z.string() }),
  z.object({ ...envelope, type: z.literal('review.requested'), ...tool, requestId: z.string().min(1), arguments: z.json() }),
  z.object({ ...envelope, type: z.literal('review.resolved'), requestId: z.string(), approved: z.boolean() }),
  z.object({ ...envelope, type: z.literal('reasoning.summary'), text: z.string() }),
  z.object({ ...envelope, type: z.literal('context.updated'), requestId: z.string().optional(), used: z.int().nonnegative(), limit: z.int().positive(), model: z.string() }),
  z.object({
    ...envelope, type: z.literal('usage.updated'), requestId: z.string().optional(),
    usage: z.object({ inputTokens: z.int().nonnegative().nullable() }).optional()
  }),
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

export async function readChatStream(body: ReadableStream<Uint8Array>, onEvent: (event: ChatEvent) => void) {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let traceId: string | undefined
  let seq = 0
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

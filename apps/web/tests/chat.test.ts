import { expect, it, vi } from 'vitest'
import { groupTurns, loadHistory } from '../src/features/chat/history'
import { createTextQueue, readChatStream, type ChatEvent } from '../src/features/chat/stream'

function streamOf(text: string, split = false) {
  const bytes = new TextEncoder().encode(text)
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (split) for (const byte of bytes) controller.enqueue(Uint8Array.of(byte))
      else controller.enqueue(bytes)
      controller.close()
    }
  })
}
const start = 'event: trace.start\r\ndata: {"traceId":"a","seq":1,"type":"trace.start"}\r\n\r\n'
const delta = 'data: {"traceId":"a","seq":2,\ndata: "type":"message.delta","text":"你好🌈"}\n\n'
const end = 'data: {"traceId":"a","seq":3,"type":"trace.end"}\n\n'

it.each([true, false])('handles chunked UTF-8, CRLF, comments and one terminal event (split=%s)', async split => {
  const events: ChatEvent[] = []
  await readChatStream(streamOf(':ping\n\n' + start + delta + end + delta, split), event => events.push(event))
  expect(events.map(e => e.type)).toEqual(['trace.start', 'message.delta', 'trace.end'])
  expect(events[1]).toMatchObject({ text: '你好🌈' })
})

it('recognizes a terminal error without requiring trace.end', async () => {
  const events: ChatEvent[] = []
  const error = 'data: {"traceId":"a","seq":2,"type":"error","code":"MAX_STEPS"}\n\n'
  await readChatStream(streamOf(start + error), event => events.push(event))
  expect(events.at(-1)).toMatchObject({ type: 'error', code: 'MAX_STEPS' })
})

it.each([start + end, delta, start + delta.replace('"a"', '"b"'), start + 'data: private\n\n'])(
  'rejects mixed traces, missing events and invalid frames %#', async raw => {
    await expect(readChatStream(streamOf(raw), () => {})).rejects.toThrow('INVALID_STREAM')
  }
)

it('does not mistake a truncated response for a completed turn', async () => {
  await expect(readChatStream(streamOf(start + delta), () => {})).rejects.toThrow('INCOMPLETE_STREAM')
})

it('pairs replies with the initiating user sequence and hides raw tool data', () => {
  const turns = groupTurns([
    { seq: 1, message: { id: 'a', role: 'user', text: 'first' } },
    { seq: 2, message: { id: 'b', role: 'assistant', text: 'checking', calls: [{ name: 'lookup', callId: '42', arguments: {} }] } },
    { seq: 3, message: { id: 'c', role: 'tool', callId: '42', isError: false, result: 'internal' } },
    { seq: 4, message: { id: 'd', role: 'assistant', text: 'done', calls: [] } },
    { seq: 5, message: { id: 'e', role: 'user', text: 'next' } }
  ], [
    { userSeq: 5, status: 'cancelled', traceId: 'cancel' },
    { userSeq: 1, status: 'succeeded', traceId: 'ok' }
  ])
  expect(turns).toEqual([
    { question: 'first', answer: 'checking\n\ndone', replyOffset: 10, status: 'succeeded', traceId: 'ok' },
    { question: 'next', answer: '', status: 'cancelled', traceId: 'cancel' }
  ])
})

it('reads a turn spanning two pages without creating a new request', async () => {
  const traces = [{ userSeq: 1, traceId: 'ok', status: 'succeeded' }]
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ role: 'ui', nextAfter: 1, traces, messages: [
      { seq: 1, message: { id: 'x', role: 'user', text: 'first' } }
    ] }))
    .mockResolvedValueOnce(Response.json({ role: 'ui', nextAfter: null, traces, messages: [
      { seq: 2, message: { id: 'y', role: 'assistant', text: 'done', calls: [] } }
    ] }))
  vi.stubGlobal('fetch', fetch)
  try {
    const signal = new AbortController().signal
    const result = await loadHistory('c', signal)
    expect(result).toMatchObject({ role: 'ui', turns: [{ traceId: 'ok', question: 'first', answer: 'done' }] })
    expect(fetch).toHaveBeenLastCalledWith('/api/conversations/c?limit=100&after=1', expect.objectContaining({ signal, method: 'GET' }))
  } finally { vi.unstubAllGlobals() }
})

it('batches deltas, leaves surrogate pairs intact and flushes exactly once at boundaries', () => {
  vi.useFakeTimers()
  try {
    const chunks: string[] = []
    const queue = createTextQueue(text => chunks.push(text), false)
    queue.push('12345678901')
    queue.push('😊中间内容和末尾')
    expect(chunks).toEqual([])
    vi.advanceTimersByTime(25)
    expect(chunks).toEqual(['12345678901😊'])
    queue.flush()
    vi.runAllTimers()
    expect(chunks.join('')).toBe('12345678901😊中间内容和末尾')
    expect(chunks).toHaveLength(2)
  } finally { vi.useRealTimers() }
})

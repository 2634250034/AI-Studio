import { randomUUID } from 'node:crypto'
import type { RunInput, ToolCall, ToolSource } from '@studio/shared'

interface Pending {
  traceId: string
  signal: AbortSignal
  decide(approved: boolean): void
}

export function createReviews() {
  const pending = new Map<string, Pending>()

  function review(traceId: string, requestId: string, approved: boolean) {
    const request = pending.get(requestId)
    if (!request || request.traceId !== traceId || request.signal.aborted || typeof approved !== 'boolean') {
      return false
    }
    // Consume the one-time capability synchronously, before resuming the tool.
    pending.delete(requestId)
    request.decide(approved)
    return true
  }

  async function request(
    traceId: string, call: ToolCall, source: ToolSource, signal: AbortSignal, emit: RunInput['emit']
  ) {
    signal.throwIfAborted()
    const requestId = randomUUID()
    let rejectAbort: (reason: unknown) => void
    const abort = () => rejectAbort(signal.reason)
    try {
      const approved = await new Promise<boolean>((decide, reject) => {
        rejectAbort = reject
        signal.addEventListener('abort', abort, { once: true })
        pending.set(requestId, { traceId, signal, decide })
        emit({
          type: 'review.requested', traceId, requestId, source,
          name: call.name, callId: call.callId, arguments: call.arguments
        })
      })
      signal.throwIfAborted()
      emit({ type: 'review.resolved', traceId, requestId, approved })
      return approved
    } finally {
      signal.removeEventListener('abort', abort)
      pending.delete(requestId)
    }
  }

  return { request, review }
}

export type RequestReview = ReturnType<typeof createReviews>['request']

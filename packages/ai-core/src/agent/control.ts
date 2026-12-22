import { StudioError, type Outcome } from '@studio/shared'

export function failure(error: unknown, signal: AbortSignal): Exclude<Outcome, { status: 'succeeded' }> {
  const reason = signal.aborted ? signal.reason : error
  const code = reason instanceof StudioError ? reason.code : 'AGENT_ERROR'
  return { status: code === 'AGENT_CANCELLED' ? 'cancelled' : 'failed', code, message: code }
}

// Bound even adapters that don't cooperate with cancellation.
export async function interruptible<T>(signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
  signal.throwIfAborted()
  const aborted = () => rejectAbort(signal.reason)
  let rejectAbort: (reason: unknown) => void
  const cancelled = new Promise<never>((_, reject) => { rejectAbort = reject })
  signal.addEventListener('abort', aborted, { once: true })
  try {
    const result = await Promise.race([operation(), cancelled])
    signal.throwIfAborted()
    return result
  } finally {
    signal.removeEventListener('abort', aborted)
  }
}

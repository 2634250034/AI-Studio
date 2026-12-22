export class ApiError extends Error {
  constructor(
    readonly code: string, readonly status: number, readonly traceId?: string, readonly meetingId?: string
  ) {
    super(code)
  }
}

interface Options {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  body?: unknown
  signal?: AbortSignal
}

export async function api<T>(path: string, { method = 'GET', body, signal }: Options = {}): Promise<T> {
  const response = await fetch(path, {
    signal, method,
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  })
  if (!response.ok) {
    const error = await response.json().catch(() => null)
    throw new ApiError(error?.code ?? 'HTTP_ERROR', response.status, error?.traceId, error?.meetingId)
  }
  return response.json() as Promise<T>
}

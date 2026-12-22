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
  const multipart = body instanceof FormData
  const response = await fetch(path, {
    signal, method,
    headers: body === undefined || multipart ? {} : { 'Content-Type': 'application/json' },
    body: multipart ? body : JSON.stringify(body)
  })
  if (!response.ok) {
    if (response.status === 401 && !path.startsWith('/api/auth/')) {
      window.dispatchEvent(new Event('studio:unauthorized'))
    }
    const error = await response.json().catch(() => null)
    throw new ApiError(error?.code ?? 'HTTP_ERROR', response.status, error?.traceId, error?.meetingId)
  }
  return response.json() as Promise<T>
}

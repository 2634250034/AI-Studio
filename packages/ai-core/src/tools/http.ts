import type { RuntimeConfig } from '@studio/config'
import { StudioError, type Tool } from '@studio/shared'
import { compileSchema } from './schema'

export function fixedHeaders(headers?: Record<string, string>) {
  const result = new Headers(headers)
  for (const name of ['host', 'content-length', 'connection', 'transfer-encoding']) {
    if (result.has(name)) throw new StudioError('INVALID_TOOL_HEADERS')
  }
  return result
}

export function httpTool(config: RuntimeConfig['tools'][number]): Tool {
  const { name, description, method } = config
  const headers = fixedHeaders(config.headers)
  if (method === 'POST') headers.set('content-type', 'application/json')
  return {
    name, description, source: 'http',
    input: compileSchema(config.inputSchema, true),
    output: compileSchema(config.outputSchema),
    async execute(input, signal) {
      const url = new URL(config.url)
      if (method === 'GET') {
        for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
          url.searchParams.set(key, typeof value === 'string' ? value : JSON.stringify(value))
        }
      }
      const response = await fetch(url, {
        method, signal, headers, redirect: 'error',
        body: method === 'POST' ? JSON.stringify(input) : undefined
      })
      if (!response.ok) {
        await response.body?.cancel()
        throw new StudioError('TOOL_HTTP_ERROR')
      }
      try {
        return await response.json()
      } catch {
        throw new StudioError('INVALID_TOOL_OUTPUT')
      }
    }
  }
}

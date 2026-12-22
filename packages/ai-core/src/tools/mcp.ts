import { AsyncLocalStorage } from 'node:async_hooks'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { CallToolResultSchema, ListToolsResultSchema, type Tool as McpTool } from '@modelcontextprotocol/sdk/types.js'
import type { RuntimeConfig } from '@studio/config'
import { StudioError, type Tool } from '@studio/shared'
import { fixedHeaders } from './http'
import { compileSchema } from './schema'

type Server = RuntimeConfig['mcpServers'][number]

// The SDK transport shares one connection-level signal across all requests.
const callSignal = new AsyncLocalStorage<AbortSignal>()

function transportFor(server: Server) {
  if (server.transport === 'stdio') {
    return new StdioClientTransport({
      command: server.command, args: server.args, env: server.env, stderr: 'ignore'
    })
  }
  const target = new URL(server.url)
  return new StreamableHTTPClientTransport(target, {
    requestInit: { headers: fixedHeaders(server.headers), redirect: 'error' },
    async fetch(url, init) {
      if (String(url) !== target.href) throw new StudioError('INVALID_TOOL_TARGET')
      const signals = init?.signal ? [init.signal] : []
      const current = callSignal.getStore()
      const cancelling = current?.aborted && typeof init?.body === 'string'
        && JSON.parse(init.body).method === 'notifications/cancelled'
      if (current && !cancelling && init?.method === 'POST') signals.push(current)
      else if (init?.method !== 'GET') signals.push(AbortSignal.timeout(Math.min(2000, server.timeoutMs)))
      return fetch(target, { ...init, redirect: 'error', signal: AbortSignal.any(signals) })
    }
  })
}

function remoteTool(client: Client, server: Server, remote: McpTool): Tool {
  const name = server.name + '__' + remote.name
  if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(name) || remote.execution?.taskSupport === 'required') {
    throw new StudioError('UNSUPPORTED_MCP_TOOL')
  }
  const output = remote.outputSchema ?? server.outputSchemas?.[remote.name]
  if (!output) throw new StudioError('MISSING_OUTPUT_SCHEMA')
  return {
    name, source: 'mcp', description: remote.description || name,
    input: compileSchema(remote.inputSchema, true),
    output: compileSchema(output),
    async execute(input, signal) {
      const result = await callSignal.run(signal, () => client.request({
        method: 'tools/call', params: { name: remote.name, arguments: input as Record<string, unknown> }
      }, CallToolResultSchema, { signal, timeout: server.timeoutMs }))
      if (result.isError) throw new StudioError('MCP_TOOL_ERROR')
      if (result.structuredContent !== undefined) return result.structuredContent
      if (!remote.outputSchema && result.content.length === 1 && result.content[0].type === 'text') {
        const { text } = result.content[0]
        if (output.type === 'string') return text
        try { return JSON.parse(text) } catch { /* Report only the safe error code below. */ }
      }
      throw new StudioError('INVALID_TOOL_OUTPUT')
    }
  }
}

export function mcpConnection(server: Server) {
  const transport = transportFor(server)
  const client = new Client({ name: 'ai-studio', version: '1.0.0' })
  return {
    async discover(signal: AbortSignal): Promise<Tool[]> {
      const options = { signal, timeout: server.timeoutMs }
      await callSignal.run(signal, () => client.connect(transport, options))
      const tools: Tool[] = []
      const cursors = new Set<string>()
      let cursor: string | undefined
      do {
        // listTools() precompiles untrusted output schemas. Use protocol validation first.
        const page = await callSignal.run(signal, () => client.request(
          { method: 'tools/list', params: { cursor } }, ListToolsResultSchema, options
        ))
        for (const remote of page.tools) tools.push(remoteTool(client, server, remote))
        cursor = page.nextCursor
        if (cursor !== undefined) {
          if (cursors.size >= 99) throw new StudioError('MCP_PAGE_LIMIT')
          if (cursors.has(cursor)) throw new StudioError('MCP_PAGINATION_CYCLE')
          cursors.add(cursor)
        }
      } while (cursor !== undefined)
      return tools
    },
    async close() {
      try {
        if (transport instanceof StreamableHTTPClientTransport) await transport.terminateSession()
      } finally {
        await client.close()
      }
    }
  }
}

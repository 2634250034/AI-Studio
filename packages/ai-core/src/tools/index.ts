import type { RuntimeConfig } from '@studio/config'
import { StudioError, type Tool } from '@studio/shared'
import { interruptible } from '../agent/control'
import { httpTool } from './http'
import { mcpConnection } from './mcp'

async function bounded<T>(timeoutMs: number, parent: AbortSignal, run: (signal: AbortSignal) => Promise<T>) {
  if (parent.aborted) throw new StudioError('TOOL_CANCELLED')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new StudioError('TOOL_TIMEOUT')), timeoutMs)
  // The SDK keeps its cancellation handler on the signal after a request returns.
  const cancel = () => controller.abort(new StudioError('TOOL_CANCELLED'))
  parent.addEventListener('abort', cancel, { once: true })
  const { signal } = controller
  try {
    return await interruptible(signal, () => run(signal))
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof StudioError) throw error
    throw new StudioError('EXTERNAL_TOOL_ERROR')
  } finally {
    clearTimeout(timer)
    parent.removeEventListener('abort', cancel)
  }
}

export async function connectTools(config: RuntimeConfig) {
  const registry = new Map<string, Tool>()
  const connections: ReturnType<typeof mcpConnection>[] = []
  const lifetime = new AbortController()

  function register(tool: Tool, timeoutMs: number) {
    if (registry.has(tool.name)) throw new StudioError('DUPLICATE_TOOL')
    registry.set(tool.name, {
      ...tool,
      execute(input, signal) {
        const parent = AbortSignal.any([signal, lifetime.signal])
        return bounded(timeoutMs, parent, active => tool.execute(input, active))
      }
    })
  }

  async function close() {
    lifetime.abort()
    await Promise.allSettled(connections.splice(0).map(c => c.close()))
  }

  try {
    for (const item of config.tools) {
      if (item.enabled) register(httpTool(item), item.timeoutMs)
    }
    for (const server of config.mcpServers) {
      if (!server.enabled) continue
      const connection = mcpConnection(server)
      connections.push(connection)
      const tools = await bounded(server.timeoutMs, lifetime.signal, connection.discover)
      for (const tool of tools) register(tool, server.timeoutMs)
    }
    return { tools: [...registry.values()], close }
  } catch (error) {
    await close()
    if (error instanceof StudioError) throw error
    throw new StudioError('EXTERNAL_TOOL_SETUP_FAILED')
  }
}

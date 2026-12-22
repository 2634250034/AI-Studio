import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { StudioError, type Json, type Message, type RunInput, type SpanRef,
  type Tool, type ToolCall, type Tracer } from '@studio/shared'
import { failure, interruptible } from './control'

export function createToolset(tools: Tool[]) {
  const available = new Map(tools.map(tool => [tool.name, tool]))
  if (available.size !== tools.length) throw new StudioError('DUPLICATE_TOOL')
  const index = tools.map(({ name, description, input }) => ({
    name, description, inputSchema: z.json().parse(z.toJSONSchema(input, { io: 'input' }))
  }))

  async function invoke(
    call: ToolCall, tracer: Tracer, parent: SpanRef, step: number, signal: AbortSignal, emit: RunInput['emit']
  ): Promise<Message> {
    const { callId, name } = call
    const event = { callId, name, traceId: parent.traceId }
    const span = await tracer.startSpan(parent, 'ToolCall', step, { ...call, rawResult: null, isError: false })
    const message = { id: randomUUID(), role: 'tool', callId } as const
    let rawResult: Json = null
    let paths: string[] = []
    try {
      emit({ ...event, type: 'tool.start' })
      const tool = available.get(name)
      if (!tool) throw new StudioError('TOOL_FORBIDDEN')
      const input = tool.input.safeParse(call.arguments)
      if (!input.success) {
        paths = input.error.issues.map(issue => issue.path.join('.'))
        throw new StudioError('INVALID_TOOL_INPUT')
      }
      const result = await interruptible(signal, () => tool.execute(input.data, signal))
      const json = z.json().safeParse(result)
      if (!json.success) throw new StudioError('INVALID_TOOL_OUTPUT')
      rawResult = json.data
      const output = tool.output.safeParse(rawResult)
      if (!output.success) throw new StudioError('INVALID_TOOL_OUTPUT')
      const value = z.json().safeParse(output.data)
      if (!value.success) throw new StudioError('INVALID_TOOL_OUTPUT')
      await span.finish({ status: 'succeeded' }, { ...call, rawResult, isError: false })
      return { ...message, result: value.data, isError: false }
    } catch (error) {
      const outcome = failure(error instanceof StudioError ? error : new StudioError('TOOL_ERROR'), signal)
      await span.finish(outcome, { ...call, rawResult, isError: true })
      signal.throwIfAborted()
      return { ...message, result: { code: outcome.code, paths }, isError: true }
    } finally {
      emit({ ...event, type: 'tool.end' })
    }
  }
  return { index, invoke }
}

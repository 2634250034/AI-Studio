import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { FileChange, fileErrorMessage, StudioError, type Message, type RunInput, type SpanData, type SpanRef,
  type Tool, type ToolCall, type Tracer } from '@studio/shared'
import type { RequestReview } from './reviews'
import { failure, interruptible } from './control'

export function createToolset(tools: Tool[]) {
  const available = new Map(tools.map(tool => [tool.name, tool]))
  if (available.size !== tools.length) throw new StudioError('DUPLICATE_TOOL')
  const index = tools.map(({ name, description, input }) => ({
    name, description, inputSchema: z.json().parse(z.toJSONSchema(input, { io: 'input' }))
  }))

  async function invoke(
    call: ToolCall, tracer: Tracer, parent: SpanRef, step: number, signal: AbortSignal, emit: RunInput['emit'],
    requestReview?: RequestReview, mandatoryReview?: RequestReview
  ): Promise<Message> {
    const { callId, name } = call
    const tool = available.get(name)
    const source = tool?.source ?? 'builtin'
    const event = { callId, name, traceId: parent.traceId, source }
    const review = tool?.requiresReview ? mandatoryReview ?? requestReview : tool?.access === 'read' ? undefined : requestReview
    const data: SpanData['ToolCall'] = {
      ...call, source, review: review ? 'manual' : 'auto', rawResult: null, isError: false
    }
    const started = Date.now()
    const span = await tracer.startSpan(parent, 'ToolCall', step, data)
    const terminalId = name === 'run_terminal' ? span.spanId : undefined
    const message = { id: randomUUID(), role: 'tool', callId } as const
    let paths: string[] = []
    let errorCode: string | undefined
    try {
      if (!tool || (tool.requiresReview && !review)) throw new StudioError('TOOL_FORBIDDEN')
      const input = tool.input.safeParse(call.arguments)
      if (!input.success) {
        paths = input.error.issues.map(issue => issue.path.join('.'))
        throw new StudioError('INVALID_TOOL_INPUT')
      }
      if (review) {
        const args = z.json().safeParse(input.data)
        if (!args.success) throw new StudioError('INVALID_TOOL_INPUT')
        const approved = await review(parent.traceId, { ...call, arguments: args.data }, source, signal, emit)
        data.decision = approved ? 'approved' : 'rejected'
        if (!approved) throw new StudioError('TOOL_REJECTED')
      }
      signal.throwIfAborted()
      if (tool.commandPreview) data.command = tool.commandPreview(input.data)
      emit({ ...event, terminalId, type: 'tool.start', command: data.command })
      const result = await interruptible(signal, () => tool.execute(input.data, signal, { traceId: parent.traceId, spanId: span.spanId }))
      const json = z.json().safeParse(result)
      if (!json.success) throw new StudioError('INVALID_TOOL_OUTPUT')
      data.rawResult = json.data
      const output = tool.output.safeParse(data.rawResult)
      if (!output.success) throw new StudioError('INVALID_TOOL_OUTPUT')
      const value = z.json().safeParse(output.data)
      if (!value.success) throw new StudioError('INVALID_TOOL_OUTPUT')
      if (data.command && value.data && typeof value.data === 'object' && 'passed' in value.data &&
          typeof value.data.passed === 'boolean') data.passed = value.data.passed
      await span.finish({ status: 'succeeded' }, data)
      if (tool.access === 'write') {
        emit({ type: 'file.changed', traceId: parent.traceId, change: FileChange.parse(value.data) })
      }
      return { ...message, result: value.data, isError: false }
    } catch (error) {
      const outcome = failure(error instanceof StudioError ? error : new StudioError('TOOL_ERROR'), signal)
      data.isError = true
      const hint = tool?.access && fileErrorMessage(outcome.code)
      if (hint) errorCode = outcome.code
      await span.finish(outcome, data)
      signal.throwIfAborted()
      return { ...message, result: { code: outcome.code, paths, ...(hint && { hint }) }, isError: true }
    } finally {
      emit({ ...event, terminalId, type: 'tool.end', command: data.command, passed: data.passed, isError: data.isError, errorCode, durationMs: Math.max(0, Date.now() - started) })
    }
  }
  return { index, invoke }
}

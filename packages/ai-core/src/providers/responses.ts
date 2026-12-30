import OpenAI from 'openai'
import type { ResponseInput, ResponseCreateParamsStreaming } from 'openai/resources/responses/responses'
import type { RuntimeConfig } from '@studio/config'
import { StudioError, type ResolvedAttachment, type ToolCall } from '@studio/shared'
import { context, parseArguments, toolSchema, userTextWithFiles, type Generation, type Input } from './common'

// HTTP plan usage requires a self-contained input on each turn. No hosted tools or server-side history.
export function responseBody(input: Input): ResponseCreateParamsStreaming {
  const { system, messages } = context(input.layers)
  const items: ResponseInput = []
  for (const message of messages) {
    if (message.role === 'tool') {
      items.push({ type: 'function_call_output', call_id: message.callId, output: JSON.stringify(message.result) })
    } else if (message.role === 'user') {
      const resolved = input.resolvedAttachments?.get(message.id)
      const text = userTextWithFiles(message, resolved)
      const images = resolved?.filter((item): item is Extract<ResolvedAttachment, { kind: 'image' }> => item.kind === 'image') ?? []
      if (!images.length) {
        if (text) items.push({ role: 'user', content: text })
      } else {
        items.push({
          role: 'user',
          content: [
            { type: 'input_text', text },
            ...images.map(image => ({
              type: 'input_image' as const,
              detail: 'auto' as const,
              image_url: `data:${image.mime};base64,${image.data}`
            }))
          ]
        })
      }
    } else {
      if (message.text) items.push({ role: message.role, content: message.text })
      for (const call of message.calls) items.push({
        type: 'function_call', namespace: 'studio', name: call.name,
        call_id: call.callId, arguments: JSON.stringify(call.arguments)
      })
    }
  }
  const tools = input.layers[1].tools
  return {
    model: input.model, instructions: system, input: items, store: false, stream: true,
    ...(input.maxOutputTokens ? { max_output_tokens: input.maxOutputTokens } : {}),
    ...(input.effort && input.effort !== 'default' ? { reasoning: { effort: input.effort } } : {}),
    ...(tools.length ? { tools: [{
      type: 'namespace', name: 'studio', description: 'Tools permitted for this session',
      tools: tools.map(tool => ({
        type: 'function', name: tool.name, description: tool.description,
        parameters: toolSchema(tool.inputSchema), strict: false
      }))
    }] } : {})
  }
}

export async function responses(config: RuntimeConfig, input: Input, transport: typeof fetch): Promise<Generation> {
  const client = new OpenAI({
    apiKey: config.API_KEY, baseURL: config.API_URL, organization: null, project: null,
    fetch: transport, maxRetries: 0, logLevel: 'off'
  })
  const stream = await client.responses.create(responseBody(input), { signal: input.signal })
  let streamed = false
  let reasoningSummary = ''
  for await (const event of stream) {
    if (event.type === 'response.output_text.delta' || event.type === 'response.refusal.delta') {
      input.onDelta(event.delta)
      streamed = true
    }
    if (event.type === 'response.output_item.added' && event.item.type === 'function_call' && event.item.name) {
      input.onActivity?.('chunk')
      input.onToolDraft?.(event.item.name)
    }
    if (event.type === 'response.reasoning_summary_text.delta') {
      if (event.delta) input.onActivity?.('thought')
      reasoningSummary += event.delta
    }
    if (event.type === 'response.completed') input.onActivity?.('chunk')
    if (event.type === 'response.failed' || event.type === 'error') throw new StudioError('PROVIDER_ERROR')
    if (event.type === 'response.incomplete') {
      for (const item of event.response.output) {
        if (item.type === 'function_call' && item.name) input.onToolDraft?.(item.name)
      }
      throw new StudioError('PROVIDER_TRUNCATED')
    }
    if (event.type !== 'response.completed') continue
    const calls: ToolCall[] = []
    for (const item of event.response.output) {
      if (item.type === 'function_call') {
        if (item.namespace && item.namespace !== 'studio') throw new StudioError('TOOL_FORBIDDEN')
        calls.push({ callId: item.call_id, name: item.name, arguments: parseArguments(item.arguments) })
      } else if (!streamed && item.type === 'message') {
        for (const part of item.content) input.onDelta(part.type === 'output_text' ? part.text : part.refusal)
      }
    }
    const usage = event.response.usage
    return {
      calls, stop: calls.length ? 'tool_calls' : 'stop', reasoningSummary,
      inputTokens: usage?.input_tokens ?? null, outputTokens: usage?.output_tokens ?? null,
      cached: usage?.input_tokens_details?.cached_tokens ?? null
    }
  }
  throw new StudioError('PROVIDER_STREAM_INCOMPLETE')
}

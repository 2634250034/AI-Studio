import Anthropic from '@anthropic-ai/sdk'
import { Stream } from '@anthropic-ai/sdk/core/streaming'
import type { ContentBlockParam, MessageParam, RawMessageStreamEvent, ToolResultBlockParam } from '@anthropic-ai/sdk/resources/messages'
import type { RuntimeConfig } from '@studio/config'
import { StudioError, type Message, type ResolvedAttachment } from '@studio/shared'
import { context, parseArguments, toolSchema, userTextWithFiles, type Generation, type Input } from './common'

function serialize(messages: Message[], resolvedAttachments?: Map<string, ResolvedAttachment[]>): MessageParam[] {
  const result: MessageParam[] = []
  let group: ToolResultBlockParam[] | undefined
  for (const message of messages) {
    if (message.role === 'tool') {
      if (!group) {
        group = []
        result.push({ role: 'user', content: group })
      }
      group.push({
        type: 'tool_result', tool_use_id: message.callId, is_error: message.isError,
        content: JSON.stringify(message.result)
      })
      continue
    }
    group = undefined
    if (message.role === 'user') {
      const resolved = resolvedAttachments?.get(message.id)
      const text = userTextWithFiles(message, resolved)
      const images = resolved?.filter((item): item is Extract<ResolvedAttachment, { kind: 'image' }> => item.kind === 'image') ?? []
      if (!images.length) {
        result.push({ role: 'user', content: text })
      } else {
        result.push({
          role: 'user',
          content: [
            ...images.map(image => ({
              type: 'image' as const,
              source: { type: 'base64' as const, media_type: image.mime, data: image.data }
            })),
            { type: 'text', text }
          ]
        })
      }
      continue
    }
    const content: ContentBlockParam[] = []
    if (message.text) content.push({ type: 'text', text: message.text })
    for (const call of message.calls) {
      const args = call.arguments
      content.push({
        type: 'tool_use', id: call.callId, name: call.name,
        input: args && typeof args === 'object' && !Array.isArray(args) ? args : { _invalid: args }
      })
    }
    result.push({ role: 'assistant', content })
  }
  return result
}

export async function anthropic(config: RuntimeConfig, input: Input, transport: typeof fetch): Promise<Generation> {
  const client = new Anthropic({
    apiKey: config.API_KEY, authToken: null, fetch: transport, maxRetries: 0, logLevel: 'off',
    baseURL: config.API_URL.replace(/\/v1(?:\/messages)?\/?$/, '')
  })
  const { system, messages } = context(input.layers)
  const tools = input.layers[1].tools.map(({ name, description, inputSchema }) => ({
    name, description, input_schema: toolSchema(inputSchema)
  }))
  const controller = new AbortController()
  const response = await client.messages.create({
    ...(input.effort && input.effort !== 'default' ? { output_config: { effort: input.effort } } : {}),
    model: input.model, stream: true, max_tokens: input.maxOutputTokens ?? config.context.outputReserveTokens,
    system, messages: serialize(messages, input.resolvedAttachments), tools: tools.length ? tools : undefined
  }, { signal: AbortSignal.any([input.signal, controller.signal]) }).asResponse()
  // SDK 0.71 defaults to console for malformed SSE unless the client is passed here.
  const stream = Stream.fromSSEResponse<RawMessageStreamEvent>(response, controller, client)

  const pending = new Map<number, { name: string; callId: string; raw: string; initial: string }>()
  let uncached: number | null = null
  let cached: number | null = null
  let created = 0
  let outputTokens: number | null = null
  let stop: string | null = null
  let ended = false
  for await (const event of stream) {
    const usage = event.type === 'message_start' ? event.message.usage
      : event.type === 'message_delta' ? event.usage : undefined
    if (usage) {
      input.onActivity?.('chunk')
      uncached = usage.input_tokens ?? uncached
      cached = usage.cache_read_input_tokens ?? cached
      created = usage.cache_creation_input_tokens ?? created
      outputTokens = usage.output_tokens ?? outputTokens
    }
    if (event.type === 'content_block_start') {
      const block = event.content_block
      if (block.type === 'text') input.onDelta(block.text)
      if (block.type === 'tool_use') {
        input.onActivity?.('chunk')
        input.onToolDraft?.(block.name)
        pending.set(event.index, { name: block.name, callId: block.id, raw: '', initial: JSON.stringify(block.input) })
      }
    }
    if (event.type === 'content_block_delta') {
      const { delta } = event
      if (delta.type === 'text_delta') input.onDelta(delta.text)
      if (delta.type === 'input_json_delta') {
        input.onActivity?.('chunk')
        const call = pending.get(event.index)
        if (!call) throw new StudioError('PROVIDER_INVALID_RESPONSE')
        call.raw += delta.partial_json
      }
    }
    if (event.type === 'message_delta') { stop = event.delta.stop_reason; input.onActivity?.('chunk') }
    if (event.type === 'message_stop') { ended = true; input.onActivity?.('chunk') }
  }
  if (!ended || !stop) throw new StudioError('PROVIDER_STREAM_INCOMPLETE')
  if (stop === 'max_tokens') throw new StudioError('PROVIDER_TRUNCATED')
  if (pending.size ? stop !== 'tool_use' : !['end_turn', 'refusal', 'stop_sequence'].includes(stop)) {
    throw new StudioError('PROVIDER_INVALID_RESPONSE')
  }
  return {
    stop, cached, created, outputTokens,
    inputTokens: uncached === null ? null : uncached + (cached ?? 0) + created,
    calls: Array.from(pending.values(), ({ name, callId, raw, initial }) => ({
      name, callId, arguments: parseArguments(raw || initial)
    }))
  }
}

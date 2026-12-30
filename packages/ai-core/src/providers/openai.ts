import OpenAI from 'openai'
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions'
import type { RuntimeConfig } from '@studio/config'
import { StudioError, type Message, type ResolvedAttachment } from '@studio/shared'
import { context, parseArguments, toolSchema, userTextWithFiles, type Generation, type Input } from './common'

function serialize(message: Message, resolvedAttachments?: Map<string, ResolvedAttachment[]>): ChatCompletionMessageParam {
  switch (message.role) {
    case 'user': {
      const resolved = resolvedAttachments?.get(message.id)
      const text = userTextWithFiles(message, resolved)
      const images = resolved?.filter((item): item is Extract<ResolvedAttachment, { kind: 'image' }> => item.kind === 'image') ?? []
      if (!images.length) return { role: 'user', content: text }
      return {
        role: 'user',
        content: [
          { type: 'text', text },
          ...images.map(image => ({
            type: 'image_url' as const,
            image_url: { url: `data:${image.mime};base64,${image.data}` }
          }))
        ]
      }
    }
    case 'assistant':
      return {
        role: 'assistant',
        content: message.text || null,
        tool_calls: message.calls.length ? message.calls.map(call => ({
          type: 'function', id: call.callId,
          function: { name: call.name, arguments: JSON.stringify(call.arguments) }
        })) : undefined
      }
    case 'tool':
      return { role: 'tool', tool_call_id: message.callId, content: JSON.stringify(message.result) }
  }
}

export async function openai(config: RuntimeConfig, input: Input, transport: typeof fetch): Promise<Generation> {
  const { API_URL, API_KEY } = config
  const client = new OpenAI({
    baseURL: API_URL.replace(/\/chat\/completions\/?$/, ''), apiKey: API_KEY,
    organization: null, project: null, fetch: transport, logLevel: 'off', maxRetries: 0
  })
  const { system, messages } = context(input.layers)
  const tools = input.layers[1].tools.map(({ name, description, inputSchema }) => ({
    type: 'function' as const, function: { name, description, parameters: toolSchema(inputSchema) }
  }))
  const stream = await client.chat.completions.create({
    ...(input.effort && input.effort !== 'default' ? { reasoning_effort: input.effort } : {}),
    model: input.model, stream: true, stream_options: { include_usage: true },
    max_completion_tokens: input.maxOutputTokens ?? config.context.outputReserveTokens,
    messages: [{ role: 'system', content: system }, ...messages.map(m => serialize(m, input.resolvedAttachments))],
    tools: tools.length ? tools : undefined
  }, { signal: input.signal })

  const pending = new Map<number, { callId: string; name: string; raw: string }>()
  let stop: string | null = null
  let usage
  let reasoningSummary = ''
  for await (const chunk of stream) {
    if (chunk.usage) { usage = chunk.usage; input.onActivity?.('chunk') }
    const choice = chunk.choices[0]
    if (!choice) continue
    const { delta, finish_reason } = choice
    if (finish_reason) { stop = finish_reason; input.onActivity?.('chunk') }
    // Only a relay's explicit public summary is displayable. Never capture reasoning_content.
    if ('reasoning_summary' in delta && typeof delta.reasoning_summary === 'string') {
      if (delta.reasoning_summary) input.onActivity?.('thought')
      reasoningSummary += delta.reasoning_summary
    }
    if (delta.content) input.onDelta(delta.content)
    if (delta.refusal) input.onDelta(delta.refusal)
    for (const part of delta.tool_calls ?? []) {
      input.onActivity?.('chunk')
      const call = pending.get(part.index) ?? { callId: '', name: '', raw: '' }
      if (part.id) call.callId = part.id
      if (part.function?.name) {
        call.name = part.function.name
        input.onToolDraft?.(part.function.name)
      }
      call.raw += part.function?.arguments ?? ''
      pending.set(part.index, call)
    }
  }
  if (!stop) throw new StudioError('PROVIDER_STREAM_INCOMPLETE')
  if (stop === 'length') throw new StudioError('PROVIDER_TRUNCATED')
  if (stop !== (pending.size ? 'tool_calls' : 'stop')) throw new StudioError('PROVIDER_INVALID_RESPONSE')
  return {
    stop, reasoningSummary, inputTokens: usage?.prompt_tokens ?? null, outputTokens: usage?.completion_tokens ?? null,
    cached: usage?.prompt_tokens_details?.cached_tokens ?? null,
    calls: Array.from(pending.values(), ({ name, callId, raw }) => ({ name, callId, arguments: parseArguments(raw) }))
  }
}

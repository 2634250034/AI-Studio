import { randomUUID } from 'node:crypto'
import { GoogleGenAI, type Content, type Part } from '@google/genai'
import { z } from 'zod'
import type { RuntimeConfig } from '@studio/config'
import { StudioError, type Message, type ResolvedAttachment } from '@studio/shared'
import { context, toolSchema, userTextWithFiles, type Generation, type Input } from './common'

function contents(messages: Message[], resolvedAttachments?: Map<string, ResolvedAttachment[]>): Content[] {
  const names = new Map<string, string>()
  const history: Content[] = []
  for (const message of messages) {
    if (message.role === 'tool') {
      const name = names.get(message.callId)
      if (!name) throw new StudioError('INVALID_CONTEXT')
      const part = { functionResponse: { name, response: { [message.isError ? 'error' : 'output']: message.result } } }
      const previous = history.at(-1)
      if (previous?.parts?.[0]?.functionResponse) previous.parts.push(part)
      else history.push({ role: 'user', parts: [part] })
      continue
    }
    const resolved = message.role === 'user' ? resolvedAttachments?.get(message.id) : undefined
    const text = message.role === 'user' ? userTextWithFiles(message, resolved) : message.text
    const parts: Part[] = text ? [{ text }] : []
    if (resolved) {
      for (const item of resolved) {
        if (item.kind === 'image') {
          parts.push({ inlineData: { mimeType: item.mime, data: item.data } })
        }
      }
    }
    if (message.role === 'assistant') {
      for (const call of message.calls) {
        names.set(call.callId, call.name)
        parts.push({
          functionCall: { name: call.name, args: z.record(z.string(), z.json()).parse(call.arguments) },
          thoughtSignature: call.thoughtSignature
        })
      }
    }
    if (parts.length) history.push({ role: message.role === 'assistant' ? 'model' : 'user', parts })
  }
  return history
}

export async function gemini(config: RuntimeConfig, input: Input, transport: typeof fetch): Promise<Generation> {
  const root = new URL(config.API_URL)
  const client = new GoogleGenAI({
    // The Developer API SDK requires a key at construction. Only the OAuth bearer travels on the wire.
    apiKey: 'oauth-transport', vertexai: false, apiVersion: 'v1beta',
    httpOptions: {
      baseUrl: root.origin, retryOptions: { attempts: 1 },
      fetch: async (url, init) => {
        const request = new Request(url, init)
        const target = new URL(request.url)
        if (target.origin !== root.origin || target.pathname !== root.pathname + '/models/' + input.model + ':streamGenerateContent') {
          throw new StudioError('INVALID_MODEL')
        }
        request.headers.delete('x-goog-api-key')
        request.headers.set('authorization', 'Bearer ' + config.API_KEY)
        return transport(request)
      }
    }
  })
  const { system, messages } = context(input.layers)
  const declarations = input.layers[1].tools.map(tool => ({
    name: tool.name, description: tool.description, parametersJsonSchema: toolSchema(tool.inputSchema)
  }))
  const stream = await client.models.generateContentStream({
    model: input.model, contents: contents(messages, input.resolvedAttachments),
    config: {
      systemInstruction: system, abortSignal: input.signal, maxOutputTokens: input.maxOutputTokens ?? config.context.outputReserveTokens,
      tools: declarations.length ? [{ functionDeclarations: declarations }] : undefined
    }
  })
  const calls: Generation['calls'] = []
  let stop: string | undefined
  let usage
  for await (const chunk of stream) {
    input.onActivity?.('chunk')
    if (chunk.usageMetadata) usage = chunk.usageMetadata
    const candidate = chunk.candidates?.[0]
    if (candidate?.finishReason) stop = candidate.finishReason
    for (const part of candidate?.content?.parts ?? []) {
      if (part.thought) {
        input.onActivity?.('thought')
        continue
      }
      if (part.text) input.onDelta(part.text)
      if (part.functionCall?.name) {
        input.onToolDraft?.(part.functionCall.name)
        calls.push({
          callId: randomUUID(), name: part.functionCall.name, arguments: z.json().parse(part.functionCall.args ?? {}),
          ...(part.thoughtSignature && { thoughtSignature: part.thoughtSignature })
        })
      }
    }
  }
  if (!stop) throw new StudioError('PROVIDER_STREAM_INCOMPLETE')
  if (stop === 'MAX_TOKENS') throw new StudioError('PROVIDER_TRUNCATED')
  if (stop !== 'STOP') throw new StudioError('PROVIDER_INVALID_RESPONSE')
  return {
    stop, calls, inputTokens: usage?.promptTokenCount ?? null,
    outputTokens: usage?.candidatesTokenCount == null ? null : usage.candidatesTokenCount + (usage.thoughtsTokenCount ?? 0),
    cached: usage?.cachedContentTokenCount ?? null
  }
}

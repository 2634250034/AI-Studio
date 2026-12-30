import { createHash } from 'node:crypto'
import type { Layers, Message } from '@studio/shared'
import { textTokens } from '@studio/shared/tokens'
import { context } from '../providers/common'

function messageTokens(message: Message) {
  const content = message.role === 'tool' ? JSON.stringify(message.result) : message.text
  const calls = message.role === 'assistant' && message.calls.length ? JSON.stringify(message.calls) : ''
  const attachments = message.role === 'user' && message.attachments?.length
    ? message.attachments.reduce((sum, item) => sum + (item.kind === 'image' ? 1000 : Math.min(Math.ceil(item.size / 3), 4000)), 0)
    : 0
  return 4 + textTokens(content) + textTokens(calls) + attachments
}

export function estimateTokens(layers: Layers) {
  const { system, messages } = context(layers)
  const tools = layers[1].tools
  const prefix = 7 + textTokens(system) + (tools.length ? textTokens(JSON.stringify(tools)) : 0)
  return messages.reduce((total, message) => total + messageTokens(message), prefix)
}

interface Anchor {
  prefix: string
  length: number
  tokens: number
}

// Stored message IDs are immutable. Reuse usage only while the same prefix is replayed.
function fingerprint(model: string, layers: Layers, length: number) {
  const [base, index, dynamic, { snapshot, roleAnchor, messages }] = layers
  return createHash('sha256').update(JSON.stringify([
    model, base, index, dynamic, snapshot, roleAnchor, messages.slice(0, length).map(m => m.id)
  ])).digest('hex')
}

export function createCalibration() {
  const anchors = new Map<string, Anchor>()
  return {
    estimate(id: string, model: string, layers: Layers) {
      const anchor = anchors.get(id)
      const messages = layers[3].messages
      if (!anchor || messages.length < anchor.length || anchor.prefix !== fingerprint(model, layers, anchor.length)) {
        return estimateTokens(layers)
      }
      return messages.slice(anchor.length).reduce((n, m) => n + messageTokens(m), anchor.tokens)
    },
    record(id: string, model: string, layers: Layers, tokens: number | null) {
      if (tokens === null) return
      const length = layers[3].messages.length
      anchors.delete(id)
      if (anchors.size >= 128) anchors.delete(anchors.keys().next().value!)
      anchors.set(id, { prefix: fingerprint(model, layers, length), length, tokens })
    }
  }
}

import { expect, it } from 'vitest'
import { parseConfig } from '@studio/config'
import type { Attachment, Layers } from '@studio/shared'
import { estimateTokens } from '../src/context/tokens'
import { createProvider } from '../src/providers'
import { redactTraceBody } from '../src/providers/common'

const fakeBase64 = 'A'.repeat(240)
const sampleImage: Attachment = {
  id: '11111111-1111-4111-8111-111111111111',
  kind: 'image', name: 'ui.png', mime: 'image/png', size: 1200,
  sha256: 'a'.repeat(64), url: '/api/attachments/11111111-1111-4111-8111-111111111111'
}
const sampleFile: Attachment = {
  id: '22222222-2222-4222-8222-222222222222',
  kind: 'file', name: 'demo.ts', mime: 'text/typescript', size: 400,
  sha256: 'b'.repeat(64), url: '/api/attachments/22222222-2222-4222-8222-222222222222'
}

const config = parseConfig({
  API_KEY: 'mock', API_URL: 'https://mock.invalid/v1', protocol: 'openai', models: { main: 'gpt-4o' }
})

function layersWith(attachments: Attachment[]): Layers {
  return ['base', { tools: [], skills: [] }, { profile: null, skills: [] }, {
    messages: [{ id: 'm1', role: 'user', text: 'check this', attachments }],
    snapshot: null, roleAnchor: null
  }]
}

it('serializes images and text attachments for OpenAI while stripping base64 in trace captures', async () => {
  let wireBody = ''
  let traceBody = ''
  const sse = 'data: {"id":"1","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":null}]}\n\n' +
    'data: {"id":"1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n' +
    'data: [DONE]\n\n'
  const mockFetch: typeof fetch = async (input, init) => {
    wireBody = input instanceof Request ? await input.clone().text() : String(init?.body ?? '')
    return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  const provider = createProvider(config, mockFetch)
  await provider({
    model: 'gpt-4o',
    layers: layersWith([sampleImage, sampleFile]),
    signal: AbortSignal.timeout(5000),
    resolveAttachment: async att => att.kind === 'image'
      ? { kind: 'image', name: att.name, mime: 'image/png', data: fakeBase64 }
      : { kind: 'file', name: att.name, mime: att.mime, text: 'export const x = 42' },
    onRequest: async body => { traceBody = body },
    onDelta: () => {}
  })
  expect(wireBody).toContain(`data:image/png;base64,${fakeBase64}`)
  expect(wireBody).toContain('<attachment name=\\"demo.ts\\" mime=\\"text/typescript\\">')
  expect(wireBody).toContain('export const x = 42')
  expect(traceBody).not.toContain(fakeBase64)
  expect(traceBody).toContain('[omitted:240chars]')
})

it('redacts base64 image payloads for anthropic and gemini trace snapshots', () => {
  const anth = JSON.stringify({ type: 'base64', media_type: 'image/png', data: fakeBase64 })
  expect(redactTraceBody(anth)).not.toContain(fakeBase64)
  expect(redactTraceBody(anth)).toContain('[omitted:240chars]')

  const gem = JSON.stringify({ inlineData: { mimeType: 'image/jpeg', data: fakeBase64 } })
  expect(redactTraceBody(gem)).not.toContain(fakeBase64)
  expect(redactTraceBody(gem)).toContain('[omitted:240chars]')
})

it('accounts for image and file attachments in token estimation', () => {
  const plain = estimateTokens(layersWith([]))
  const withImage = estimateTokens(layersWith([sampleImage]))
  const withFile = estimateTokens(layersWith([sampleFile]))
  expect(withImage - plain).toBeGreaterThanOrEqual(1000)
  expect(withFile).toBeGreaterThan(plain)
})

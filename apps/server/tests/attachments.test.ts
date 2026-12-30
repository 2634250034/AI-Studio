import { expect, it } from 'vitest'
import { parseConfig } from '@studio/config'
import { DEFAULT_ATTACHMENT_PROMPT, type Attachment, type Provider } from '@studio/shared'
import { createServer } from '../src'
import { detectImageMime } from '../src/attachments'

const pngHeader = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  ...Array(64).fill(0x41)
])

function buildMultipart(fieldName: string, fileName: string, contentType: string, content: Buffer) {
  const boundary = '----studio-test-boundary-' + Math.random().toString(16).slice(2)
  const head = Buffer.from(
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="${fieldName}"; filename="${fileName}"\r\n` +
    `Content-Type: ${contentType}\r\n\r\n`
  )
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`)
  return {
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    payload: Buffer.concat([head, content, tail])
  }
}

function makeApp(provider?: Provider) {
  const config = parseConfig({
    API_KEY: 'dummy-key',
    API_URL: 'https://example.invalid/v1',
    protocol: 'openai',
    models: { main: 'gpt-4o' }
  })
  return createServer({ config, database: ':memory:', fixture: true, provider })
}

it('detects image formats strictly by magic bytes', () => {
  expect(detectImageMime(pngHeader)).toBe('image/png')
  expect(detectImageMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00]))).toBe('image/jpeg')
  expect(detectImageMime(Buffer.from('GIF89a......'))).toBe('image/gif')
  expect(detectImageMime(Buffer.from('RIFF\x00\x00\x00\x00WEBP'))).toBe('image/webp')
  expect(detectImageMime(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'))).toBeNull()
})

it('uploads images and text files, serves SVG safely as attachment, and blocks sensitive/binary files', async () => {
  const app = makeApp()
  try {
    const imgReq = buildMultipart('file', 'shot.png', 'image/png', pngHeader)
    const imgRes = await app.inject({ method: 'POST', url: '/api/attachments', ...imgReq })
    expect(imgRes.statusCode).toBe(201)
    const img = imgRes.json() as Attachment
    expect(img).toMatchObject({ kind: 'image', name: 'shot.png', mime: 'image/png', url: '/api/attachments/' + img.id })

    const getImg = await app.inject({ method: 'GET', url: img.url })
    expect(getImg.statusCode).toBe(200)
    expect(getImg.headers['content-type']).toBe('image/png')
    expect(getImg.headers['x-content-type-options']).toBe('nosniff')
    expect(getImg.headers['cache-control']).toBe('private, no-store')

    const svgReq = buildMultipart('file', 'icon.svg', 'image/svg+xml', Buffer.from('<svg></svg>'))
    const svgRes = await app.inject({ method: 'POST', url: '/api/attachments', ...svgReq })
    expect(svgRes.statusCode).toBe(201)
    const svg = svgRes.json() as Attachment
    expect(svg.kind).toBe('file')
    const getSvg = await app.inject({ method: 'GET', url: svg.url })
    expect(getSvg.headers['content-type']).toContain('text/plain')
    expect(getSvg.headers['content-disposition']).toContain('attachment')

    const envReq = buildMultipart('file', '.env', 'text/plain', Buffer.from('FOO=bar'))
    expect((await app.inject({ method: 'POST', url: '/api/attachments', ...envReq })).statusCode).toBe(403)

    const keyReq = buildMultipart('file', 'note.txt', 'text/plain', Buffer.from('-----BEGIN RSA PRIVATE KEY-----\nabc'))
    expect((await app.inject({ method: 'POST', url: '/api/attachments', ...keyReq })).statusCode).toBe(403)

    const binReq = buildMultipart('file', 'bad.txt', 'text/plain', Buffer.from([0x61, 0x00, 0x62]))
    expect((await app.inject({ method: 'POST', url: '/api/attachments', ...binReq })).statusCode).toBe(400)
  } finally {
    await app.close()
  }
})

it('allows sending attachment-only messages, resolves them for the model, and persists metadata only', async () => {
  let seenText = ''
  let resolvedKind = ''
  let resolvedMime = ''
  const provider: Provider = async input => {
    await input.onRequest('{}')
    const userMsg = input.layers[3].messages.find(m => m.role === 'user')
    if (userMsg?.role === 'user') {
      seenText = userMsg.text
      const att = userMsg.attachments?.[0]
      if (att && input.resolveAttachment) {
        const res = await input.resolveAttachment(att)
        if (res) {
          resolvedKind = res.kind
          resolvedMime = res.mime
        }
      }
    }
    input.onDelta('看到了图片')
    return {
      text: '看到了图片', calls: [],
      generation: {
        rawOutput: '看到了图片', reasoningSummary: null, ttftMs: 1,
        usage: { inputTokens: 100, outputTokens: 10, cachedInputTokens: 0, cacheHit: false, estimatedCostUsd: null }
      }
    }
  }
  const app = makeApp(provider)
  try {
    const convRes = await app.inject({ method: 'POST', url: '/api/conversations', payload: { role: 'frontend', mode: 'workflow' } })
    const { conversationId } = convRes.json() as { conversationId: string }

    const imgReq = buildMultipart('file', 'ui.png', 'image/png', pngHeader)
    const img = (await app.inject({ method: 'POST', url: '/api/attachments', ...imgReq })).json() as Attachment

    const chatRes = await app.inject({
      method: 'POST',
      url: '/api/chat',
      payload: { conversationId, text: '', attachmentIds: [img.id] }
    })
    expect(chatRes.statusCode).toBe(200)
    expect(chatRes.body).toContain('看到了图片')
    expect(seenText).toBe(DEFAULT_ATTACHMENT_PROMPT)
    expect(resolvedKind).toBe('image')
    expect(resolvedMime).toBe('image/png')

    const hist = (await app.inject({ method: 'GET', url: `/api/conversations/${conversationId}` })).json() as {
      messages: { message: { role: string; text?: string; attachments?: Attachment[] } }[]
    }
    const storedUser = hist.messages.find(r => r.message.role === 'user')?.message
    expect(storedUser?.text).toBe(DEFAULT_ATTACHMENT_PROMPT)
    expect(storedUser?.attachments).toEqual([img])
    expect(JSON.stringify(storedUser)).not.toContain('base64')
  } finally {
    await app.close()
  }
})

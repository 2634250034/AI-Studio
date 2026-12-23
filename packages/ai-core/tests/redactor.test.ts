import { expect, it } from 'vitest'
import { parseConfig } from '@studio/config'
import { createRedactor } from '../src/guardrails/redactor'

const cfg = parseConfig({ protocol: 'openai', API_KEY: 'a-realistic-test-secret', API_URL: 'https://mock.invalid', models: { main: 'fake' } })
const { sanitize, stream } = createRedactor(cfg)
it('keeps request JSON untouched when safe and handles nested credentials', () => {
  const clean = '{ "hello": "世界", "max_tokens": 50 }'
  expect(sanitize(clean)).toBe(clean)
  const body = { apiKey: 'unknown1', content: JSON.stringify({ PASSWORD: 'unknown2' }),
    tools: [{ headers: { Authorization: 'unknown3' } }], reply: cfg.API_KEY }
  const result = sanitize(JSON.stringify(body))
  expect(result).not.toContain('unknown')
  expect(result).not.toContain(cfg.API_KEY)
  expect(sanitize(result)).toEqual(result)
})
it.each([cfg.API_KEY, cfg.API_URL, 'api_key: unknown', 'Bearer unknown', '{"secret":"unknown"}'])(
  'protects values even when streamed one character at a time %#', text => {
    const filter = stream()
    const out = [...text].map(c => filter.push(c)).join('') + filter.finish()
    expect(out).not.toContain('unknown')
    expect(out).not.toContain(text)
  }
)

it('protects a standalone auth value returned by an external tool without corrupting IDs', () => {
  const { sanitize } = createRedactor(parseConfig({ ...cfg, mcpServers: [
    { name: 'http', enabled: true, transport: 'http', url: 'https://example.invalid', timeoutMs: 50,
      headers: { Authorization: 'Bearer fixture-value' } },
    { name: 'local', enabled: true, transport: 'stdio', command: 'mock', args: [],
      timeoutMs: 50, env: { VERBOSE: '1', CLIENT_SECRET: 'env-private' } }
  ] }))
  expect(sanitize({ id: 'f1', text: 'fixture-value env-private' }))
    .toEqual({ id: 'f1', text: '[REDACTED] [REDACTED]' })
})

it('removes balance endpoint and its separate credentials from trace and text', () => {
  const url = 'https://balance.invalid/account'
  const { sanitize } = createRedactor(parseConfig({ ...cfg, quota: {
    provider: { url, unit: 'USD', field: 'available', headers: { Authorization: 'Bearer secret-balance-key' } }
  } }))
  expect(sanitize({ text: url + ' secret-balance-key' })).toEqual({ text: '[REDACTED] [REDACTED]' })
})

it.each([
  ['[参考]', '(链接)', '继续阅读。'],
  ['function demo() {', 'return 1', '}'],
  ['Token', ' 用量', '说明。'],
  ['{"name": "test",', '"value": 1', '}']
])('streams ordinary markdown or code before the final chunk: %s', (...parts) => {
  const filter = stream()
  const chunks = parts.map(part => filter.push(part))
  expect(chunks.slice(0, 2).join('')).not.toBe('')
  expect(chunks.join('') + filter.finish()).toBe(parts.join(''))
})

it.each([
  'authorization: Bearer hidden-value\n正文',
  '{"api_key": "hidden value", "ok":true}',
  '{"secret":{"name":"hidden value"}}',
  'password = "hidden value" done',
  '{"secr\\u0065t":"hidden value"}',
  JSON.stringify({ nested: JSON.stringify({ apiKey: 'hidden value' }) }),
  'Bearer hidden-value',
  'const key = "' + cfg.API_KEY + '"'
])('never discloses credentials at any split point %#', text => {
  for (let i = 1; i < text.length; i++) {
    const filter = stream()
    const out = filter.push(text.slice(0, i)) + filter.push(text.slice(i)) + filter.finish()
    expect(out).not.toContain('hidden')
    expect(out).not.toContain(cfg.API_KEY)
  }
})

it('withholds unresolved fields and credential fragments on interruption', () => {
  const { partial } = createRedactor(cfg)
  expect(partial('正文 password="hidden words')).toBe('正文 [REDACTED]')
  expect(partial('正文 ' + cfg.API_KEY.slice(0, 10))).toBe('正文 [REDACTED]')
  expect(partial('普通 Token 和 [链接](url) {')).toBe('普通 Token 和 [链接](url) {')
})

it.each([
  'const token = useSession()',
  'const token = uni.getStorageSync("token")',
  "const accessToken = localStorage.getItem('access_token') || ''",
  'const headers = { token: token, Authorization: token }',
  'const apiKey = process.env.SERVICE_KEY',
  'const api_url = "http://127.0.0.1:8080/api"',
  "if (token === null) return",
])('keeps code references intact in file results, review payloads and nested requests: %s', source => {
  const result = { text: source, oldText: source, request: JSON.stringify({ content: source }) }
  expect(sanitize(result)).toEqual(result)
  expect(sanitize('source ' + source)).toBe('source ' + source)
})

it.each([
  'const token = "hidden-value"',
  "const token = 'hidden-value'",
  'token: hiddenValue',
  'const token = load("hidden-value")',
  'const token = getToken() + "hidden-value"',
  'const api_url = "https://hidden-value@example.invalid"',
  'const api_url = "https://example.invalid?key=hidden-value"',
  'api_key = hidden-value',
  'Authorization: Bearer hidden-value',
  '{"token":"hidden-value"}'
])('retains redaction of literals and ambiguous expressions %#', text => {
  expect(sanitize(text)).not.toContain('hidden')
})

it('never exempts configured private values or real JSON credential fields', () => {
  expect(sanitize('const api_url = "' + cfg.API_URL + '"')).not.toContain(cfg.API_URL)
  expect(sanitize({ token: 'token', apiKey: 'useSession()' })).toEqual({ token: '[REDACTED]', apiKey: '[REDACTED]' })
})

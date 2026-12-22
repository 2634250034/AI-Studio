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

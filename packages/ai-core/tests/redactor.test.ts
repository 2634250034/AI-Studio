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

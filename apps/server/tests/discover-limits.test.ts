import { expect, it } from 'vitest'
import { discoverWithLimits } from '../src/models/presets'

it('extracts vendor context/output limits when provided and falls back to model-family defaults', async () => {
  const mockFetch: typeof fetch = async () => Response.json({
    data: [
      { id: 'gemini-4-helium', inputTokenLimit: 1048576, outputTokenLimit: 65536 },
      { id: 'gemini-2.5-pro' },
      { id: 'models/gemini-2.5-flash', context_length: 500000, max_output_tokens: 32768 },
      { id: 'non-gemini-model' }
    ]
  })
  const res = await discoverWithLimits('gemini', 'test-key-123456', mockFetch)
  expect(res.models).toEqual(['gemini-4-helium', 'gemini-2.5-pro', 'gemini-2.5-flash'])
  expect(res.limits['gemini-4-helium']).toEqual({ windowTokens: 1048576, maxOutputTokens: 65536 })
  expect(res.limits['gemini-2.5-pro']).toEqual({ windowTokens: 1048576, maxOutputTokens: 65536 })
  expect(res.limits['gemini-2.5-flash']).toEqual({ windowTokens: 500000, maxOutputTokens: 32768 })
})

it('clamps discovered maxOutputTokens to at most 50% of windowTokens', async () => {
  const mockFetch: typeof fetch = async () => Response.json({
    data: [{ id: 'gpt-custom', context_window: 16384, max_completion_tokens: 32768 }]
  })
  const res = await discoverWithLimits('openai', 'test-key-123456', mockFetch)
  expect(res.limits['gpt-custom']).toEqual({ windowTokens: 16384, maxOutputTokens: 8192 })
})

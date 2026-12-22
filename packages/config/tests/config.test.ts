import { readFileSync } from 'node:fs'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { loader, parseConfig } from '../src'

const template = JSON.parse(readFileSync(new URL('../../../config.example.json', import.meta.url), 'utf8'))
const valid = { protocol: 'openai', models: { main: 'mock' }, API_KEY: 'dummy-secret', API_URL: 'https://example.invalid/v1' }

it('rejects placeholders, accepts the minimal and full file and freezes nested groups', () => {
  expect(() => parseConfig(template)).toThrow('CONFIG_INVALID')
  const cfg = parseConfig(valid)
  expect(Object.isFrozen(cfg.context)).toBe(true)
  expect(cfg).toEqual({ ...template, ...valid })
  expect(parseConfig({ ...template, ...valid, protocol: 'anthropic' }).protocol).toBe('anthropic')
})

it.each([
  { protocol: undefined }, { models: {} }, { API_KEY: '<YOUR_API_KEY>' },
  { API_URL: template.API_URL }, { API_URL: 'http://remote.invalid' },
  { API_URL: 'https://user:pass@example.invalid' }, { unknown: 1 },
  { agent: { maxSteps: 0, timeoutMs: 80 } },
  { context: { windowTokens: 100, outputReserveTokens: 30, compressionThresholdTokens: 70 } }
])('fails closed for invalid service parameters %#', params => {
  expect(() => parseConfig({ ...valid, ...params })).toThrow('CONFIG_INVALID')
})

it('accepts explicit activation, defaults to disabled and rejects duplicate names', () => {
  const item = { name: 'x', enabled: true, timeoutMs: 200, transport: 'http', url: valid.API_URL }
  expect(parseConfig({ ...valid, mcpServers: [item] }).mcpServers[0].enabled).toBe(true)
  expect(parseConfig({ ...valid, mcpServers: [{ ...item, enabled: undefined }] }).mcpServers[0].enabled).toBe(false)
  expect(() => parseConfig({ ...valid, mcpServers: [item, item] })).toThrow('CONFIG_INVALID')
})

it('loads only the specified root and returns no parser input or unknown field names', async () => {
  const root = await mkdtemp(join(tmpdir(), 'studio-config-'))
  const path = join(root, 'config.json')
  await expect(loader.load(root)).rejects.toThrow(/^CONFIG_MISSING$/)
  await writeFile(path, '{"secret":"dummy-secret"')
  await expect(loader.load(root)).rejects.toThrow(/^CONFIG_INVALID_JSON$/)
  await writeFile(path, JSON.stringify({ API_KEY: valid.API_KEY, API_URL: valid.API_URL, [valid.API_KEY]: true }))
  await expect(loader.load(root)).rejects.toThrow(/^CONFIG_INVALID · protocol · models.main · 存在不支持的字段$/)
  await writeFile(path, JSON.stringify(valid))
  await expect(loader.load(root)).resolves.toMatchObject(valid)
})

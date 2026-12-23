import { readFileSync } from 'node:fs'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { contextBudget, loader, parseConfig } from '../src'

const template = JSON.parse(readFileSync(new URL('../../../config.example.json', import.meta.url), 'utf8'))
const valid = { protocol: 'openai', models: { main: 'mock' }, API_KEY: 'dummy-secret', API_URL: 'https://example.invalid/v1' }

it('rejects placeholders, accepts the minimal and full file and freezes nested groups', () => {
  expect(() => parseConfig(template)).toThrow('CONFIG_INVALID')
  const { auth, ...example } = template
  expect(() => parseConfig({ ...valid, auth })).toThrow('CONFIG_INVALID')
  const cfg = parseConfig(valid)
  expect(Object.isFrozen(cfg.context)).toBe(true)
  expect(cfg).toEqual({ ...example, ...valid, modelOptions: [
    { name: 'mock', windowTokens: 16384, efforts: ['default'] }
  ] })
  expect(parseConfig({ ...example, ...valid, protocol: 'anthropic' }).protocol).toBe('anthropic')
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

it('normalizes the default effort and adds the main model to the selectable catalog', () => {
  const cfg = parseConfig({ ...valid, modelOptions: [{ name: 'extra', efforts: ['low', 'high', 'low'] }] })
  expect(cfg.modelOptions).toEqual([
    { name: 'mock', efforts: ['default'], windowTokens: 16384 },
    { name: 'extra', efforts: ['default', 'low', 'high'], windowTokens: 16384 }
  ])
  expect(cfg.reviewDefault).toBe('auto')
})

it.each([
  { modelOptions: [{ name: 'extra' }, { name: 'extra' }] },
  { modelOptions: [{ name: 'invalid', windowTokens: 256 }] },
  { modelOptions: [{ name: 'invalid', efforts: ['unsupported'] }] },
  { quota: { monthlyTokens: -1 } },
  { quota: { provider: { url: 'http://unsafe.invalid', field: 'result.amount', unit: 'USD' } } }
])('rejects invalid catalog and quota settings %#', fields => {
  expect(() => parseConfig({ ...valid, ...fields })).toThrow('CONFIG_INVALID')
})

it('requires a root origin and a password hash when enterprise authentication is enabled', () => {
  const admin = { username: 'operator', passwordHash: ['scrypt', 'a'.repeat(32), 'b'.repeat(128)].join('$') }
  const auth = { admin, publicOrigin: 'https://studio.invalid/' }
  expect(parseConfig({ ...valid, auth }).auth?.publicOrigin).toBe('https://studio.invalid')
  for (const value of ['invalid', 'http://studio.invalid', 'https://studio.invalid/path']) {
    expect(() => parseConfig({ ...valid, auth: { ...auth, publicOrigin: value } })).toThrow('CONFIG_INVALID')
  }
  expect(() => parseConfig({ ...valid, auth: { ...auth, admin: { ...admin, passwordHash: 'plaintext' } } })).toThrow('CONFIG_INVALID')
})

it('accepts only administrator-defined preview commands with a port and unique project/name', () => {
  const entry = { projectId: crypto.randomUUID(), name: 'web', command: process.execPath, args: ['app.js', '{port}'] }
  expect(parseConfig({ ...valid, previewCommands: [entry] }).previewCommands[0].startupTimeoutMs).toBe(20000)
  for (const list of [[entry, entry], [{ ...entry, command: 'node' }], [{ ...entry, args: [] }],
    [{ ...entry, projectId: 'fake' }], [{ ...entry, maxRuntimeMs: 100 }]]) {
    expect(() => parseConfig({ ...valid, previewCommands: list })).toThrow('CONFIG_INVALID')
  }
})

it('scales compression with the selected input budget, respecting output reserve and model caps', () => {
  const { context } = parseConfig(valid)
  expect(contextBudget(context, { windowTokens: 1050000, maxInputTokens: 922000 }))
    .toEqual({ inputBudget: 922000, compressionAt: 737600 })
  expect(contextBudget(context, { windowTokens: 1000000 }))
    .toEqual({ inputBudget: 997952, compressionAt: 798361 })
  for (const compressionThresholdRatio of [0, -1, 1, 2]) {
    expect(() => parseConfig({ ...valid, context: { ...context, compressionThresholdRatio } })).toThrow()
  }
  expect(() => parseConfig({ ...valid, modelOptions: [{ name: 'mock', windowTokens: 9000, maxInputTokens: 9001 }] })).toThrow()
})

it('defaults to reviewed project edits and accepts only uniquely named project check commands', () => {
  expect(parseConfig(valid).projectReviewDefault).toBe('manual')
  const command = { projectId: crypto.randomUUID(), name: 'typecheck', command: process.execPath, args: ['--version'] }
  expect(parseConfig({ ...valid, checkCommands: [command] }).checkCommands[0].timeoutMs).toBe(30000)
  for (const checks of [[command, command], [{ ...command, command: 'node' }], [{ ...command, args: ['bad\0arg'] }]]) {
    expect(() => parseConfig({ ...valid, checkCommands: checks })).toThrow('CONFIG_INVALID')
  }
})

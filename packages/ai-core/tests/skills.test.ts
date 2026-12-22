import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { parseConfig } from '@studio/config'
import { openDatabase } from '@studio/database'
import type { AssemblyInput, Layers, Provider, Store, Tool, ToolCall } from '@studio/shared'
import { generate } from '../src/agent/generate'
import { createRuntime } from '../src/runtime'
import { createSkillRegistry, meetingVersion } from '../src/skills'

const config = parseConfig({
  API_KEY: 'dummy', API_URL: 'https://example.invalid', protocol: 'openai', models: { main: 'test' }
})
let root: string
let store: Store
let conversationId: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'studio-skills-'))
  store = openDatabase(':memory:', { details: true, sanitize: value => value })
  conversationId = store.createConversation('frontend')
})
afterEach(() => {
  store.close()
  rmSync(root, { recursive: true, force: true })
})

function fixture(name: string, options = {}) {
  const dir = join(root, name)
  mkdirSync(dir)
  writeFileSync(join(dir, 'index.json'), JSON.stringify({
    name, when: 'short index', task: 'chat', triggers: [], boundTools: [], ...options
  }))
  return (instructions: string) => writeFileSync(join(dir, 'body.json'), JSON.stringify({
    instructions, outputFormat: 'list'
  }))
}

function capture(calls: ToolCall[] = []) {
  const layers: Layers[] = []
  const provider: Provider = async req => {
    layers.push(req.layers)
    await req.onRequest(JSON.stringify(req.layers))
    const usage = { inputTokens: 1, outputTokens: 1, cachedInputTokens: null, cacheHit: null, estimatedCostUsd: null }
    return {
      text: 'done', calls: layers.length === 1 ? calls : [],
      generation: { rawOutput: 'done', reasoningSummary: null, ttftMs: 1, usage }
    }
  }
  return { layers, provider }
}

const request = (text: string, skill?: string) => ({
  conversationId, text, skill, signal: new AbortController().signal, emit: vi.fn()
})

it('reads only the authorized index until selected, then keeps one consistent body per registry', async () => {
  const write = fixture('notes', { triggers: ['make notes'] })
  const skills = createSkillRegistry(root)
  const { layers, provider } = capture()
  const runtime = createRuntime({ config, store, provider, skills })
  await runtime.run(request('other'))
  expect(layers[0][1].skills).toEqual([{ name: 'notes', when: 'short index' }])
  expect(layers[0][2].skills).toEqual([])
  write('first')
  await runtime.run(request('MAKE NOTES'))
  write('changed')
  await runtime.run(request('explicit', 'notes'))
  expect(layers[1][2].skills[0].instructions).toBe('first')
  expect(layers[2][2].skills).toEqual(layers[1][2].skills)
  expect(layers[2][0]).toBe(layers[0][0])
})

it('rejects unknown, restricted and meeting-only requests before recording a chat turn', async () => {
  fixture('internal', { roles: ['backend'], triggers: ['trigger'] })
  const skills = createSkillRegistry(root)
  expect(skills.route('trigger', 'frontend')).toBeUndefined()
  expect(skills.index('chat', 'frontend')).toEqual([])
  const { provider } = capture()
  const runtime = createRuntime({ config, store, provider, skills })
  for (const name of ['internal', '../missing', 'unknown']) {
    await expect(runtime.run(request('question', name))).rejects.toMatchObject({ code: 'SKILL_FORBIDDEN' })
  }
  const defaults = createRuntime({ config, store, provider })
  await expect(defaults.run(request('question', 'meeting-extract'))).rejects.toMatchObject({ code: 'SKILL_FORBIDDEN' })
  expect(store.history(conversationId)).toEqual([])
})

it('prefers explicit choices, intersects grants and records the actual activation in each prompt', async () => {
  fixture('auto', { triggers: ['trigger'] })('ignore')
  fixture('limited', { boundTools: ['allowed', 'absent'] })('selected')
  const skills = createSkillRegistry(root)
  const execute = vi.fn(async () => 'ok')
  const tool: Tool = { name: 'allowed', description: 'test', input: z.object({}), output: z.string(), execute }
  const forbidden = { ...tool, name: 'forbidden', execute: vi.fn(async () => 'unexpected') }
  const { layers, provider } = capture([
    { name: 'forbidden', callId: 'a', arguments: {} }, { name: 'allowed', callId: 'b', arguments: {} }
  ])
  const runtime = createRuntime({ config, store, provider, skills, tools: [tool, forbidden] })
  await runtime.run(request('trigger', 'limited'))
  expect(execute).toHaveBeenCalledTimes(1)
  expect(forbidden.execute).not.toHaveBeenCalled()
  expect(layers[1][3].messages).toContainEqual(expect.objectContaining({
    role: 'tool', isError: true, result: { code: 'TOOL_FORBIDDEN', paths: [] }
  }))
  const trace = await store.tracer.read(store.listTraces(conversationId)[0].traceId)
  const activations = trace!.spans.filter(span => span.kind === 'SkillActivation')
  expect(activations).toHaveLength(2)
  for (const [i, activation] of activations.entries()) {
    expect(layers[i][1].tools.map(tool => tool.name)).toEqual(['allowed'])
    expect(layers[i][2].skills[0]).toMatchObject({ name: 'limited', boundTools: ['allowed'] })
    expect(trace!.spans.find(s => s.spanId === activation.parentSpanId)?.kind).toBe('PromptAssembly')
    expect(activation.data?.injectedContent).toEqual(JSON.stringify(layers[i][2].skills[0]))
  }
})

it('fails closed on malformed selected bodies, never invoking the provider', async () => {
  fixture('missing', { triggers: ['run'] })
  const { layers, provider } = capture()
  const runtime = createRuntime({ config, store, provider, skills: createSkillRegistry(root) })
  const input = request('run')
  await runtime.run(input)
  expect(layers).toEqual([])
  expect(input.emit).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'error', code: 'INVALID_SKILL' }))
})

it('routes the built-in notes skill only from the current user message and restores tools on the next turn', async () => {
  const { layers, provider } = capture()
  const tool: Tool = { name: 'echo', description: 'echo', input: z.object({}), output: z.string(), execute: async () => 'ok' }
  const runtime = createRuntime({ config, store, provider, tools: [tool] })
  await runtime.run(request('帮我整理会议纪要'))
  await runtime.run(request('下一条'))
  expect(layers[0][1].tools).toEqual([])
  expect(layers[0][2].skills[0].name).toBe('meeting-notes')
  expect(layers[1][1].tools.map(tool => tool.name)).toEqual(['echo'])
  expect(layers[1][2].skills).toEqual([])
})

it('isolates extraction and projection from chat history and tools', async () => {
  const { layers, provider } = capture()
  const skills = createSkillRegistry()
  const source = { conversationId: null, userSeq: null }
  const parent = await store.tracer.startTrace(source)
  store.append(conversationId, { role: 'user', text: 'chat-only', id: 'u' })
  const input: AssemblyInput = {
    parent, step: 1, purpose: 'main', task: 'extract', signal: new AbortController().signal,
    conversationId, role: 'frontend', profile: { ...store.getProfile('frontend'), response_bias: 'biased' },
    available: { tools: [{ name: 'forbidden', inputSchema: {}, description: 'x' }], skills: [] },
    selectedSkills: ['meeting-extract'], incoming: [{ id: 'm', role: 'user', text: '{"rawMinutes":"原文"}' }]
  }
  const deps = { config, store, provider, skills }
  await generate(deps, input, vi.fn())
  await generate(deps, { ...input, task: 'project', selectedSkills: ['meeting-project'],
    incoming: [{ id: 'p', role: 'user', text: '{"facts":[]}' }] }, vi.fn())
  expect(layers[0][2].profile).toBeNull()
  expect(layers[1][2].profile).toMatchObject({ role: 'frontend', response_bias: 'biased' })
  expect(layers[0][2].skills[0].name).toBe('meeting-extract')
  expect(layers[1][2].skills[0].name).toBe('meeting-project')
  expect(layers[0][0]).not.toBe(layers[1][0])
  expect(JSON.stringify(layers)).not.toMatch(/chat-only|forbidden/)
  expect(JSON.stringify(layers[1])).not.toContain('rawMinutes')
  const illicit = capture([{ callId: 'a', name: 'forbidden', arguments: {} }])
  await expect(generate({ ...deps, provider: illicit.provider }, input, vi.fn()))
    .rejects.toMatchObject({ code: 'TOOL_FORBIDDEN' })
  await parent.finish({ status: 'succeeded' }, source)
})

it('changes the projection version when an updated skill becomes effective', () => {
  const write = fixture('meeting-project', { task: 'project' })
  write('v1')
  const skills = createSkillRegistry(root)
  const version = meetingVersion(skills)
  write('v2')
  expect(meetingVersion(skills)).toBe(version)
  expect(meetingVersion(createSkillRegistry(root))).not.toBe(version)
})

import { expect, it } from 'vitest'
import type { WorkspaceInfo, Project } from '@studio/shared'
import { resolveSettings } from '../src/features/chat/useSettings'

const workspace: WorkspaceInfo = {
  main: 'Studio',
  skills: [{ name: 'notes', when: 'test', roles: ['ui'] }],
  modelOptions: [{ name: 'Studio', windowTokens: 8192, efforts: ['default', 'high'] }],
  reviewDefault: 'manual'
}
const projects: Project[] = [{ id: 'p', name: 'Example', path: '/test', createdAt: 1, conversationCount: 0 }]
const defaults = {
  info: workspace, projects, role: 'frontend', skill: null,
  mode: 'project', projectId: null, modelName: '', depth: 'default'
} as const

it('requires a valid local project unless the user selects Workflow', () => {
  expect(resolveSettings(defaults).ready).toBe(false)
  expect(resolveSettings({ ...defaults, projectId: 'stale' }).ready).toBe(false)
  expect(resolveSettings({ ...defaults, projectId: 'p' })).toMatchObject({
    ready: true, review: 'manual', model: { name: 'Studio' }, project: { id: 'p' }
  })
  expect(resolveSettings({ ...defaults, mode: 'workflow' })).toMatchObject({ ready: true, project: undefined })
})

it('uses the conversation binding despite unrelated sidebar selections and refuses legacy sends', () => {
  const scope = { ...defaults, mode: 'workflow' as const }
  expect(resolveSettings({ ...scope, binding: { mode: 'project', projectId: 'p' } })).toMatchObject({
    ready: true, project: { id: 'p' }
  })
  expect(resolveSettings({ ...scope, binding: { mode: 'legacy', projectId: null } }).ready).toBe(false)
})

it('never silently falls back to unrestricted tools for an unavailable skill', () => {
  const scope = { ...defaults, mode: 'workflow' as const, skill: 'notes' }
  expect(resolveSettings(scope)).toMatchObject({ ready: false, blockedSkill: true })
  expect(resolveSettings({ ...scope, role: 'ui' })).toMatchObject({ ready: true, skill: 'notes' })
})

it('respects the selected model effort list and explicit review mode', () => {
  expect(resolveSettings({ ...defaults, depth: 'medium' }).effort).toBe('default')
  expect(resolveSettings({ ...defaults, depth: 'high', reviewMode: 'auto' }))
    .toMatchObject({ effort: 'high', review: 'auto' })
})

it('does not silently switch to a billed platform key after a selected personal login disappears', () => {
  const input = { ...defaults, projectId: 'p', modelName: 'personal/unavailable/account' }
  expect(resolveSettings(input)).toMatchObject({ ready: false, model: undefined })
})

it('selects the project review policy separately from the workflow default', () => {
  const info: WorkspaceInfo = { ...workspace, reviewDefault: 'auto', projectReviewDefault: 'manual' }
  expect(resolveSettings({ ...defaults, info, projectId: 'p' }).review).toBe('manual')
  expect(resolveSettings({ ...defaults, info, projectId: 'p', reviewMode: 'readonly' }).review).toBe('readonly')
  expect(resolveSettings({ ...defaults, info, mode: 'workflow' }).review).toBe('auto')
})

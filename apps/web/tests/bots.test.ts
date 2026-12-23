import { createElement as h } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { expect, it } from 'vitest'
import { botTemplates, type Bot, type WorkspaceInfo } from '@studio/shared'
import { BotGrid } from '../src/features/bots'
import { BotEditor } from '../src/features/bots/Editor'
import { resolveSettings } from '../src/features/chat/useSettings'
import { workspaceUrl } from '../src/features/workspace/routes'

const bot: Bot = {
  id: 'b', name: '小乔', title: '产品经理', avatar: 'product', department: '产品部', duties: '整理需求', style: '',
  revision: 1, enabled: true, models: ['B'], defaultModel: 'B', skills: [], tools: [],
  projects: [{ projectId: 'p', memory: 'Project notes' }]
}
const info: WorkspaceInfo = {
  main: 'A', skills: [{ name: 'notes', when: 'test', roles: ['frontend'] }], reviewDefault: 'manual',
  modelOptions: ['A', 'B'].map(name => ({ name, windowTokens: 4096, efforts: ['default'] }))
}
const projects = [{ id: 'p', name: '设计系统', path: '', conversationCount: 0, createdAt: 1 }]
const props = { info, projects, directory: { canManage: true, tools: [], bots: [bot] } }
const render = (element: React.ReactElement) => renderToStaticMarkup(h(QueryClientProvider, { client: new QueryClient() },
  h(MemoryRouter, null, element)))

it('shows job templates only in management mode, with project-specific chat launch for members', () => {
  const template = render(h(BotEditor, props))
  for (const [, title] of botTemplates) expect(template).toContain(title)
  const member = { ...props, directory: { ...props.directory, canManage: false } }
  const grid = render(h(BotGrid, member))
  expect(grid).toContain('与小乔对话')
  expect(grid).toContain('设计系统')
  expect(grid).not.toContain('创建 Bot')
  expect(render(h(BotEditor, { ...member, bot }))).not.toContain('保存设置')
  expect(render(h(BotGrid, props))).toContain('创建 Bot')
})

it('limits the composer to assigned models and skills, and never demotes a blocked bot chat to ordinary chat', () => {
  const input = {
    info, projects, role: 'frontend', mode: 'project', projectId: 'p', botId: bot.id,
    modelName: 'A', depth: 'default', skill: null, bots: [bot]
  } as const
  const result = resolveSettings(input)
  expect(result.models.map(m => m.name)).toEqual(['B'])
  expect(result.skills).toEqual([])
  expect(result.ready).toBe(true)
  expect(resolveSettings({ ...input, skill: 'notes' }).ready).toBe(false)
  expect(resolveSettings({ ...input, bots: [] }).ready).toBe(false)
  expect(resolveSettings({ ...input, bots: [{ ...bot, enabled: false }] }).ready).toBe(false)
  expect(resolveSettings({ ...input, info: { ...info, modelOptions: [info.modelOptions[0]] } }).ready).toBe(false)
  expect(resolveSettings({ ...input, binding: { mode: 'project', projectId: 'p' } }).model?.name).toBe('A')
  expect(workspaceUrl('files', undefined, 'p', undefined, false, 'b')).toBe('/workspace/files?project=p&bot=b')
  expect(workspaceUrl('files', 'conversation', 'p', undefined, false, 'b')).toBe('/chat/conversation/files')
})

it('applies a project default only to new conversations and remembers an explicit opt-out', () => {
  const input = {
    info, projects: [{ ...projects[0], defaultBotId: bot.id }], role: 'frontend' as const,
    mode: 'project' as const, projectId: 'p', modelName: '', depth: 'default' as const,
    skill: null, bots: [bot]
  }
  expect(resolveSettings(input)).toMatchObject({ botId: 'b', model: { name: 'B' } })
  expect(resolveSettings({ ...input, botId: 'none' })).toMatchObject({ botId: undefined, model: { name: 'A' } })
  expect(resolveSettings({ ...input, binding: { mode: 'project', projectId: 'p' } })).toMatchObject({
    botId: undefined, model: { name: 'A' }
  })
  expect(render(h(BotGrid, props))).toContain('/animals/fox.png')
})

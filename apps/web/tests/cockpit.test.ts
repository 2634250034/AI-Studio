import { createElement as h } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { expect, it, vi } from 'vitest'
import type { ProjectProgress } from '@studio/shared'
import { api } from '../src/api'
import { Cockpit } from '../src/features/cockpit'
import { saveChange } from '../src/features/cockpit/ProjectDetail'
import { activity, summarize } from '../src/features/cockpit/status'

vi.mock('../src/api', () => ({ api: vi.fn() }))

const project: ProjectProgress = {
  id: 'large', name: '设计', path: '/sample/design', createdAt: 10, conversationCount: 7,
  status: 'active', total: 9, done: 2, percent: 22, lastActivityAt: 100,
}
const projects: ProjectProgress[] = [
  project,
  { ...project, id: 'small', status: 'blocked', total: 1, done: 1, percent: 100 },
  { ...project, id: 'empty', status: 'completed', total: 0, done: 0, percent: null },
]

function render(path: string, rows = projects) {
  const client = new QueryClient()
  client.setQueryData(['projects', 'overview'], rows)
  client.setQueryData(['projects', 'tasks', 'large'], [
    { id: 'one', title: '<script>test</script>', done: true },
    { id: 'two', title: '接口联调', done: false }
  ])
  const html = renderToStaticMarkup(h(QueryClientProvider, { client },
    h(MemoryRouter, { initialEntries: [path] },
      h(Routes, null, h(Route, { path: '/cockpit/:id?', element: h(Cockpit) })))))
  client.clear()
  return html
}

it('weights completion by task count and uses only explicit project states', () => {
  expect(summarize(projects)).toEqual({ done: 3, total: 10, percent: 30, active: 1, blocked: 1 })
  expect(summarize([projects[2]]).percent).toBeNull()
  expect(summarize([]).percent).toBeNull()
})

it('distinguishes same-day activity from earlier dates', () => {
  const now = new Date(2026, 2, 8, 10, 15)
  expect(activity(now.getTime(), now)).toBe('今天 10:15')
  expect(activity(new Date(2025, 2, 8).getTime(), now)).toContain('2025')
})

it('links all projects and shows task-free projects without a fictitious rate', () => {
  const html = render('/cockpit')
  expect(html).toContain('暂无任务')
  expect(html).toContain('30%')
  expect(html).toContain('受阻')
  expect(html).toContain('/cockpit/large')
  expect(html).toContain('/cockpit/small')
  expect(html).toContain('/cockpit/empty')
  expect(render('/cockpit', [])).toContain('添加本地项目')
})

it('renders project controls and safe task names at their direct URL', () => {
  const html = render('/cockpit/large')
  expect(html).toContain('项目状态')
  expect(html).toContain('任务清单')
  expect(html).toContain('编辑任务 接口联调')
  expect(html).toContain('&lt;script&gt;')
  expect(html).not.toContain('<script>test')
  expect(render('/cockpit/missing')).toContain('未找到该项目')
})

it('uses project-scoped routes for status, creation, completion, rename and confirmed deletion', async () => {
  await saveChange('large', { type: 'status', status: 'paused' })
  await saveChange('large', { type: 'add', title: '验收' })
  await saveChange('large', { type: 'edit', id: 'one', changes: { done: true } })
  await saveChange('large', { type: 'edit', id: 'one', changes: { done: false } })
  await saveChange('large', { type: 'edit', id: 'one', changes: { title: '确认' } })
  await saveChange('large', { type: 'delete', id: 'one' })
  expect(vi.mocked(api).mock.calls).toEqual([
    ['/api/projects/large', { method: 'PATCH', body: { status: 'paused' } }],
    ['/api/projects/large/tasks', { method: 'POST', body: { title: '验收' } }],
    ['/api/projects/large/tasks/one', { method: 'PATCH', body: { done: true } }],
    ['/api/projects/large/tasks/one', { method: 'PATCH', body: { done: false } }],
    ['/api/projects/large/tasks/one', { method: 'PATCH', body: { title: '确认' } }],
    ['/api/projects/large/tasks/one', { method: 'DELETE' }],
  ])
})

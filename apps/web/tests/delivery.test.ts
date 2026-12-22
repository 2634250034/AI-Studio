import { createElement as h } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { expect, it } from 'vitest'
import { stageNames, type ProjectStage } from '@studio/shared'
import { Delivery, scheduleScale } from '../src/features/cockpit/Delivery'
import { CommitHistory, ProjectImport } from '../src/features/repositories'

const stages: ProjectStage[] = stageNames.map((name, index) => ({
  index, name, start: '2028-03-0' + (index + 1), end: '2028-03-0' + (index + 1),
  completedAt: index === 0 ? 123456789 : null, completedBy: index === 0 ? '<name>' : null
}))

it('draws five separate equal-width days and includes the end day when a phase is extended', () => {
  const scale = scheduleScale(stages)
  expect(scale.labels).toEqual(stages.map(s => s.start))
  expect(scale.bar(stages[1]).x - scale.bar(stages[0]).x).toBeCloseTo(20)
  expect(scale.bar({ ...stages[0], end: stages[2].end }).width).toBeCloseTo(58.8)
  expect(scheduleScale([{ ...stages[0], start: '2028-02-28' }]).labels).toContain('2028-02-29')
})

it('renders five editable dates, a single active transition, and no membership controls for a viewer', () => {
  const client = new QueryClient()
  const render = (canManage: boolean, finished = false) => {
    client.setQueryData(['projects','access','p'], {
      ownerId: 'owner', canManage, members: [], candidates: [],
      stages: finished ? stages.map(s => ({ ...s, completedAt: 123456789 })) : stages
    })
    return renderToStaticMarkup(h(QueryClientProvider, { client }, h(Delivery, { id: 'p' })))
  }
  const html = render(false)
  expect(html.match(/标记已完成/g)).toHaveLength(1)
  expect(html.match(/aria-label="调整/g)).toHaveLength(5)
  expect(html).toContain('当前阶段 · UI设计')
  expect(html).toContain('&lt;name&gt;')
  expect(html).not.toContain('搜索成员')
  expect(render(true)).toContain('搜索成员')
  expect(render(true,true)).not.toContain('标记已完成')
  client.clear()
})

it('exposes GitHub and upload to all creators and keeps server folders admin-only', () => {
  const client = new QueryClient()
  const render = (admin: boolean) => renderToStaticMarkup(h(QueryClientProvider, { client },
    h(ProjectImport, { admin, preview: false, onCreated: () => {} })))
  expect(render(false)).toContain('GitHub 克隆')
  expect(render(false)).toContain('本地上传')
  expect(render(false)).not.toContain('本机目录')
  expect(render(true)).toContain('本机目录')
  client.setQueryData(['commits','p'], { pages: [{ items: [{
    subject: '<script>example</script>', author: 'Test', hash: 'ab1234ef'.repeat(5), time: '2026-12-01T00:00:00Z'
  }], repository: true, nextOffset: null }], pageParams: [0] })
  const html = renderToStaticMarkup(h(QueryClientProvider, { client }, h(CommitHistory, { projectId: 'p' })))
  expect(html).toContain('ab1234ef')
  expect(html).toContain('&lt;script&gt;example')
  client.clear()
})

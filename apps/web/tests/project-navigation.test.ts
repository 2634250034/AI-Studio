import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { expect, it, vi } from 'vitest'
import type { ConversationListItem, Project } from '@studio/shared'
import { historyQuery, ProjectHistory } from '../src/components/ProjectHistory'
import { matchesProject } from '../src/components/projectSearch'

const project: Project = { id: 'p1', name: '设计 Studio', path: '/example/Alpha Project', createdAt: 0, conversationCount: 1 }
const latest: ConversationListItem = {
  id: 'a', title: '产品排期', role: 'frontend', updatedAt: 100, mode: 'project', projectId: 'p1'
}

it.each([
  ['  ', true], ['ＳＴＵＤＩＯ', true], ['设计', true], ['studio   alpha', true],
  ['Alpha Pro', true], ['example\\alpha', true], ['设计 /missing', false], ['.*', false]
] as const)('matches project name and path with normalized terms %s', (term, match) => {
  expect(matchesProject(term, project.name, project.path)).toBe(match)
})

it('sends independent filters, offsets and cancellation signals for each history group', async () => {
  const projectQuery = historyQuery({ mode: 'project', project })
  const workflow = historyQuery({ mode: 'workflow' })
  const unassigned = historyQuery({ mode: 'legacy' })
  const request = vi.fn(async () => Response.json({ items: [], nextOffset: null }))
  vi.stubGlobal('fetch', request)
  const signal = new AbortController().signal
  try {
    const groups = [projectQuery, workflow, unassigned]
    expect(new Set(groups.map(group => group.queryKey.join('/'))).size).toBe(groups.length)
    const filters = ['projectId=p1', 'mode=workflow', 'mode=legacy']
    for (const [i, group] of groups.entries()) {
      await group.queryFn({ pageParam: 30, signal })
      expect(request).toHaveBeenLastCalledWith('/api/conversations?' + filters[i] + '&limit=15&offset=30',
        expect.objectContaining({ signal }))
      expect(group.getNextPageParam({ items: [], nextOffset: null })).toBeNull()
    }
  } finally { vi.unstubAllGlobals() }
})

it('expands the most recently used group without revealing other groups’ conversations', () => {
  const client = new QueryClient()
  client.setQueryData(['projects'], [project, { ...project, id: 'p2', name: '另一个项目' }])
  client.setQueryData(['conversations', 'recent'], { items: [latest] })
  const query = historyQuery({ mode: 'project', project })
  client.setQueryData(query.queryKey, { pages: [{ items: [latest], nextOffset: 15 }], pageParams: [0] })
  client.setQueryData(['conversations', 'group', 'p2'], {
    pages: [{ items: [{ ...latest, projectId: 'p2', title: '其他记录' }], nextOffset: null }], pageParams: [0]
  })
  const root = createElement(ProjectHistory, { go: () => {} })
  const html = renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(MemoryRouter, null, root)))
  for (const label of ['设计 Studio', '另一个项目', '产品排期', 'Workflow', '待归档', '加载更多']) {
    expect(html).toContain(label)
  }
  expect(html).not.toContain('其他记录')
  expect(html.match(/aria-expanded="true"/g)).toHaveLength(1)
  const dockRows = html.match(/<button[^>]*data-history-dock[^>]*>.*?<\/button>/g) ?? []
  expect(dockRows).toHaveLength(5)
  expect(dockRows.join('')).toContain('<span>产品排期</span>')
  expect(dockRows.join('')).not.toContain('加载更多')
})

it('reopens a deep-linked conversation in its own project even if the last project differs', () => {
  const client = new QueryClient()
  client.setQueryData(['projects'], [project, { ...project, id: 'p2', name: '另一个项目' }])
  client.setQueryData(['conversations', 'recent'], { items: [latest] })
  client.setQueryData(['chat', 'b'], { mode: 'project', projectId: 'p2', turns: [] })
  client.setQueryData(['conversations', 'group', 'p2'], {
    pages: [{ items: [{ ...latest, id: 'b', projectId: 'p2', title: '接口联调' }], nextOffset: null }], pageParams: [0]
  })
  const root = createElement(ProjectHistory, { go: () => {} })
  const router = createElement(MemoryRouter, { initialEntries: ['/chat/b'] }, root)
  const html = renderToStaticMarkup(createElement(QueryClientProvider, { client }, router))
  expect(html).toContain('接口联调')
  expect(html).toContain('aria-current="page"')
  expect(html.match(/aria-expanded="true"/g)).toHaveLength(1)
})

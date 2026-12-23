import { createElement as h } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import { expect, it } from 'vitest'
import type { Trace } from '@studio/shared'
import { ProjectsPage } from '../src/components/ProjectsPage'
import { WorkspaceTabs } from '../src/features/workspace/Tabs'
import { actions, Activity } from '../src/features/workspace/Activity'
import { pages, workspaceRoute, workspaceUrl } from '../src/features/workspace/routes'

function render(element: React.ReactElement, path: string, setup: (client: QueryClient) => void = () => {}) {
  const client = new QueryClient()
  setup(client)
  const html = renderToStaticMarkup(h(QueryClientProvider, { client },
    h(MemoryRouter, { initialEntries: [path] }, element)))
  client.clear()
  return html
}

it('has six direct URLs per conversation and does not carry a project across conversation IDs', () => {
  const html = render(h(WorkspaceTabs), '/chat/abc/preview')
  expect(html.match(/<a /g)).toHaveLength(6)
  for (const page of pages) {
    const path = workspaceUrl(page, 'abc', 'previous')
    expect(path).not.toContain('previous')
    expect(workspaceRoute(path)).toEqual({ page, id: 'abc' })
    expect(html).toContain('href="' + path + '"')
  }
  expect(workspaceRoute('/meetings')).toBeNull()
  expect(workspaceRoute('/projects')).toBeNull()
  expect(workspaceUrl('files', undefined, 'p1')).toBe('/workspace/files?project=p1')
  expect(workspaceUrl('activity', 'abc', null, 't1')).toBe('/chat/abc/activity?trace=t1')
})

it('shows a blank new-project tile first with zero or many projects', () => {
  for (const items of [[], [{ id: 'p1', name: 'Test', path: '', status: 'active', total: 1, done: 0, percent: 0 }]]) {
    const html = render(h(ProjectsPage), '/projects', client => {
      client.setQueryData(['projects', 'overview'], items)
      client.setQueryData(['health'], {preview: true})
    })
    expect(html).toContain('aria-label="添加项目"')
    if (items.length) expect(html.indexOf('添加项目')).toBeLessThan(html.indexOf('选择项目 Test'))
    expect(html).not.toContain('上传并创建')
  }
})


it('limits the behavior feed to skills, tools, MCP and approval outcomes', () => {
  const trace = { traceId: 't', status: 'succeeded', spans: [
    { kind: 'AgentRun' },
    { kind: 'PromptAssembly', data: { requestJson: 'prompt-internal' } },
    { kind: 'SkillActivation', data: { name: 'notes', injectedContent: 'trusted' } },
    { kind: 'ToolCall', data: { source: 'mcp', name: 'task', review: 'manual', decision: 'approved', arguments: {}, rawResult: 42 } },
    { kind: 'LLMGeneration', data: { rawOutput: 'model-private' } }
  ].map((s,i) => ({...s, spanId: String(i), status: 'succeeded', startedAtMs: 100 + i})) } as unknown as Trace
  expect(actions(trace).map(x => x.kind)).toEqual(['SkillActivation', 'ToolCall'])
  const html = render(h(Activity, { id: 't' }), '/chat/abc/activity', client => client.setQueryData(['trace','t'],trace))
  expect(html).toContain('notes')
  expect(html).toContain('MCP')
  expect(html).toContain('人工审核 · 已允许本次')
  expect(html).not.toContain('prompt-internal')
  expect(html).not.toContain('model-private')
})

import { createElement as h } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { it, expect } from 'vitest'
import { Patch } from '../src/features/git/DiffView'
import { GitPage } from '../src/features/git'
import { selectChange, type Change, type Snapshot } from '../src/features/git/state'

const entry: Change = { file: 'example.txt', worktree: 'M', staged: 'A', conflict: false }

it('switches the selected side if an edit leaves the previous group', () => {
  const selected = { file: entry.file, side: 'staged' } as const
  expect(selectChange([entry], selected)).toEqual(selected)
  expect(selectChange([{ ...entry, staged: '' }], selected)).toEqual({ ...selected, side: 'worktree' })
  expect(selectChange([], selected)).toBeUndefined()
})

it('renders escaped diff lines without coloring metadata as additions or deletions', () => {
  const text = ['--- a/main', '+++ b/main', '@@ -40 +31,2 @@', '-changed', '+<script>bad()</script>', '+first'].join('\n')
  const html = renderToStaticMarkup(h(Patch, { text }))
  expect(html).not.toContain('<script>')
  expect(html).toContain('&lt;script&gt;')
  expect(html.match(/data-kind="add"/g)).toHaveLength(2)
  expect(html.match(/data-kind="remove"/g)).toHaveLength(1)
  expect(html).toContain('>40<')
  expect(html).toContain('>32<')
})

function render(data: Snapshot) {
  const client = new QueryClient()
  client.setQueryData(['git', 'a'], data)
  const markup = renderToStaticMarkup(h(QueryClientProvider, { client }, h(GitPage, { projectId: 'a' })))
  client.clear()
  return markup
}

it('explains absent repositories and omits mutation controls on read-only workspaces', () => {
  expect(render({ repository: false })).toContain('当前目录没有 Git 仓库')
  const state: Snapshot = {
    repository: true, writable: false, head: 'deadbeef', branch: 'main', upstream: 'origin/main',
    ahead: 0, behind: 1, entries: [entry], hidden: 0, conflict: false, blockedIndex: false, revision: 'x'
  }
  const readonly = render(state)
  expect(readonly).toContain('仅供查看')
  expect(readonly).not.toContain('提交说明')
  const editable = render({ ...state, writable: true })
  expect(editable).toContain('取消暂存 example.txt')
  expect(editable).toContain('暂存 example.txt')
  expect(editable).toContain('提交已暂存文件')
})

import { createElement as h } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { expect, it } from 'vitest'
import { FileContent, FilesPage } from '../src/features/files'

it('displays code as text, never HTML, and switches between line numbers and line wrapping', () => {
  const value = { kind: 'text' as const, text: '<script>alert(1)</script>\n二', size: 30 }
  const html = renderToStaticMarkup(h(FileContent, { value, wrap: false }))
  expect(html).toContain('&lt;script&gt;')
  expect(html).not.toContain('<script>')
  expect(html).toContain('1\n2')
  expect(renderToStaticMarkup(h(FileContent, { value, wrap: true }))).not.toContain('1\n2')
})

it('has separate empty, sensitive, binary and oversized read states', () => {
  const render = (value: Parameters<typeof FileContent>[0]['value']) =>
    renderToStaticMarkup(h(FileContent, { value, wrap: false }))
  expect(render({ kind: 'large', size: 600000 })).toContain('512 KiB')
  expect(render({ kind: 'binary', size: 10 })).toContain('二进制')
  expect(render({ kind: 'protected' })).toContain('敏感信息')
  expect(render({ kind: 'text', size: 0, text: '' })).toContain('空文件')
})

it('renders the current project root with collapsed folders and pagination', () => {
  const client = new QueryClient()
  const entries = [{ kind: 'directory', name: 'src' }, { kind: 'file', name: 'LICENSE' }]
  client.setQueryData(['files', 'demo', 'tree', ''], { pages: [{ entries, nextOffset: 150 }], pageParams: [0] })
  const html = renderToStaticMarkup(h(QueryClientProvider, { client }, h(FilesPage, { projectId: 'demo' })))
  expect(html).toContain('文件树')
  expect(html).toContain('aria-expanded="false"')
  expect(html).toContain('LICENSE')
  expect(html).toContain('加载更多')
  client.clear()
})

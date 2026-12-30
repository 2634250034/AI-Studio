import { createElement as h } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { expect, it } from 'vitest'
import { Account } from '../src/account'
import { PreviewPage, previewSchema } from '../src/features/preview'

const initial = {
  commands: ['测试页面'], local: true, name: null, state: 'idle', startedAt: null, expiresAt: null, url: null, error: null
}
function render(payload = {}, admin = false) {
  const client = new QueryClient()
  client.setQueryData(['preview', 'p1'], previewSchema.parse({ ...initial, ...payload }))
  const html = renderToStaticMarkup(h(QueryClientProvider, { client }, h(Account.Provider,
    { value: { user: { id: 'admin', name: 'member', provider: 'admin', admin }, logout() {} } },
    h(PreviewPage, { projectId: 'p1' }))))
  client.clear()
  return html
}

it('offers launch, responsive device sizes and a local-only isolated frame once started', () => {
  const html = render()
  for (const label of ['Web', 'H5', '移动端', '启动预览']) expect(html).toContain(label)
  expect(html).not.toContain('<iframe')
  const url = 'http://' + 'f'.repeat(40) + '.localhost:48080/'
  const ready = render({ state: 'running', name: '测试页面', url })
  expect(ready).toContain('停止预览')
  expect(ready).toContain('sandbox="allow-scripts allow-same-origin"')
  expect(ready).toContain(url)
  expect(ready).toContain('noopener noreferrer')
})

it('fails closed for foreign hosts and avoids fake previews on errors or missing configuration', () => {
  for (const url of ['javascript:alert(1)', 'https://other.invalid', 'http://localhost:8787', 'http://127.0.0.1:1234']) {
    expect(previewSchema.safeParse({ ...initial, url }).success).toBe(false)
  }
  expect(render({ commands: [] })).toContain('尚未配置预览')
  expect(render({ commands: [] })).not.toContain('复制项目 ID')
  expect(render({ commands: [] }, true)).toContain('复制项目 ID')
  expect(render({ state: 'error', error: 'START_TIMEOUT' })).toContain('启动超时')
  expect(render({ state: 'starting' })).not.toContain('<iframe')
  const proxied = render({ local: false, state: 'running', name: '测试页面', url: '/preview-view/abc123def456ghi789jkl/' })
  expect(proxied).toContain('sandbox="allow-scripts allow-forms"')
  expect(proxied).not.toContain('allow-same-origin')
})

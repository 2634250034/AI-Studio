import { createElement as h } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import { expect, it, vi } from 'vitest'
import { modelBrand, type ModelCenter } from '@studio/shared'
import { Account } from '../src/account'
import { Workspace } from '../src/App'
import { CatalogView } from '../src/features/models'
import { AccountForm, ModelForm } from '../src/features/models/Editor'

const data: ModelCenter = {
  providers: [{ id: 'account', name: 'Team', protocol: 'anthropic', enabled: true }],
  models: [{ name: 'Expert', modelId: 'example', providerId: 'account', members: ['alice'], enabled: true, efforts: [], windowTokens: 32000 }],
  defaultModel: 'Expert', members: [{ id: 'alice', provider: 'wecom', name: 'Alice', admin: false }],
  systemProtocol: 'openai', preview: false, reserve: 1024, revision: 'revision'
}

it('lists connections, permission summaries and the default model without rendering credential fields', () => {
  const html = renderToStaticMarkup(h(QueryClientProvider, { client: new QueryClient() }, h(CatalogView, { data })))
  for (const text of ['系统连接', 'Team', '1 名成员及管理员', '默认模型 Expert', '测试连接 Expert']) expect(html).toContain(text)
  expect(html).not.toContain('password')
})

it('keeps credentials write-only and omits both fields for offline simulation', () => {
  const props = { data, error: '', pending: false, save: () => {} }
  const edit = renderToStaticMarkup(h(AccountForm, { ...props, entry: data.providers[0] }))
  expect(edit).toContain('type="password"')
  expect(edit).toContain('留空保留原密钥')
  const demo = renderToStaticMarkup(h(AccountForm, { ...props, data: { ...data, preview: true } }))
  expect(demo).not.toContain('type="password"')
  expect(demo).not.toContain('type="url"')
  expect(renderToStaticMarkup(h(ModelForm, { ...props, providerId: 'account', entry: data.models[0] }))).toContain('Alice')
})

it.each([true, false])('exposes model administration only to administrators (admin=%s)', admin => {
  vi.stubGlobal('matchMedia', () => ({ matches: false }))
  const client = new QueryClient()
  const user = { ...data.members[0], admin }
  try {
    const view = h(Account.Provider, { value: { user, logout: () => {} } },
      h(Workspace, { theme: 'light', setTheme: () => {} }))
    const html = renderToStaticMarkup(h(QueryClientProvider, { client }, h(MemoryRouter, { initialEntries: ['/admin/models'] }, view)))
    expect(html.includes('aria-label="模型中心"')).toBe(admin)
  } finally {
    client.clear()
    vi.unstubAllGlobals()
  }
})

it('starts provider creation with four presets, custom API and a separate personal login route', () => {
  const html = renderToStaticMarkup(h(AccountForm, { data, error: '', pending: false, save: () => {} }))
  for (const label of ['OpenAI', 'Claude', 'Gemini', 'DeepSeek', '自定义配置', '账号登录']) expect(html).toContain(label)
  expect(html).not.toContain('type="password"')
  for (const preset of ['openai', 'claude', 'gemini', 'deepseek'] as const) {
    const form = renderToStaticMarkup(h(AccountForm, { data, initial: preset, error: '', pending: false, save: () => {} }))
    expect(form).toContain('/brands/' + preset + '.svg')
    expect(form).toContain('获取可用模型')
    expect(form).toContain('type="password"')
    expect(form).not.toContain('type="url"')
  }
})

it.each([
  ['gpt-4o', 'openai'], ['o3-mini', 'openai'], ['anthropic/claude-sonnet-4-6', 'claude'],
  ['models/Gemini-Flash', 'gemini'], ['deepseek-ai/DeepSeek-V3', 'deepseek'],
  ['personal/account/gpt-test', 'openai'], ['custom-model', undefined], ['not-gpt-4', undefined]
])('recognizes the model family without assuming the gateway protocol for %s', (model, brand) => {
  expect(modelBrand(model)).toBe(brand)
})

it('preserves the actual preset icon for an account and model using custom names', () => {
  const catalog: ModelCenter = { ...data, providers: [{ ...data.providers[0], preset: 'claude' }] }
  const html = renderToStaticMarkup(h(QueryClientProvider, { client: new QueryClient() }, h(CatalogView, { data: catalog })))
  expect(html.match(/src="\/brands\/claude.svg"/g)).toHaveLength(2)
})

import { createElement as h } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import { expect, it, vi } from 'vitest'
import { Workspace } from '../src/App'
import { visit } from '../src/components/HistoryControls'

it.each(['/', '/workspace/files', '/projects', '/cockpit', '/cockpit/demo', '/meetings', '/meetings/new', '/meetings/demo'])(
  'keeps the single title, theme switch and history controls above the main card at %s', path => {
    vi.stubGlobal('matchMedia', () => ({ matches: true }))
    const client = new QueryClient()
    try {
      const page = h(Workspace, { theme: 'light', setTheme: () => {} })
      const html = renderToStaticMarkup(h(QueryClientProvider, { client },
        h(MemoryRouter, { initialEntries: [path] }, page)))
      const [header, card] = html.split('role="main"')
      expect(card).toBeDefined()
      expect(header).toContain('<h1')
      for (const label of ['浏览历史', '外观']) {
        expect(header).toContain('aria-label="' + label + '"')
        expect(card).not.toContain('aria-label="' + label + '"')
      }
      expect(header).toMatch(/aria-label="后退"[^>]*disabled/)
      expect(header).toMatch(/aria-label="前进"[^>]*disabled/)
    } finally {
      client.clear()
      vi.unstubAllGlobals()
    }
  })

it('tracks back and forward, preserves the forward entry on replace and drops it on a new visit', () => {
  const home = { keys: ['a'], index: 0 }
  const end = visit(visit(home, 'PUSH', 'b'), 'PUSH', 'c')
  const back = visit(end, 'POP', 'b')
  expect(back.index).toBe(1)
  expect(visit(back, 'POP', 'c')).toEqual(end)
  const replaced = visit(back, 'REPLACE', 'd')
  expect(replaced).toEqual({ keys: ['a', 'd', 'c'], index: 1 })
  expect(visit(replaced, 'PUSH', 'e')).toEqual({ keys: ['a', 'd', 'e'], index: 2 })
  expect(visit(end, 'POP', 'unknown')).toEqual({ keys: ['unknown'], index: 0 })
  expect(visit(end, 'PUSH', 'c')).toBe(end)
})

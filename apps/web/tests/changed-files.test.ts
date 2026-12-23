import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { ChangedFiles } from '../src/features/chat/ChangedFiles'
import { groupTurns } from '../src/features/chat/history'
import { readChatStream } from '../src/features/chat/stream'
import type { FileChange } from '@studio/shared'

it('shows persisted changes even if generation later failed, and counts distinct paths', async () => {
  const change: FileChange = {
    id: crypto.randomUUID(), path: 'src/test.ts', added: 2, removed: 1, kind: 'modify',
    beforeVersion: 'first', afterVersion: 'second', createdAt: 100
  }
  const events = [{ type: 'trace.start' }, { type: 'file.changed', change }, { type: 'error', code: 'AGENT_TIMEOUT' }]
  const stream = events.map((event, i) =>
    'data: ' + JSON.stringify({ ...event, traceId: 't', seq: i + 1 }) + '\n\n').join('')
  const received: FileChange[] = []
  await readChatStream(new Response(stream).body!, event => {
    if (event.type === 'file.changed') received.push(event.change)
  })
  expect(received).toEqual([change])
  const [turn] = groupTurns([{ seq: 1, message: { role: 'user', id: 'q', text: 'test' } }],
    [{ userSeq: 1, status: 'failed', traceId: 't', changes: received }])
  expect(turn.changes).toEqual([change])
  const html = renderToStaticMarkup(createElement(ChangedFiles, {
    changes: [change, { ...change, id: crypto.randomUUID() }]
  }))
  expect(html).toContain('已变更 1 个文件')
  expect(html).toContain('2 次操作')
  expect(html).toContain('src/test.ts')
  expect(html).toContain('+2')
  expect(html).toContain('−1')
})

it('opens one tab per change, keeps selected tab and locates each diff hunk', async () => {
  const { closeTab, lineFor, openTabs } = await import('../src/features/inspector/tabs')
  const a: FileChange = { id: crypto.randomUUID(), path: 'src/a.ts', kind: 'modify', added: 2, removed: 1,
    beforeVersion: 'a', afterVersion: 'b', createdAt: 1 }
  const b: FileChange = { ...a, id: crypto.randomUUID(), path: 'src/b.ts' }
  let state = openTabs({ items: [] }, 'trace', [a, b])
  expect(state.items.map(x => x.change.path)).toEqual(['src/a.ts', 'src/b.ts'])
  state = openTabs(state, 'trace', [a])
  expect(state.items).toHaveLength(2)
  expect(state.selected).toBe(a.id)
  expect(lineFor('before', 0, [{ before: 7, after: 9 }])).toBe(7)
  expect(lineFor('after', 0, [{ before: 7, after: 9 }])).toBe(9)
  expect(closeTab(state, a.id).selected).toBe(b.id)
})

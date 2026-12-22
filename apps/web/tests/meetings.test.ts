import { QueryClient, QueryObserver } from '@tanstack/react-query'
import { afterEach, expect, it, vi } from 'vitest'
import type { Fact } from '@studio/shared'
import { api } from '../src/api'
import { draftFor, projectionOptions } from '../src/features/meetings/data'

vi.mock('../src/api', () => ({ api: vi.fn() }))

const item: Fact = { id: 'f1', text: '交付图标', source: '周三交付图标', target_roles: ['ui', 'frontend'] }
const other: Fact = { id: 'f2', text: '慢查询', source: '排查慢查询', target_roles: ['backend'] }
const data = {
  meetingId: 'm', role: 'ui', traceId: 'trace', cached: false, source: 'generated', facts: [item],
  summary: { actions: [{ text: item.text, factIds: [item.id] }], dependencies: [], decisions: [] },
}

afterEach(() => vi.resetAllMocks())

it('shares a single projection across remounts and never replays the POST on focus', async () => {
  const client = new QueryClient()
  const observe = () => new QueryObserver(client, projectionOptions('m', 'ui', 2, 1))
  vi.mocked(api).mockResolvedValue(data)
  const unsubscribe = observe().subscribe(() => {})
  unsubscribe()
  const active = observe()
  const close = active.subscribe(() => {})
  await vi.waitFor(() => expect(active.getCurrentResult().data).toEqual(data))
  client.getQueryCache().onFocus()
  expect(api).toHaveBeenCalledTimes(1)
  expect(api).toHaveBeenCalledWith('/api/meetings/m/summaries/ui', { method: 'POST' })
  close()
  client.clear()
})

it('separates the cache by meeting, role and both revisions', () => {
  const key = projectionOptions('m', 'ui', 2, 1).queryKey
  expect(projectionOptions('m2', 'ui', 2, 1).queryKey).not.toEqual(key)
  expect(projectionOptions('m', 'backend', 2, 1).queryKey).not.toEqual(key)
  expect(projectionOptions('m', 'ui', 3, 1).queryKey).not.toEqual(key)
  expect(projectionOptions('m', 'ui', 2, 2).queryKey).not.toEqual(key)
})

it.each([{ role: 'frontend' }, { meetingId: 'other' }, { facts: [other, item] }, { facts: [] }])(
  'rejects mismatched roles, meetings and evidence %#', async bad => {
    vi.mocked(api).mockResolvedValue({ ...data, ...bad })
    await expect(projectionOptions('m', 'ui', 2, 1).queryFn()).rejects.toThrow('INVALID_PROJECTION')
  },
)

it('only carries role-visible fact text into the editable chat draft', () => {
  const text = draftFor('ui', [item, other])
  expect(text).toContain(item.text)
  expect(text).not.toContain(item.source)
  expect(text).not.toContain(other.text)
})

it('does not retry a failed generation on remount or network reconnect', async () => {
  const client = new QueryClient()
  const options = projectionOptions('m', 'ui', 2, 1)
  vi.mocked(api).mockRejectedValue(new Error('timeout'))
  await expect(client.fetchQuery(options)).rejects.toThrow('timeout')
  const observer = new QueryObserver(client, options)
  const close = observer.subscribe(() => {})
  client.getQueryCache().onOnline()
  client.getQueryCache().onFocus()
  expect(observer.getCurrentResult().isError).toBe(true)
  expect(api).toHaveBeenCalledTimes(1)
  close()
  client.clear()
})

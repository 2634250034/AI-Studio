export const pages = ['chat', 'files', 'git', 'activity', 'preview', 'model'] as const
export type Page = typeof pages[number]

export function workspaceRoute(path: string) {
  if (path === '/') return { page: 'chat' as Page, id: undefined }
  const match = /^\/(?:chat\/([^/]+)|workspace)(?:\/([^/]+))?\/?$/.exec(path)
  if (!match) return null
  const page = match[2] ?? 'chat'
  return pages.includes(page as Page) ? { page: page as Page, id: match[1] } : null
}

export function workspaceUrl(page: Page, id?: string, projectId?: string | null, trace?: string, workflow = false, botId?: string | null) {
  const query = new URLSearchParams()
  if (!id && projectId) query.set('project', projectId)
  if (!id && !workflow && projectId && botId) query.set('bot', botId)
  if (!id && workflow) query.set('mode', 'workflow')
  if (trace && (page === 'model' || page === 'activity')) query.set('trace', trace)
  const base = id ? '/chat/' + encodeURIComponent(id) + (page === 'chat' ? '' : '/' + page)
    : '/workspace/' + page
  return base + (query.size ? '?' + query : '')
}

import { useEffect, useId, useState } from 'react'
import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { Archive, ChevronRight, Folder, Plus, Workflow } from 'lucide-react'
import { useMatch } from 'react-router-dom'
import type { ConversationList, Project } from '@studio/shared'
import { api } from '../api'
import { LoadingState } from './LoadingState'
import { loadHistory } from '../features/chat/history'
import { useWorkspace } from '../workspace'
import { useProjects } from './Library'
import s from './projectHistory.module.scss'

type Group = { mode: 'project'; project: Project } | { mode: 'workflow' | 'legacy' }
type Go = (path: string) => void

function groupId(group: Group) {
  return group.mode === 'project' ? group.project.id : group.mode
}

export function historyQuery(group: Group) {
  const filter = group.mode === 'project' ? 'projectId=' + encodeURIComponent(group.project.id) : 'mode=' + group.mode
  return {
    queryKey: ['conversations', 'group', groupId(group)],
    initialPageParam: 0,
    queryFn: ({ pageParam, signal }: { pageParam: number; signal: AbortSignal }) =>
      api<ConversationList>('/api/conversations?' + filter + '&limit=15&offset=' + pageParam, { signal }),
    getNextPageParam: (page: ConversationList) => page.nextOffset
  }
}

function Conversations({ group, current, go }: { group: Group; current?: string; go: Go }) {
  const history = useInfiniteQuery(historyQuery(group))
  const rows = history.data?.pages.flatMap(page => page.items) ?? []
  return <>
    {rows.map(row => <button type="button" key={row.id} title={row.title} data-history-dock
      className={s.item} aria-current={row.id === current ? 'page' : undefined}
      onClick={() => go('/chat/' + row.id)}><span>{row.title}</span></button>)}
    {history.isError
      ? <button type="button" className={s.retry} onClick={() => history.refetch()}>读取失败，重试</button>
      : history.isPending ? <LoadingState variant="inline" label="加载中" />
      : !rows.length && <p>暂无对话</p>}
    {history.hasNextPage && <button type="button" className={s.retry} disabled={history.isFetching}
      onClick={() => history.fetchNextPage()}>{history.isFetchingNextPage ? '加载中…' : '加载更多'}</button>}
  </>
}

interface GroupProps {
  group: Group
  active: boolean
  current?: string
  go: Go
}

function HistoryGroup({ group, active, current, go }: GroupProps) {
  const id = useId()
  const [expanded, setExpanded] = useState(active)
  const project = group.mode === 'project' ? group.project : undefined
  const title = project?.name ?? (group.mode === 'workflow' ? 'Workflow' : '待归档')
  const Icon = project ? Folder : group.mode === 'workflow' ? Workflow : Archive
  useEffect(() => {
    if (active) setExpanded(true)
  }, [active, current])

  return <div>
    <div className={s.folderRow}>
      <button type="button" className={s.folder} aria-expanded={expanded} aria-controls={id} data-history-dock
        title={project?.path} onClick={() => setExpanded(!expanded)}
        onKeyDown={event => {
          if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
            event.preventDefault()
            setExpanded(event.key === 'ArrowRight')
          }
        }}>
        <ChevronRight size={14} className={s.chevron} />
        <Icon size={15} className={s.icon} aria-hidden />
        <span>{title}</span>
        {project && <small>{project.conversationCount}</small>}
      </button>
      {project && <button type="button" className={s.newChat} aria-label={'在项目「' + project.name + '」中新建会话'}
        title="在此项目中新建会话" onClick={event => {
          event.stopPropagation()
          go('/workspace/chat?project=' + encodeURIComponent(project.id))
        }}><Plus size={15} /></button>}
    </div>
    <div className={s.children} id={id} hidden={!expanded}>
      {expanded && <Conversations group={group} current={current} go={go} />}
    </div>
  </div>
}

export function ProjectHistory({ go }: { go: Go }) {
  const projects = useProjects()
  const current = useMatch('/chat/:id/:tab?')?.params.id
  const mode = useWorkspace(state => state.mode)
  const projectId = useWorkspace(state => state.projectId)
  // Observe the chat's cached binding without initiating another history request.
  const binding = useQuery({
    queryKey: ['chat', current],
    queryFn: ({ signal }) => loadHistory(current!, signal),
    enabled: false,
    select: chat => chat.projectId ?? chat.mode
  })
  const recent = useQuery({
    queryKey: ['conversations', 'recent'],
    queryFn: ({ signal }) => api<ConversationList>('/api/conversations?limit=1', { signal }),
    enabled: !current && !projectId && mode === 'project'
  })
  const last = recent.data?.items[0]
  const selected = binding.data ?? (mode === 'workflow' ? 'workflow' : projectId ?? last?.projectId ?? last?.mode)
  const groups: Group[] = (projects.data ?? []).map(project => ({ mode: 'project', project }))
  groups.push({ mode: 'workflow' }, { mode: 'legacy' })

  return <section className={s.history} aria-label="项目对话">
    <h2>项目对话</h2>
    <div className={s.list} data-dock-list>
      {projects.isError && <button type="button" className={s.retry} onClick={() => projects.refetch()}>项目加载失败，重试</button>}
      {projects.isPending && <p role="status">读取项目中…</p>}
      {groups.map(group => <HistoryGroup key={groupId(group)} group={group} go={go}
        current={current} active={groupId(group) === selected} />)}
    </div>
  </section>
}

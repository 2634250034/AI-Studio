import { useEffect, useRef } from 'react'
import { Activity, Boxes, FolderTree, GitBranch, MessageSquare, MonitorPlay } from 'lucide-react'
import { Glass } from 'open-glass-ui'
import { Link, useLocation } from 'react-router-dom'
import { useWorkspace } from '../../workspace'
import { pages, workspaceRoute, workspaceUrl } from './routes'
import s from './tabs.module.scss'

const labels = {
  chat: ['对话', MessageSquare], files: ['文件', FolderTree], git: ['Git', GitBranch],
  activity: ['行为', Activity], preview: ['预览', MonitorPlay], model: ['模型', Boxes]
} as const

export function WorkspaceTabs() {
  const { pathname, search } = useLocation()
  const current = workspaceRoute(pathname)
  const { mode, projectId } = useWorkspace()
  const params = new URLSearchParams(search)
  const trace = params.get('trace')
  const active = useRef<HTMLAnchorElement>(null)
  useEffect(() => {
    active.current?.scrollIntoView({ inline: 'nearest', block: 'nearest' })
  }, [pathname])
  if (!current) return null
  return <Glass as="nav" material="regular" className={s.tabs} aria-label="项目工作区">
    {pages.map(page => {
      const [label, Icon] = labels[page]
      const selected = current.page === page
      return <Link key={page} ref={selected ? active : undefined}
        aria-current={selected ? 'page' : undefined}
        to={workspaceUrl(page, current.id, projectId, trace ?? undefined, mode === 'workflow', params.get('bot'))}>
        <Icon size={15} />{label}
      </Link>
    })}
  </Glass>
}

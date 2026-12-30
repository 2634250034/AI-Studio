import { useContext, useEffect, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import * as Dialog from '@radix-ui/react-dialog'
import { ArrowUpRight, Check, Folder, MessageCircle, Plus, Search, X } from 'lucide-react'
import { Glass } from 'open-glass-ui'
import { LoadingState } from './LoadingState'
import { executionLabels, executionMode, type ReviewMode } from '@studio/shared'
import { GlassSelect } from './GlassSelect'
import type { Project, ProjectProgress } from '@studio/shared'
import { Account } from '../account'
import { ProjectImport } from '../features/repositories'
import { api } from '../api'
import { useWorkspace } from '../workspace'
import { matchesProject } from './projectSearch'
import { statusNames } from '../features/cockpit/status'
import s from './library.module.scss'

function Permission({ project }: { project: Project }) {
  const client = useQueryClient()
  const update = useMutation({
    mutationFn: (mode: ReviewMode) => api('/api/projects/' + project.id + '/execution', { method: 'PUT', body: { mode } }),
    onSuccess: () => client.invalidateQueries({ queryKey: ['projects'] })
  })
  return <div style={{ margin: '0 18px 12px' }}>
    <GlassSelect label={project.name + '开发权限'} placeholder="沿用原有权限" value={project.executionMode ?? ''}
      options={executionMode.options.map(value => ({ value, label: executionLabels[value],
        hint: value === 'auto' ? '模型和 Bot 可自动改删文件、执行命令' : undefined }))}
      disabled={update.isPending} onChange={value => update.mutate(executionMode.parse(value))} />
    {update.isError && <small role="alert">权限更新失败，请重试</small>}
  </div>
}

export function ProjectsPage() {
  const { data, refetch, isError } = useQuery({
    queryKey: ['projects', 'overview'], refetchInterval: 30_000, refetchOnWindowFocus: true,
    queryFn: ({ signal }) => api<ProjectProgress[]>('/api/projects/overview', { signal })
  })
  const [query, setQuery] = useState('')
  const { projectId, selectScope, setTitle, setTrace } = useWorkspace()
  useEffect(() => { setTitle('本地项目'); setTrace(null) }, [setTitle, setTrace])
  const client = useQueryClient()
  const navigate = useNavigate()
  const [adding, setAdding] = useState(false)
  const admin = useContext(Account)?.user.admin ?? false
  const preview = useQuery({ queryKey: ['health'], queryFn: () => api<{preview:boolean}>('/api/health') }).data?.preview ?? true
  function choose(id: string) {
    selectScope('project', id)
    navigate('/workspace/chat?project=' + id, { state: { reset: true } })
  }
  function created(project: Project) {
    client.setQueryData<Project[]>(['projects'], old => [project, ...(old ?? []).filter(p => p.id !== project.id)])
    void client.invalidateQueries({ queryKey: ['projects'] })
    void client.invalidateQueries({ queryKey: ['bots'] })
    choose(project.id)
  }
  if (isError) return <button className={s.empty} onClick={() => refetch()}>项目读取失败，点击重试</button>
  if (!data) return <LoadingState variant="page" label="正在读取项目" />
  const visible = data.filter(project => matchesProject(query, project.name, project.path))
  return <div className={s.scroller}><div className={s.page}>
    <header className={s.tools}>
      <span>{query.trim() ? '找到' : '共'} {visible.length} 个项目</span>
      <div className={s.search}>
        <Search size={16} />
        <input type="search" aria-label="查找本地项目" placeholder="搜索名称或路径"
          value={query} onChange={event => setQuery(event.target.value)} />
      </div>
    </header>
    <div className={s.cards}>
      <button className={s.addCard} aria-label="添加项目" title="添加项目" onClick={() => setAdding(true)}>
        <Plus size={36} strokeWidth={1.5} />
      </button>
      {visible.map(item => <Glass key={item.id} className={s.project} material="regular" data-current={projectId === item.id}>
        <button className={s.choose} aria-label={'选择项目 ' + item.name} onClick={() => choose(item.id)}>
          <span className={s.projectTop}>
            <span className={s.folder}><Folder size={22} /></span>
            <span className={s.status} data-status={item.status}>{statusNames[item.status]}</span>
            {projectId === item.id && <Check size={16} aria-label="当前项目" />}
          </span>
          <strong title={item.name}>{item.name}</strong>
          <small className={s.path} title={item.path}><bdi dir="ltr">{item.path || '团队项目'}</bdi></small>
          <span className={s.figures}><MessageCircle size={14} />{item.conversationCount} 个会话
            <b>{item.percent === null ? '暂无任务' : item.done + ' / ' + item.total + ' · ' + item.percent + '%'}</b>
          </span>
          <progress aria-label={item.name + '任务完成情况'} max={item.total || 1} value={item.done} />
        </button>
        {admin && !preview && <Permission project={item} />}
        <Link to={'/cockpit/' + item.id}>项目详情<ArrowUpRight size={14} /></Link>
      </Glass>)}
    </div>
    {!!data.length && !visible.length && <p className={s.empty} role="status">没有匹配的项目，请尝试其他名称或路径。</p>}
    <Dialog.Root open={adding} onOpenChange={setAdding}>
      <Dialog.Portal>
        <Dialog.Overlay className={s.overlay} />
        <Dialog.Content asChild aria-describedby={undefined}>
          <Glass material="frosted" className={s.dialog + ' ' + s.importDialog}>
            <header className={s.importHeader}>
              <Dialog.Title>添加项目</Dialog.Title>
              <Dialog.Close className={s.closeInline} aria-label="关闭"><X size={19} /></Dialog.Close>
            </header>
            <ProjectImport admin={admin && !preview} preview={preview} onCreated={created} onCancel={() => setAdding(false)} />
          </Glass>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  </div></div>
}

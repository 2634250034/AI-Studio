import { useContext, useState } from 'react'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import * as Dialog from '@radix-ui/react-dialog'
import { ArrowUpRight, Check, ChevronRight, Folder, FolderPlus, Gauge, MessageCircle, Search, Sparkles, X } from 'lucide-react'
import type { Project, ProjectProgress, Quota, WorkspaceInfo } from '@studio/shared'
import { Account } from '../account'
import { ProjectImport } from '../features/repositories'
import { api } from '../api'
import { useWorkspace } from '../workspace'
import { Glass } from 'open-glass-ui'
import { matchesProject } from './projectSearch'
import { statusNames } from '../features/cockpit/status'
import s from './library.module.scss'

const titles = { skills: 'Skills', projects: '本地项目', quota: '剩余额度' }

function useCatalog() {
  return useQuery({ queryKey: ['workspace'], staleTime: 60_000,
    queryFn: ({ signal }) => api<WorkspaceInfo>('/api/workspace', { signal }) })
}
export function useProjects() {
  return useQuery({ queryKey: ['projects'], refetchInterval: 30_000, refetchOnWindowFocus: true, queryFn: ({ signal }) => api<Project[]>('/api/projects', { signal }) })
}
function useQuota(admin: boolean) {
  return useQuery({ queryKey: ['quota'], enabled: admin, staleTime: 20_000, refetchInterval: 60_000,
    queryFn: ({ signal }) => api<Quota>('/api/quota', { signal }) })
}
function providerAmount({ provider }: Quota) {
  if (provider.status === 'unconfigured') return '未接入'
  if (provider.remaining == null) return '暂不可用'
  return provider.remaining.toLocaleString('zh-CN', { maximumFractionDigits: 6 }) + ' ' + provider.unit
}
function localAmount({ local }: Quota) {
  if (local.remaining === null) return '未设置'
  return (local.unknown ? '≤ ' : '') + local.remaining.toLocaleString('zh-CN')
}

export function Resources({ dismiss }: { dismiss(): void }) {
  const { data: info } = useCatalog()
  const { data: projects } = useProjects()
  const admin = useContext(Account)?.user.admin ?? false
  const { data: quota, isError } = useQuota(admin)
  const show = useWorkspace(state => state.setLibrary)
  const failed = isError ? '读取失败' : '…'
  return <div className={s.links}>
    <button onClick={() => { dismiss(); show('skills') }}><Sparkles />Skills
      <span>{info ? info.skills.length + (info.meetingSkills?.length ?? 0) : '—'}</span></button>
    <button onClick={() => { dismiss(); show('projects') }}><Folder />本地项目<span>{projects?.length ?? '—'}</span></button>
    {admin && <button className={s.credit} onClick={() => { dismiss(); show('quota') }}>
      <span className={s.row}><Gauge />剩余额度<ChevronRight /></span>
      <span className={s.quotaRow}>服务商余额<b>{quota ? providerAmount(quota) : failed}</b></span>
      <span className={s.quotaRow}>本月 Token<b>{quota ? localAmount(quota) : failed}</b></span>
      {quota?.local.budget && <progress aria-label="本月剩余 Token" value={quota.local.remaining ?? 0} max={quota.local.budget} />}
    </button>}
  </div>
}

function Skills() {
  const { data, isError, refetch } = useCatalog()
  const { setLibrary, setSkill, skill } = useWorkspace()
  const { pathname } = useLocation()
  const navigate = useNavigate()
  if (!data) return <Status error={isError} retry={refetch} />
  return <>
    <p>选择当前对话使用的技能，也可以让系统根据提问自动匹配。</p>
    <div className={s.list}>
      {[{ name: '', when: '根据当前角色和提问选择技能' }, ...data.skills].map(item =>
        <button key={item.name} onClick={() => {
          setSkill(item.name || null)
          setLibrary(null)
          if (pathname.startsWith('/meetings') || pathname.startsWith('/cockpit')) navigate('/')
        }}>
          <Sparkles size={18} /><span>{item.name || '自动匹配'}<small>{item.when}</small></span>
          {(skill || '') === item.name && <Check size={17} />}
        </button>)}
    </div>
    {!!data.meetingSkills?.length && <>
      <h3>会议专用</h3>
      <p>录入会议或生成角色总结时自动启用。</p>
      <div className={s.list}>{data.meetingSkills.map(item =>
        <div key={item.name}><Sparkles size={18} /><span>{item.name}<small>{item.when}</small></span></div>)}</div>
    </>}
  </>
}

function Projects() {
  const { data, refetch, isError } = useQuery({
    queryKey: ['projects', 'overview'], refetchInterval: 30_000, refetchOnWindowFocus: true,
    queryFn: ({ signal }) => api<ProjectProgress[]>('/api/projects/overview', { signal })
  })
  const [query, setQuery] = useState('')
  const { projectId, selectScope, setLibrary } = useWorkspace()
  const client = useQueryClient()
  const { pathname } = useLocation()
  const navigate = useNavigate()
  const [adding, setAdding] = useState(false)
  const admin = useContext(Account)?.user.admin ?? false
  const preview = client.getQueryData<{preview: boolean}>(['health'])?.preview ?? false
  function choose(id: string) {
    selectScope('project', id)
    setLibrary(null)
    if (pathname !== '/') navigate('/', { state: { reset: true } })
  }
  function created(project: Project) {
    client.setQueryData<Project[]>(['projects'], old => [project, ...(old ?? []).filter(p => p.id !== project.id)])
    void client.invalidateQueries({ queryKey: ['projects'] })
    choose(project.id)
  }
  if (!data) return <Status error={isError} retry={refetch} />
  const visible = data.filter(project => matchesProject(query, project.name, project.path))
  return <>
    {data.length > 0 && !adding && <>
      <div className={s.tools}>
        <div className={s.search}>
          <Search size={16} />
          <input type="search" aria-label="查找本地项目" placeholder="名称或路径"
            value={query} onChange={event => setQuery(event.target.value)} />
        </div>
        <button className={s.primary} onClick={() => setAdding(true)}><FolderPlus size={16} />添加项目</button>
      </div>
      <div className={s.cards}>
        {visible.map(item => <Glass key={item.id} className={s.project} material="regular" data-current={projectId === item.id}>
          <button className={s.choose} aria-label={'选择项目 ' + item.name} onClick={() => choose(item.id)}>
            <span className={s.projectTop}>
              <span className={s.folder}><Folder size={22} /></span>
              <span className={s.status} data-status={item.status}>{statusNames[item.status]}</span>
              {projectId === item.id && <Check size={16} aria-label="当前项目" />}
            </span>
            <strong title={item.name}>{item.name}</strong>
            <small className={s.path} title={item.path}><bdi dir="ltr">{item.path || "团队项目"}</bdi></small>
            <span className={s.figures}><MessageCircle size={14} />{item.conversationCount} 个会话
              <b>{item.percent === null ? '暂无任务' : item.done + ' / ' + item.total + ' · ' + item.percent + '%'}</b>
            </span>
            <progress aria-label={item.name + '任务完成情况'} max={item.total || 1} value={item.done} />
          </button>
          <Link to={'/cockpit/' + item.id} onClick={() => setLibrary(null)}>项目详情<ArrowUpRight size={14} /></Link>
        </Glass>)}
      </div>
      {!visible.length && <p className={s.empty} role="status">没有匹配的项目，请尝试其他名称或路径。</p>}
    </>}
    {(adding || !data.length) && <ProjectImport admin={admin} preview={preview} onCreated={created}
      onCancel={data.length ? () => setAdding(false) : undefined} />}
  </>
}

function Status({ error, retry }: { error: boolean; retry(): void }) {
  return error ? <button className={s.primary} onClick={() => retry()}>加载失败，重新读取</button> : <p role="status">正在读取…</p>
}

function Balances() {
  const { data, refetch, isError, isFetching } = useQuota(!!useContext(Account)?.user.admin)
  const preview = useQueryClient().getQueryData<{preview: boolean}>(['health'])?.preview
  if (!data) return <Status error={isError} retry={refetch} />
  const { provider, local } = data
  return <>
    <p>{preview ? '离线演示使用模拟余额及估算用量。' : '两个来源独立计量，不能相互换算。'}</p>
    <section>
      <h3>服务商余额</h3>
      <strong>{providerAmount(data)}</strong>
      <p>{provider.status === 'available' ? '服务商查询时间 ' + new Date(data.asOf).toLocaleString('zh-CN')
        : provider.status === 'unavailable' ? '余额接口暂不可用，请稍后再试。' : '尚未配置服务商的余额查询接口。'}</p>
    </section>
    <section>
      <h3>本地月度预算 · 剩余 Token</h3>
      <strong>{localAmount(data)}</strong>
      {local.budget && <progress aria-label="本地剩余量" value={local.remaining ?? 0} max={local.budget} />}
      <p>本月已记录 {local.used.toLocaleString('zh-CN')} Token{local.budget ? '，预算 ' + local.budget.toLocaleString('zh-CN') : ''}。
      按本机时间于 {new Date(local.resetsAt).toLocaleDateString('zh-CN')} 重置。预算仅作提醒。</p>
      {!!local.unknown && <p>有 {local.unknown} 次调用缺少完整用量，显示的剩余量为上限。</p>}
    </section>
    <button className={s.primary} disabled={isFetching} onClick={() => refetch()}>刷新额度</button>
  </>
}

export function Library() {
  const { library, setLibrary } = useWorkspace()
  return <Dialog.Root open={library !== null} onOpenChange={open => { if (!open) setLibrary(null) }}>
    <Dialog.Portal>
      <Dialog.Overlay className={s.overlay} />
      <Dialog.Content asChild aria-describedby={undefined}>
        <Glass material="frosted" className={s.dialog} data-library={library}>
          <Dialog.Title>{library && titles[library]}</Dialog.Title>
          <Dialog.Close className={s.close} aria-label="关闭"><X size={19} /></Dialog.Close>
          {library === 'projects' && <Projects />}
          {library === 'skills' && <Skills />}
          {library === 'quota' && <Balances />}
        </Glass>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>
}

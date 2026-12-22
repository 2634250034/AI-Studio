import { useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import * as Dialog from '@radix-ui/react-dialog'
import { Check, ChevronRight, Folder, FolderPlus, Gauge, Sparkles, X } from 'lucide-react'
import type { Project, Quota, WorkspaceInfo } from '@studio/shared'
import { api, ApiError } from '../api'
import { useWorkspace } from '../workspace'
import s from './library.module.scss'

const titles = { skills: 'Skills', projects: '本地项目', quota: '剩余额度' }

function useCatalog() {
  return useQuery({ queryKey: ['workspace'], staleTime: 60_000,
    queryFn: ({ signal }) => api<WorkspaceInfo>('/api/workspace', { signal }) })
}
export function useProjects() {
  return useQuery({ queryKey: ['projects'], queryFn: ({ signal }) => api<Project[]>('/api/projects', { signal }) })
}
function useQuota() {
  return useQuery({ queryKey: ['quota'], staleTime: 20_000, refetchInterval: 60_000,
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
  const { data: quota, isError } = useQuota()
  const show = useWorkspace(state => state.setLibrary)
  const failed = isError ? '读取失败' : '…'
  return <div className={s.links}>
    <button onClick={() => { dismiss(); show('skills') }}><Sparkles />Skills
      <span>{info ? info.skills.length + (info.meetingSkills?.length ?? 0) : '—'}</span></button>
    <button onClick={() => { dismiss(); show('projects') }}><Folder />本地项目<span>{projects?.length ?? '—'}</span></button>
    <button className={s.credit} onClick={() => { dismiss(); show('quota') }}>
      <span className={s.row}><Gauge />剩余额度<ChevronRight /></span>
      <span className={s.quotaRow}>服务商余额<b>{quota ? providerAmount(quota) : failed}</b></span>
      <span className={s.quotaRow}>本月 Token<b>{quota ? localAmount(quota) : failed}</b></span>
      {quota?.local.budget && <progress aria-label="本月剩余 Token" value={quota.local.remaining ?? 0} max={quota.local.budget} />}
    </button>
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
          if (pathname.startsWith('/meetings')) navigate('/')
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

const errors: Record<string, string> = {
  INVALID_PROJECT_PATH: '请填写本机可访问的目录绝对路径。',
  PROJECT_EXISTS: '此目录已添加，请直接选择已有项目。',
  INVALID_INPUT: '请检查项目名称和目录。'
}

function Projects() {
  const { data, refetch, isError } = useProjects()
  const { projectId, selectScope, setLibrary } = useWorkspace()
  const client = useQueryClient()
  const { pathname } = useLocation()
  const navigate = useNavigate()
  const [adding, setAdding] = useState(false)
  const [name, setName] = useState('')
  const [path, setPath] = useState('')
  function choose(id: string) {
    selectScope('project', id)
    setLibrary(null)
    if (pathname !== '/') navigate('/', { state: { reset: true } })
  }
  const mutation = useMutation({
    mutationFn: () => api<Project>('/api/projects', { method: 'POST', body: { name: name.trim(), path: path.trim() } }),
    onSuccess: project => {
      client.setQueryData<Project[]>(['projects'], old => [project, ...(old ?? []).filter(p => p.id !== project.id)])
      choose(project.id)
    }
  })
  if (!data) return <Status error={isError} retry={refetch} />
  return <>
    <p>选择项目开启独立对话。目录只用于本机归档，不自动读取或上传文件。</p>
    <div className={s.list}>
      {data.map(project => <button key={project.id} onClick={() => choose(project.id)}>
        <Folder size={18} /><span>{project.name}<small>{project.path}</small></span>
        <small>{project.conversationCount} 个会话</small>{projectId === project.id && <Check size={15} />}
      </button>)}
    </div>
    {adding || !data.length ? <form onSubmit={event => {
      event.preventDefault()
      if (!mutation.isPending && path.trim() && name.trim()) mutation.mutate()
    }}>
      <label>项目名称<input required value={name} maxLength={120} placeholder="例如，工作台设计"
        onChange={e => setName(e.target.value)} /></label>
      <label>本地目录<input required value={path} maxLength={4096} placeholder="粘贴已有文件夹的绝对路径"
        onChange={e => setPath(e.target.value)} /></label>
      {mutation.isError && <p role="alert">{mutation.error instanceof ApiError && errors[mutation.error.code] || '无法添加项目，请检查连接。'}</p>}
      <button className={s.primary} disabled={!name.trim() || !path.trim() || mutation.isPending}>添加并选择</button>
    </form> : <button className={s.primary} onClick={() => setAdding(true)}><FolderPlus size={16} />添加本地项目</button>}
  </>
}

function Status({ error, retry }: { error: boolean; retry(): void }) {
  return error ? <button className={s.primary} onClick={() => retry()}>加载失败，重新读取</button> : <p role="status">正在读取…</p>
}

function Balances() {
  const { data, refetch, isError, isFetching } = useQuota()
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
      <Dialog.Content className={s.dialog} aria-describedby={undefined}>
        <Dialog.Title>{library && titles[library]}</Dialog.Title>
        <Dialog.Close className={s.close} aria-label="关闭"><X size={19} /></Dialog.Close>
        {library === 'projects' && <Projects />}
        {library === 'skills' && <Skills />}
        {library === 'quota' && <Balances />}
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>
}

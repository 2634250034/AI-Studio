import { GlassSelect } from '../../components/GlassSelect'
import { LoadingState } from '../../components/LoadingState'
import { useEffect, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { ArrowUpRight, ChevronLeft, Folder, MessageCircle, Plus, Search, Sparkles } from 'lucide-react'
import { Glass } from 'open-glass-ui'
import type { Bot, BotDirectory, Project, WorkspaceInfo } from '@studio/shared'
import { ModelIcon } from '../../components/ModelIcon'
import { api } from '../../api'
import { useWorkspace } from '../../workspace'
import { useProjects } from '../../components/Library'
import { workspaceUrl } from '../workspace/routes'
import { Avatar } from './Avatar'
import { BotEditor } from './Editor'
import s from './bots.module.scss'

function BotCard({ bot, projects, info }: { bot: Bot; projects: Project[]; info: WorkspaceInfo }) {
  const models = info.modelOptions.map(m => m.name)
  const navigate = useNavigate()
  const { projectId, selectScope } = useWorkspace()
  const permitted = projects.filter(p => bot.projects.some(link => link.projectId === p.id))
  const [choice, setChoice] = useState('')
  const project = permitted.find(p => p.id === (choice || projectId)) ?? permitted[0]
  const available = bot.models.filter(name => models.includes(name))
  const model = available.includes(bot.defaultModel) ? bot.defaultModel : models.find(m => available.includes(m))
  const option = info.modelOptions.find(m => m.name === model)
  const display = option?.displayName ?? model
  const canCollaborate = available.includes(bot.defaultModel) && available.length > 1
  const reason = !bot.enabled ? '已停用' : !project ? '未分配项目' : bot.collaboration && !canCollaborate ? '缺少协作权限' : !model ? '无授权模型' : ''
  function start() {
    if (!project || reason) return
    selectScope('project', project.id)
    navigate(workspaceUrl('chat', undefined, project.id, undefined, false, bot.id), { state: { reset: true } })
  }
  return <Glass role="article" className={s.card} material="regular">
    <Link className={s.identity} to={'/bots/' + bot.id}>
      <Avatar kind={bot.avatar} />
      <div><h2>{bot.name}</h2><small>{[bot.department, bot.title].filter(Boolean).join(' · ')}</small></div>
      <ArrowUpRight size={17} />
    </Link>
    <p className={s.duties} title={bot.duties}>{bot.duties}</p>
    <div className={s.stats}><ModelIcon brand={option?.brand} size={16} /><span title={display}>{bot.collaboration && '主脑 · '}{display ?? '暂无模型'}</span>
      <Sparkles size={14} />{bot.skills.length} Skill</div>
    <div className={s.launch}>
      {project && <GlassSelect label={bot.name + ' 的项目'} value={project.id} onChange={setChoice}
        className={s.projectPicker} variant="pill" icon={<Folder size={14} />}
        searchPlaceholder="搜索项目名称或路径"
        options={permitted.map(p => ({ value: p.id, label: p.name, hint: p.path }))} />}
      <button className={s.chatButton} disabled={!!reason} onClick={start} aria-label={reason || '与' + bot.name + '对话'}>
        {!reason && <MessageCircle size={14} />}{reason || '对话'}
      </button>
    </div>
  </Glass>
}

export function BotGrid({ directory, projects, info }: { directory: BotDirectory; projects: Project[]; info: WorkspaceInfo }) {
  const [query, setQuery] = useState('')
  const term = query.trim().toLowerCase()
  const shown = directory.bots.filter(b => [b.name, b.department, b.title].some(v => v.toLowerCase().includes(term)))
  return <>
    <div className={s.toolbar}>
      <span>{shown.length} 个 Bot</span>
      <label className={s.search}><Search size={16} /><input type="search" placeholder="搜索名称、职位或部门"
        aria-label="搜索 Bot" value={query} onChange={e => setQuery(e.target.value)} /></label>
    </div>
    <div className={s.grid}>
      {directory.canManage && <Link to="/bots/new" className={s.add}><Plus size={30} />创建 Bot</Link>}
      {shown.map(bot => <BotCard key={bot.id} bot={bot} projects={projects} info={info} />)}
    </div>
    {!shown.length && (term || !directory.canManage) &&
      <p className={s.empty}>{term ? '没有匹配的 Bot' : '当前项目还没有分配可用的 Bot。'}</p>}
  </>
}

export function BotsPage() {
  const { id } = useParams()
  const { setTitle, setTrace } = useWorkspace()
  const directory = useQuery({
    queryKey: ['bots'], queryFn: ({ signal }) => api<BotDirectory>('/api/bots', { signal }),
    refetchInterval: id ? false : 30_000
  })
  const projects = useProjects()
  const info = useQuery({
    queryKey: ['workspace'], queryFn: ({ signal }) => api<WorkspaceInfo>('/api/workspace', { signal })
  })
  const bot = directory.data?.bots.find(b => b.id === id)
  const creating = id === 'new' && directory.data?.canManage
  useEffect(() => {
    setTitle(creating ? '创建 Bot' : bot?.name ?? 'Bots')
    setTrace(null)
  }, [setTitle, setTrace, creating, bot?.name])
  if (directory.isError || projects.isError || info.isError) return <button className={s.empty} onClick={() => {
    void directory.refetch(); void projects.refetch(); void info.refetch()
  }}>读取失败，点击重试</button>
  if (!directory.data || !projects.data || !info.data) return <LoadingState variant="page" label="加载 Bots" />
  const props = { directory: directory.data, projects: projects.data, info: info.data }
  return <div key={id} className={s.scroll}><div className={s.page}>
    {!id ? <BotGrid {...props} /> : <>
      <Link to="/bots" className={s.back}><ChevronLeft size={15} />全部 Bots</Link>
      {creating || bot ? <BotEditor {...props} bot={bot} /> : <p className={s.empty}>Bot 不存在或未授权。</p>}
    </>}
  </div></div>
}

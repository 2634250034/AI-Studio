import { GlassSelect } from '../../components/GlassSelect'
import { LoadingState } from '../../components/LoadingState'
import { Delivery } from './Delivery'
import { CommitHistory } from '../repositories'
import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from 'react-router-dom'
import { Check, MessageSquarePlus, Pencil, Plus, Trash2, X } from 'lucide-react'
import { Glass } from 'open-glass-ui'
import type { ProjectProgress, ProjectStatus, ProjectTask } from '@studio/shared'
import { api } from '../../api'
import { useWorkspace } from '../../workspace'
import { activity, statusNames } from './status'
import s from './cockpit.module.scss'

type Change =
  | { type: 'status'; status: ProjectStatus }
  | { type: 'add'; title: string }
  | { type: 'edit'; id: string; changes: { done: boolean } | { title: string } }
  | { type: 'delete'; id: string }

export async function saveChange(projectId: string, change: Change) {
  const path = '/api/projects/' + encodeURIComponent(projectId)
  switch (change.type) {
    case 'status':
      return api<ProjectProgress>(path, { method: 'PATCH', body: { status: change.status } })
    case 'add':
      return api<ProjectTask>(path + '/tasks', { method: 'POST', body: { title: change.title } })
    case 'edit':
      return api<ProjectTask>(path + '/tasks/' + encodeURIComponent(change.id), { method: 'PATCH', body: change.changes })
    case 'delete':
      return api<{ ok: true }>(path + '/tasks/' + encodeURIComponent(change.id), { method: 'DELETE' })
  }
}

function TaskRow({ task, pending, save }: {
  task: ProjectTask
  pending: boolean
  save(change: Change, onSuccess?: () => void): void
}) {
  const [mode, setMode] = useState<'edit' | 'delete' | null>(null)
  const [text, setText] = useState(task.title)
  const cancel = () => setMode(null)
  if (mode === 'edit') return <li>
    <form className={s.edit} onSubmit={e => {
      e.preventDefault()
      if (!pending && text.trim()) save({ type: 'edit', id: task.id, changes: { title: text.trim() } }, cancel)
    }}>
      <input value={text} disabled={pending} onChange={e => setText(e.target.value)}
        onKeyDown={e => { if (e.key === 'Escape') cancel() }} autoFocus aria-label="任务名称" maxLength={256} />
      <button type="button" aria-label="取消编辑" onClick={cancel}><X size={16} /></button>
      <button aria-label="保存任务" disabled={pending || !text.trim()}><Check size={17} /></button>
    </form>
  </li>
  if (mode === 'delete') return <li className={s.confirm}>
    <span>删除「{task.title}」？</span>
    <button onClick={cancel} disabled={pending}>取消</button>
    <button className={s.remove} onClick={() => save({ type: 'delete', id: task.id })} disabled={pending}>确认删除</button>
  </li>
  return <li>
    <label>
      <input type="checkbox" checked={task.done} disabled={pending}
        onChange={e => save({ type: 'edit', id: task.id, changes: { done: e.target.checked } })} />
      <span>{task.title}</span>
    </label>
    <button disabled={pending} aria-label={'编辑任务 ' + task.title}
      onClick={() => { setText(task.title); setMode('edit') }}><Pencil size={15} /></button>
    <button disabled={pending} aria-label={'删除任务 ' + task.title} onClick={() => setMode('delete')}><Trash2 size={15} /></button>
  </li>
}

export function ProjectDetail({ project }: { project: ProjectProgress }) {
  const { id, status, total, done, percent } = project
  const navigate = useNavigate()
  const selectScope = useWorkspace(state => state.selectScope)
  const [title, setTitle] = useState('')
  const client = useQueryClient()
  const tasks = useQuery({
    queryKey: ['projects', 'tasks', id],
    queryFn: ({ signal }) => api<ProjectTask[]>('/api/projects/' + encodeURIComponent(id) + '/tasks', { signal })
  })
  const changes = useMutation({
    mutationFn: (change: Change) => saveChange(id, change),
    onSettled: () => client.invalidateQueries({ queryKey: ['projects'] })
  })
  function save(change: Change, onSuccess?: () => void) {
    if (!changes.isPending) changes.mutate(change, { onSuccess })
  }

  return <>
    <header className={s.heading}>
      <span>{project.conversationCount} 个对话 · 最近活动 {activity(project.lastActivityAt)}</span>
      <button className={s.primary} onClick={() => {
        selectScope('project', id)
        navigate('/', { state: { reset: true } })
      }}><MessageSquarePlus size={16} />新对话</button>
    </header>
    <Glass material="frosted" className={s.glass}>
      <section className={s.detail} aria-label="项目进度">
        <div className={s.line}>
          <div>{percent === null ? '暂无任务' : <><strong>{percent}%</strong> 已完成 {done} / {total}</>}</div>
          <GlassSelect<ProjectStatus> label="项目状态" value={status} disabled={changes.isPending}
            variant="pill" className={s.statusPicker} onChange={next => save({ type: 'status', status: next })}
            options={(Object.keys(statusNames) as ProjectStatus[]).map(value => ({
              value, label: statusNames[value], icon: <i className={s.dot} data-state={value} aria-hidden />
            }))} />
        </div>
        {total > 0 && <progress value={done} max={total} aria-label="任务完成率" />}
        <p className={s.meta}>完成率按任务计算，项目状态由你单独设置。</p>
      </section>
    </Glass>
    <nav className={s.shortcuts} aria-label="项目详情分区">
      {['成员与排期', '任务清单', 'Git 提交'].map((label, i) =>
        <button key={label} onClick={() => document.getElementById('project-section-' + i)?.scrollIntoView({ block: 'start' })}>{label}</button>)}
    </nav>
    <div id="project-section-0"><Delivery id={id} /></div>
    <section id="project-section-1" className={s.tasks}>
      <h2>任务清单</h2>
      <form className={s.add} onSubmit={e => {
        e.preventDefault()
        if (title.trim()) save({ type: 'add', title: title.trim() }, () => setTitle(''))
      }}>
        <input aria-label="新任务" placeholder="添加要完成的任务" value={title} maxLength={256}
          disabled={changes.isPending} onChange={e => setTitle(e.target.value)} />
        <button disabled={changes.isPending || !title.trim()}><Plus size={16} />添加</button>
      </form>
      {changes.isError && <p role="alert">未能保存更改，请检查任务后重试。</p>}
      {tasks.isPending ? <LoadingState variant="section" rows={3} label="正在读取任务" />
        : tasks.isError ? <div role="alert" className={s.notice}>读取任务失败
          <button onClick={() => tasks.refetch()}>重试</button></div>
        : !tasks.data.length ? <p className={s.notice}>还没有任务，添加第一项来跟踪进度。</p>
        : <ul>{tasks.data.map(task =>
          <TaskRow key={task.id} task={task} pending={changes.isPending} save={save} />)}</ul>}
    </section>
    <div id="project-section-2"><CommitHistory projectId={id} /></div>
  </>
}

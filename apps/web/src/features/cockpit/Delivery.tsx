import { useContext, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { CalendarDays, Check, CheckCircle2, ChevronDown, GanttChart, UsersRound } from 'lucide-react'
import { Glass } from 'open-glass-ui'
import type { ProjectAccess, ProjectStage, User } from '@studio/shared'
import { Account } from '../../account'
import { api, ApiError } from '../../api'
import s from './delivery.module.scss'

type Details = ProjectAccess & { candidates: User[] }
type Edit = { index: number; start: string; end: string }
type Action = { type: 'member'; userId: string; enabled: boolean }
  | { type: 'complete'; index: number }
  | { type: 'schedule'; dates: Edit }

const providers = { admin: '管理员', wecom: '企业微信', dingtalk: '钉钉', feishu: '飞书' }
const day = (value: string) => Date.parse(value) / 86400000
const shortDate = (value: string) => value.slice(5).replace('-', '/')
const time = (value: number) => new Date(value).toLocaleString('zh-CN', { hour12: false })

export function scheduleScale(stages: ProjectStage[]) {
  const start = Math.min(...stages.map(stage => day(stage.start)))
  const finish = Math.max(...stages.map(stage => day(stage.end)))
  const count = finish - start + 1
  const labels = Array.from({ length: Math.min(count, 7) }, (_, i) => {
    const n = Math.round(i * (count - 1) / Math.max(1, Math.min(count, 7) - 1))
    return new Date((start + n) * 86400000).toISOString().slice(0, 10)
  })
  return {
    labels,
    bar(stage: ProjectStage) {
      const offset = day(stage.start) - start
      const length = day(stage.end) - day(stage.start) + 1
      const width = Math.max(0.7, length * 100 / count - 1.2)
      return { x: Math.min(100 - width, offset * 100 / count + 0.6), width }
    }
  }
}

function Members({ access, disabled, change }: {
  access: Details; disabled: boolean; change(action: Action): void
}) {
  const [query, setQuery] = useState('')
  const self = useContext(Account)?.user.id
  const members = new Set(access.members.map(person => person.id))
  const users = [...access.members, ...access.candidates.filter(user => !members.has(user.id))]
  return <details className={s.members}>
    <summary><UsersRound size={16} />项目成员 · {members.size}
      <span>{access.canManage ? '管理权限' : '查看成员'}</span><ChevronDown size={15} /></summary>
    {access.canManage && <>
      <p>用户首次登录后可在此授权。成员可查看提交、修改任务和推进项目阶段。</p>
      <input type="search" placeholder="搜索姓名或账号标识" aria-label="搜索成员" value={query}
        onChange={event => setQuery(event.target.value)} />
    </>}
    {users.filter(user => (user.name + ' ' + user.id).toLowerCase().includes(query.trim().toLowerCase())).map(user =>
      <div className={s.person} key={user.id}>
        <b>{user.name.slice(0, 1)}</b>
        <div>{user.name}{user.id === self && '（我）'}
          <small>{providers[user.provider]}{!user.admin && ' · ' + user.id.slice(-8)}</small>
        </div>
        {user.id === access.ownerId ? <small>创建者</small> : user.admin ? <small>管理员</small>
          : access.canManage && <button disabled={disabled} data-remove={members.has(user.id)}
            onClick={() => change({ type: 'member', userId: user.id, enabled: !members.has(user.id) })}>
            {members.has(user.id) ? '移除权限' : '添加成员'}
          </button>}
      </div>)}
  </details>
}

export function Delivery({ id }: { id: string }) {
  const client = useQueryClient()
  const base = '/api/projects/' + encodeURIComponent(id)
  const key = ['projects', 'access', id]
  const [edit, setEdit] = useState<Edit | null>(null)
  const details = useQuery({
    queryKey: key, queryFn: ({ signal }) => api<Details>(base + '/access', { signal }),
    refetchInterval: 30000, refetchOnWindowFocus: true
  })
  const mutation = useMutation({
    mutationFn: (action: Action) => {
      if (action.type === 'member') return api<ProjectAccess>(base + '/members', {
        method: 'PUT', body: { userId: action.userId, enabled: action.enabled }
      })
      if (action.type === 'complete') return api<ProjectAccess>(base + '/stages/' + action.index + '/complete', { method: 'POST' })
      const { index, start, end } = action.dates
      return api<ProjectAccess>(base + '/stages/' + index, { method: 'PATCH', body: { start, end } })
    },
    onSuccess(data) {
      setEdit(null)
      client.setQueryData<Details>(key, old => ({ ...data, candidates: old?.candidates ?? [] }))
    },
    onSettled: () => client.invalidateQueries({ queryKey: ['projects'] })
  })
  if (details.isPending) return <p role="status">加载项目排期…</p>
  if (details.isError) return <button onClick={() => details.refetch()}>项目不可用，重新加载</button>
  const access = details.data
  const current = access.stages.find(stage => stage.completedAt === null)
  const scale = scheduleScale(access.stages)
  const pending = mutation.isPending
  return <section className={s.delivery}>
    <Members access={access} change={action => mutation.mutate(action)} disabled={pending} />
    <div className={s.heading}>
      <h2><GanttChart size={18} />项目甘特图</h2>
      <span>{current ? '当前阶段 · ' + current.name : '全部阶段已完成'}</span>
    </div>
    <Glass material="frosted" className={s.sheet}>
      <div className={s.timeline}>
        <div className={s.axis}><span>计划日期</span>
          <div>{scale.labels.map(label => <time key={label} dateTime={label} title={label}>{shortDate(label)}</time>)}</div>
        </div>
        {access.stages.map(stage => {
          const active = current?.index === stage.index
          const state = stage.completedAt ? 'done' : active ? 'current' : 'waiting'
          const geometry = scale.bar(stage)
          const label = stage.start === stage.end ? shortDate(stage.start) : shortDate(stage.start) + ' – ' + shortDate(stage.end)
          return <div className={s.stage} key={stage.index} data-state={state}>
            <div className={s.name}><b>{stage.completedAt ? <Check size={13} /> : stage.index + 1}</b>{stage.name}</div>
            <div className={s.schedule}>
              <button title={'修改计划 ' + stage.start + ' 至 ' + stage.end} disabled={pending}
                aria-label={'调整' + stage.name + '日期'} onClick={() => {
                  mutation.reset()
                  setEdit({ index: stage.index, start: stage.start, end: stage.end })
                }}>
                <CalendarDays size={13} />{label}
              </button>
              <svg viewBox="0 0 100 8" preserveAspectRatio="none" aria-hidden>
                <rect x={geometry.x} width={geometry.width} y="0" height="8" rx=".8" ry="4" />
              </svg>
            </div>
            <div className={s.action}>
              {stage.completedAt ? <span title={time(stage.completedAt)}><CheckCircle2 size={14} />已完成</span>
                : active ? <button disabled={pending || !!edit} onClick={() => mutation.mutate({ type: 'complete', index: stage.index })}>
                  标记已完成
                </button> : <small>待开始</small>}
            </div>
            {stage.completedAt && <small className={s.by}>{stage.completedBy} · {time(stage.completedAt)}</small>}
          </div>
        })}
      </div>
      {edit && <form className={s.edit} onSubmit={event => {
        event.preventDefault()
        if (edit.start && edit.end && edit.end >= edit.start) mutation.mutate({ type: 'schedule', dates: edit })
      }}>
        <strong>{access.stages[edit.index].name}</strong>
        <label>开始<input type="date" required value={edit.start} max={edit.end} onChange={e => setEdit({ ...edit, start: e.target.value })} /></label>
        <label>结束<input type="date" required value={edit.end} min={edit.start} onChange={e => setEdit({ ...edit, end: e.target.value })} /></label>
        <button type="button" disabled={pending} onClick={() => setEdit(null)}>取消</button>
        <button type="submit" disabled={pending}>保存日期</button>
      </form>}
    </Glass>
    {mutation.isError && <p role="alert">{mutation.error instanceof ApiError && mutation.error.status === 409
      ? '阶段或权限已更新，请核对当前状态。' : '操作未完成，请检查权限与日期后重试。'}</p>}
    <p className={s.help}>点击日期调整排期。标记完成后按顺序进入下一阶段，最后一步仅记录完成，不会执行部署。</p>
  </section>
}

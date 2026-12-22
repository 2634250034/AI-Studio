import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Activity, ArrowUpRight, CircleCheck, Flag, Layers, Pencil } from 'lucide-react'
import { useNavigate } from 'react-router-dom'
import type { Fact, Meeting, Role, Summary } from '@studio/shared'
import { api, ApiError } from '../../api'
import { useWorkspace } from '../../workspace'
import { dateTime, draftFor, errorText, projectionOptions, roles } from './data'
import s from './meetings.module.scss'

const tabs = { summary: '角色总结', facts: '事实底稿', raw: '原文' }
const sources = { cache: '命中缓存', shared: '复用本次生成', generated: '已生成', empty: '无匹配事实' }
const sections = [
  ['actions', '行动项', CircleCheck],
  ['dependencies', '协作依赖', Layers],
  ['decisions', '决定与共同节点', Flag],
] as const

function Evidence({ fact, number }: { fact: Fact; number: number }) {
  const [open, setOpen] = useState(false)
  return <>
    <button className={s.cite} aria-label={'查看原文引用 ' + number} aria-expanded={open}
      onClick={() => setOpen(!open)}>{number}</button>
    {open && <span className={s.quote}>“{fact.source}”</span>}
  </>
}

function SummaryView({ summary, facts, allFacts }: { summary: Summary; facts: Fact[]; allFacts: Fact[] }) {
  if (sections.every(([key]) => !summary[key].length)) {
    return <p className={s.notice}>当前视角没有需要跟进的事项。</p>
  }
  const evidence = new Map(facts.map(f => [f.id, f]))
  const numbers = new Map(allFacts.map((f, i) => [f.id, i + 1]))
  return sections.map(([key, title, Icon]) => summary[key].length > 0 &&
    <section key={key} className={s.section}>
      <h2><Icon size={17} />{title}</h2>
      {summary[key].map((item, index) => <p key={index}>
        {item.text}
        {item.factIds.map(id => {
          const fact = evidence.get(id)
          const number = numbers.get(id)
          return fact && number && <Evidence key={id} fact={fact} number={number} />
        })}
      </p>)}
    </section>)
}

interface Props {
  meeting: Meeting
  onEdit(): void
  reload(): void
  generate: boolean
  extractionTrace?: string
  extractionError?: string
}

export function Detail({ meeting, onEdit, reload, generate, extractionTrace, extractionError }: Props) {
  const navigate = useNavigate()
  const client = useQueryClient()
  const { id, facts } = meeting
  const [role, setRole] = useState<Role>('frontend')
  const [tab, setTab] = useState<keyof typeof tabs>('summary')
  const [requested, setRequested] = useState(generate)
  const setTrace = useWorkspace(state => state.setTrace)
  const openDebug = useWorkspace(state => state.openDebug)
  const extract = useMutation({
    mutationFn: () => api<{ meeting: Meeting; traceId: string }>(`/api/meetings/${id}/extract`, { method: 'POST' }),
    retry: false,
    onSettled() {
      void client.invalidateQueries({ queryKey: ['meetings'] })
      void client.invalidateQueries({ queryKey: ['quota'] })
    },
  })
  const retry = () => extract.mutate(undefined, {
    onSuccess({ traceId }) {
      navigate('/meetings/' + id, { replace: true, state: { project: true, traceId } })
    },
  })

  const showing = tab === 'summary' && requested && !!facts?.length
  const profile = useQuery({
    queryKey: ['profile', role],
    queryFn: ({ signal }) => api<{ revision: number }>('/api/profiles/' + role, { signal }),
    enabled: showing, refetchOnWindowFocus: false,
  })
  const projection = useQuery({
    ...projectionOptions(id, role, meeting.revision, profile.data?.revision ?? 0),
    enabled: showing && profile.isSuccess && !profile.isFetching,
  })
  const result = showing && !profile.isFetching && profile.isSuccess && projection.isSuccess ? projection.data : null
  const error = !facts ? extract.error : showing ? profile.error ?? projection.error : null
  const failedTrace = error instanceof ApiError ? error.traceId : undefined
  const trace = failedTrace ?? result?.traceId ?? (showing ? undefined : extractionTrace)
  const refreshRequired = error instanceof ApiError && error.status === 409

  useEffect(() => {
    setTrace(trace ?? null)
    return () => setTrace(null)
  }, [setTrace, trace])

  useEffect(() => {
    if (projection.dataUpdatedAt || projection.errorUpdatedAt) {
      void client.invalidateQueries({ queryKey: ['quota'] })
    }
  }, [client, projection.dataUpdatedAt, projection.errorUpdatedAt])

  const selectRole = (next: Role) => {
    setRole(next)
    setRequested(true)
    setTab('summary')
  }

  function content() {
    if (tab === 'raw') return <p className={s.raw}>{meeting.rawMinutes}</p>
    if (!facts) return <div className={s.notice}>
      <strong>原文已保存，尚未提取事实</strong>
      {extract.isPending ? '正在提取事实…' : <>
        <span>{error ? errorText(error) : extractionError}</span>
        <button onClick={refreshRequired ? reload : retry}>{refreshRequired ? '加载最新版本' : '重新提取'}</button>
      </>}
    </div>
    if (!facts.length) return <p className={s.notice}>原文中未提取到明确事实，可编辑原文后再试。</p>
    if (tab === 'facts') return facts.map((fact, i) =>
      <section className={s.fact} key={fact.id}>
        <span className={s.meta}>F{i + 1}　{fact.target_roles.map(r => roles[r]).join('、')}</span>
        <p>{fact.text}</p>
        <blockquote>{fact.source}</blockquote>
      </section>)
    if (!requested) return <div className={s.notice}>已提取 {facts.length} 条事实
      <button onClick={() => setRequested(true)}>查看{roles[role]}总结</button>
    </div>
    if (error) return <div role="alert" className={s.notice}>{errorText(error)}
      <button onClick={() => {
        if (refreshRequired) reload()
        else if (profile.error) void profile.refetch()
        else void projection.refetch()
      }}>{refreshRequired ? '加载最新版本' : '重试'}</button>
    </div>
    if (!result) return <p className={s.notice}>正在整理{roles[role]}视角…</p>
    return <SummaryView key={result.traceId} summary={result.summary} facts={result.facts} allFacts={facts} />
  }

  return <>
    <header className={s.row}>
      <h1>{meeting.title}</h1>
      <button onClick={onEdit} disabled={extract.isPending}><Pencil size={15} />编辑</button>
    </header>
    <div className={s.metaRow}>
      <span className={s.meta}>{dateTime(meeting.createdAt)}</span>
      <div className={s.switcher} role="group" aria-label="会议视角">
        {(Object.keys(roles) as Role[]).map(key =>
          <button key={key} aria-pressed={role === key} onClick={() => selectRole(key)}>{roles[key]}</button>)}
      </div>
    </div>
    <div className={s.tabs} role="group" aria-label="会议内容">
      {(Object.keys(tabs) as (keyof typeof tabs)[]).map(key =>
        <button key={key} aria-pressed={tab === key} onClick={() => setTab(key)}>{tabs[key]}</button>)}
    </div>

    <div aria-live="polite" key={tab + role}>{content()}</div>

    <footer className={s.footer}>
      <div className={s.trace}>
        {trace && <button onClick={() => openDebug(trace)}><Activity size={16} />
          {trace === extractionTrace || !facts ? '提取详情' : '生成详情'}
        </button>}
        {result && <span className={s.meta}>{projection.isFetchedAfterMount ? sources[result.source] : '本地缓存'}</span>}
      </div>
      {!!result?.facts.length && <button onClick={() => navigate('/', {
        state: { draft: draftFor(role, result.facts), role, meeting: true },
      })}>在对话中整理<ArrowUpRight size={16} /></button>}
    </footer>
  </>
}

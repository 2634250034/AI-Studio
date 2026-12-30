import { useLayoutEffect, useRef, useState } from 'react'
import { gsap } from 'gsap'
import { useQuery } from '@tanstack/react-query'
import { Activity, X } from 'lucide-react'
import type { Trace } from '@studio/shared'
import { api, ApiError } from '../../api'
import { LoadingState } from '../../components/LoadingState'
import { inspect } from './inspect'
import { Requests, statuses, Timeline, Usage } from './TraceDetails'
import css from './panel.module.scss'

const tabs = ['时间线', '请求', '用量'] as const
const roles = { frontend: '前端', ui: '设计', backend: '后端' }

interface Props {
  traceId: string | null
  onClose?: () => void
}

export function DebugPanel(props: Props) {
  const drawer = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return
    const tween = gsap.from(drawer.current, {
      x: 24, opacity: 0, duration: 0.26, ease: 'power2.out', clearProps: 'transform,opacity'
    })
    return () => { tween.revert() }
  }, [])
  return <div className={css.drawer} ref={drawer}><Inspector key={props.traceId} {...props} /></div>
}

function Inspector({ traceId, onClose }: Props) {
  const [linked, setLinked] = useState<string>()
  const [tab, setTab] = useState<typeof tabs[number]>('时间线')
  const [request, setRequest] = useState<string>()
  const id = linked ?? traceId
  const query = useQuery({
    queryKey: ['trace', id],
    enabled: Boolean(id),
    queryFn: ({ signal }) => api<Trace>('/api/traces/' + encodeURIComponent(id!), { signal }),
    refetchInterval: q => q.state.data?.status === 'running' && !q.state.error ? 800 : false,
    retry: false,
    gcTime: 0
  })
  const trace = query.data
  const model = trace && inspect(trace)
  const meta = model?.root?.data
  const title = meta?.task === 'project' ? '角色总结' : meta?.task === 'extract' ? '事实抽取' : '对话回复'
  const shared = meta?.sharedTraceId
  function switchTrace(next?: string) {
    setLinked(next)
    setTab('时间线')
    setRequest(undefined)
  }
  return <section className={css.panel} aria-label="运行详情">
    <div className={css.row}>
      <h2>{onClose ? 'Debug' : 'Trace'}</h2>
      <span role="status">{trace && statuses[trace.status]}</span>
      {onClose && <button className={css.close} aria-label="关闭运行详情" onClick={onClose}><X size={17} /></button>}
    </div>
    {!id ? <div className={css.empty}>
      <Activity size={23} />
      <p>尚未选择运行记录</p>
      <span>从回复或会议总结打开详情。</span>
    </div> : <>
      <div className={css.tabs} role="group" aria-label="查看内容">
        {tabs.map(name => <button key={name} aria-pressed={name === tab}
          onClick={() => setTab(name)}>{name}</button>)}
      </div>
      <div className={css.body} key={id + tab}>
        {linked && <button className={css.link} onClick={() => switchTrace()}>返回本轮记录</button>}
        {query.isPending && <LoadingState variant="section" rows={3} label="正在读取运行记录" />}
        {query.isError && <div role="alert">
          {query.error instanceof ApiError && query.error.status === 404 ? '找不到该运行记录。' : '无法更新运行记录。'}
          <button className={css.link} onClick={() => void query.refetch()}>重试</button>
        </div>}
        {trace && model && <>
          <p className={css.caption}>{meta ? title : '本轮运行'}{meta?.role && ' · ' + roles[meta.role]}</p>
          {model.root?.omitted === 'disabled' && <p>详细追踪已关闭，仅保留状态和耗时。</p>}
          {meta?.result === 'cache' && <p>命中已保存的总结，本次未调用模型。</p>}
          {meta?.result === 'empty' && <p>当前视角无匹配事实，本次未调用模型。</p>}
          {shared && <p>已复用并发请求的结果。<button className={css.link}
            onClick={() => switchTrace(shared)}>查看原始生成</button></p>}
          {tab === '时间线' && <Timeline trace={trace} model={model} showRequest={next => {
            setRequest(next)
            setTab('请求')
          }} />}
          {tab === '请求' && <Requests prompts={model.prompts} selected={request} onSelect={setRequest} />}
          {tab === '用量' && <Usage model={model} />}
        </>}
      </div>
    </>}
  </section>
}

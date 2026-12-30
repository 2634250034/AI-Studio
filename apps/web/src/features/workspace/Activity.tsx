import { useQuery } from '@tanstack/react-query'
import { Activity as Pulse, Plug, ShieldCheck, Sparkles } from 'lucide-react'
import type { Span, Trace } from '@studio/shared'
import { api } from '../../api'
import { LoadingState } from '../../components/LoadingState'
import { toolNames } from '../chat/execution'
import { Review } from '../chat/ExecutionSteps'
import type { Execution } from '../chat/execution'
import s from './pages.module.scss'

type ActionSpan = Extract<Span, { kind: 'SkillActivation' | 'ToolCall' }>
export function actions(trace: Trace) {
  return trace.spans.filter((item): item is ActionSpan =>
    item.kind === 'SkillActivation' || item.kind === 'ToolCall')
}
function stamp(ms: number) {
  return new Date(ms).toLocaleTimeString('zh-CN', { hour12: false })
}
function Event({ span }: { span: ActionSpan }) {
  const skill = span.kind === 'SkillActivation'
  const Icon = skill ? Sparkles : Plug
  const status = { running: '进行中', succeeded: '已完成', failed: '失败', cancelled: '已取消' }
  const decision = !skill && span.data?.decision
  const kind = skill ? 'Skill' : span.data?.source ? toolNames[span.data.source] : '工具'
  const label = decision === 'rejected' ? '未执行' : status[span.status]
  return <li>
    <div className={s.action}>
      <time>{stamp(span.startedAtMs)}</time><Icon size={17} />
      <strong>{kind} · {span.data?.name ?? '未记录详情'}</strong><span>{label}</span>
    </div>
    {!skill && span.data?.review && <p className={s.review}>
      <ShieldCheck size={15} />
      {span.data.review === 'auto' ? '自动审核' : decision === 'approved' ? '人工审核 · 已允许本次'
        : decision === 'rejected' ? '人工审核 · 已拒绝' : span.status === 'running' ? '等待人工审核' : '人工审核 · 未批准'}
    </p>}
    {span.data ? <details>
      <summary>{skill ? '查看注入内容' : '查看参数与结果'}</summary>
      <pre>{skill ? span.data.injectedContent : JSON.stringify({
        parameters: span.data.arguments, result: span.data.rawResult,
        error: span.status === 'failed' || span.status === 'cancelled' ? span.code : undefined
      }, null, 2)}</pre>
    </details> : <p className={s.review}>未保留详细记录</p>}
  </li>
}

export function Activity({ id, execution }: { id: string; execution?: Execution }) {
  const query = useQuery({
    queryKey: ['trace', id], queryFn: ({ signal }) => api<Trace>('/api/traces/' + encodeURIComponent(id), { signal }),
    retry: false, refetchInterval: q => q.state.data?.status === 'running' ? 800 : false
  })
  if (query.isError) return <p role="alert" className={s.empty}>行为记录不可用</p>
  const items = query.data ? actions(query.data) : []
  const pending = execution?.review
  return <div className={s.timeline}>
    {pending && <Review key={pending.requestId} request={pending} />}
    {query.isPending ? <LoadingState variant="section" rows={3} label="正在读取行为" /> : items.length
      ? <ol>{items.map(span => <Event key={span.spanId} span={span} />)}</ol>
      : <div className={s.empty}><Pulse size={25} />
        {query.data?.status === 'running' ? '等待技能或工具调用…' : '本轮未触发技能、工具或审核'}
      </div>}
  </div>
}

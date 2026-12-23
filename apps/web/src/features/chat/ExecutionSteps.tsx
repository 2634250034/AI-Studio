import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Brain, Check, ChevronRight, Cpu, Plug, ShieldCheck, Sparkles, X } from 'lucide-react'
import { ModelIcon } from '../../components/ModelIcon'
import { modelBrand, type Trace } from '@studio/shared'
import { api } from '../../api'
import { toolNames, traceExecution, type Execution, type PendingReview } from './execution'
import s from './steps.module.scss'

const icons = { model: Cpu, summary: Brain, skill: Sparkles, tool: Plug, review: ShieldCheck }

export function useTraceSteps(traceId?: string, enabled = true) {
  return useQuery({
    queryKey: ['trace', traceId],
    enabled: enabled && !!traceId,
    queryFn: ({ signal }) => api<Trace>('/api/traces/' + encodeURIComponent(traceId!), { signal }),
    select: traceExecution,
    staleTime: 10_000,
    refetchInterval: query => query.state.data?.status === 'running' ? 1200 : false
  })
}

export function Review({ request }: { request: PendingReview }) {
  const [state, setState] = useState<'ready' | 'sending' | 'error'>('ready')
  async function decide(approved: boolean) {
    if (state === 'sending') return
    setState('sending')
    try {
      const result = await api<{ ok: boolean }>(
        '/api/traces/' + encodeURIComponent(request.traceId) + '/reviews/' + encodeURIComponent(request.requestId),
        { method: 'POST', body: { approved } }
      )
      if (!result.ok) setState('error')
    } catch { setState('error') }
  }

  return <section className={s.review} aria-label="审核工具调用">
    <strong><ShieldCheck size={16} />等待人工审核</strong>
    <p>{toolNames[request.source]} · {request.name}</p>
    <pre>{JSON.stringify(request.arguments, null, 2)}</pre>
    {state === 'error' && <p role="alert">请求已过期或提交失败，请查看本轮详情。</p>}
    <div>
      <button disabled={state === 'sending'} onClick={() => decide(false)}><X size={14} />拒绝</button>
      <button disabled={state === 'sending'} onClick={() => decide(true)}><Check size={14} />仅允许本次</button>
    </div>
  </section>
}

export function ExecutionSteps({ traceId, live }: { traceId?: string; live?: Execution }) {
  const [open, setOpen] = useState(!!live)
  const history = useTraceSteps(traceId, open && !live)
  const info = live ?? history.data
  if (!traceId && !live) return null
  const tools = [...new Set(info?.steps.filter(t => t.kind === 'tool' || t.kind === 'skill').map(t => t.text))]
  return <div className={s.steps}>
    <button aria-expanded={open} className={s.toggle} onClick={() => setOpen(!open)}>
      <ChevronRight size={14} />执行过程
      {!open && tools.length > 0 && <span>{tools.join('、')}</span>}
    </button>
    {open && (
      info?.steps.length ? <ol>
        {info.steps.map((step, index) => {
          const Icon = icons[step.kind]
          const brand = step.kind === 'model' ? modelBrand(step.text) : undefined
          return <li key={index} data-error={step.failed}>
            {brand ? <ModelIcon brand={brand} size={14} /> : <Icon size={14} />}<span>{step.text}</span>
            {step.detail && <span className={step.kind === 'summary' ? s.summary : s.detail}>{step.detail}</span>}
          </li>
        })}
      </ol> : <p>{history.isError ? '暂时无法读取执行记录' : live ? '准备上下文…' : history.isPending ? '读取中…' : '暂无执行记录'}</p>
    )}
    {live?.review && <Review key={live.review.requestId} request={live.review} />}
  </div>
}

import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Terminal, Layers, Brain, Check, ChevronRight, Cpu, Plug, ShieldCheck, Sparkles, X } from 'lucide-react'
import { ModelIcon } from '../../components/ModelIcon'
import { modelBrand, type Trace } from '@studio/shared'
import { api } from '../../api'
import { toolNames, traceExecution, type Execution, type PendingReview } from './execution'
import { time } from '../debug/inspect'
import s from './steps.module.scss'

const icons = { context: Layers, model: Cpu, summary: Brain, skill: Sparkles, tool: Plug, review: ShieldCheck }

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

function ReviewArguments({ request }: { request: PendingReview }) {
  const args = request.arguments
  if (request.source === 'builtin' && args && typeof args === 'object' && !Array.isArray(args) &&
      typeof args.path === 'string') {
    const path = <bdi dir="ltr">{args.path}</bdi>
    if (request.name === 'apply_patch' && typeof args.oldText === 'string' && typeof args.newText === 'string') {
      return <>
        <p>替换文件内容 · {path}</p>
        <small>原文</small><pre>{args.oldText}</pre>
        <small>替换为</small><pre>{args.newText || '（删除这段内容）'}</pre>
      </>
    }
    if (request.name === 'create_file' && typeof args.text === 'string') {
      return <><p>新建文件 · {path}</p><pre>{args.text || '（空文件）'}</pre></>
    }
    if (request.name === 'delete_file') {
      return <p role="alert">将从项目中删除 {path}。确认后立即生效。</p>
    }
  }
  return <pre>{JSON.stringify(request.arguments, null, 2)}</pre>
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
    <ReviewArguments request={request} />
    {state === 'error' && <p role="alert">请求已过期或提交失败，请查看本轮详情。</p>}
    <div>
      <button disabled={state === 'sending'} onClick={() => decide(false)}><X size={14} />拒绝</button>
      <button disabled={state === 'sending'} onClick={() => decide(true)}><Check size={14} />仅允许本次</button>
    </div>
  </section>
}

type Output = { running: boolean; passed: boolean | null; exitCode: number | null; stdout: string; stderr: string; truncated: boolean; reason?: string }

function TerminalDetails({ id, command }: { id: string; command: string }) {
  const [open, setOpen] = useState(false)
  const [error, setError] = useState(false)
  const path = '/api/terminals/' + encodeURIComponent(id)
  const { data, isError, refetch } = useQuery({
    queryKey: ['terminal', id], enabled: open, retry: 1,
    queryFn: ({ signal }) => api<Output>(path, { signal }),
    refetchInterval: q => q.state.data?.running ? 900 : false
  })
  async function stop() {
    try { await api(path + '/stop', { method: 'POST', body: {} }); setError(false); await refetch() }
    catch { setError(true) }
  }
  return <>
    <button type="button" aria-expanded={open} aria-label="查看终端输出" onClick={() => setOpen(!open)}><Terminal size={15} /></button>
    {open && <div className={s.output}>
      <pre>$ {command}</pre>
      {data ? <>
        <pre>{data.truncated && '…（仅显示末尾）\n'}{data.stdout}{data.stderr && '\n' + data.stderr}</pre>
        {data.running ? <button type="button" onClick={stop}>停止命令</button> : data.reason ?? '退出码 ' + data.exitCode}
        {error && <span role="alert">停止失败，请重试</span>}
      </> : isError ? '实时日志已失效，可在 Trace 中查看调用快照。' : '正在读取…'}
    </div>}
  </>
}

function LiveProgress({ live, length }: { live: Execution; length: number }) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 200)
    return () => clearInterval(timer)
  }, [])
  const last = live.steps.at(-1)
  const tool = last?.kind === 'tool'
  const writing = !tool && live.firstDeltaAt != null
  const label = live.review ? '等待审核' : tool ? last.text + ' · ' + last.detail
    : writing ? '正在生成' : live.context ? '等待模型首字' : '准备请求'
  const elapsed = (start = now) => Math.max(0, now - start)
  const streamMs = elapsed(live.firstDeltaAt)
  return <div className={s.live}>
    <span className={s.dot} /><span role="status">{label}{last?.command && <Terminal size={14} aria-hidden />}</span>
    <span>{(elapsed(writing ? live.startedAt : live.stageAt ?? live.startedAt) / 1000).toFixed(1)} 秒</span>
    {writing && live.firstWaitMs != null && <span>等待首字 {time(live.firstWaitMs)}</span>}
    {writing && streamMs >= 500 && length > 0 && <span>约 {Math.round(length * 1000 / streamMs)} 字符/秒</span>}
  </div>
}

export function ExecutionSteps({ traceId, live, latest, length = 0 }: {
  traceId?: string; live?: Execution; latest?: boolean; length?: number
}) {
  const [open, setOpen] = useState(!!live)
  const history = useTraceSteps(traceId, !!(open || latest) && !live)
  const info = live ?? history.data
  if (!traceId && !live) return null
  const tools = [...new Set(info?.steps.filter(t => t.kind === 'tool' || t.kind === 'skill').map(t => t.text))]
  return <div className={s.steps}>
    {live && <LiveProgress live={live} length={length} />}
    <button aria-expanded={open} className={s.toggle} onClick={() => setOpen(!open)}>
      <ChevronRight size={14} />执行过程
      {info?.durationMs != null && <span>共 {time(info.durationMs)}</span>}
      {!live && info?.ttftMs != null && <span>模型首字 {time(info.ttftMs)}</span>}
      {!open && tools.length > 0 && <span>{tools.join('、')}</span>}
      {!open && info?.steps.some(step => step.command) && <Terminal size={14} aria-label="终端命令" />}
    </button>
    {open && (
      info?.steps.length ? <ol>
        {info.steps.map((step, index) => {
          if (step.command) return <li key={index} className={s.command} data-error={step.failed}>
            <code title={step.command}>{step.command}{step.detail === '执行中' && !step.command.endsWith('…') && '…'}</code>
            <span className={s.detail}>{[step.detail, step.durationMs != null && time(step.durationMs)].filter(Boolean).join(' · ')}</span>
            {step.terminalId ? <TerminalDetails id={step.terminalId} command={step.command} /> : <Terminal size={15} aria-label="终端命令" />}
          </li>
          const Icon = icons[step.kind]
          const brand = step.kind === 'model' ? modelBrand(step.text) : undefined
          return <li key={index} data-error={step.failed}>
            {brand ? <ModelIcon brand={brand} size={14} /> : <Icon size={14} />}<span>{step.text}</span>
            {step.kind === 'summary' ? <span className={s.summary}>{step.detail}</span> :
              <span className={s.detail}>{[step.detail, step.durationMs != null && time(step.durationMs)].filter(Boolean).join(' · ')}</span>}
          </li>
        })}
      </ol> : <p>{history.isError ? '暂时无法读取执行记录' : live ? '准备上下文…' : history.isPending ? '读取中…' : '暂无执行记录'}</p>
    )}
    {!live && info && (info.input != null || info.output != null) && <div className={s.stats}>
      {info.input != null && <span>输入 {info.input.toLocaleString()}</span>}
      {info.output != null && <span>输出 {info.output.toLocaleString()} tokens</span>}
      {info.rate != null && <span title="输出 Token 除以模型请求总耗时，包含首字等待">平均 {info.rate.toFixed(1)} tokens/s</span>}
    </div>}
    {live?.review && <Review key={live.review.requestId} request={live.review} />}
  </div>
}

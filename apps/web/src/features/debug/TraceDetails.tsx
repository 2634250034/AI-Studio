import { GlassSelect } from '../../components/GlassSelect'
import { useState, type ReactNode } from 'react'
import { Activity, ChevronRight, Cpu, Layers, Sparkles, Wrench } from 'lucide-react'
import { ModelIcon } from '../../components/ModelIcon'
import { modelBrand, type Json, type Span, type SpanData, type Trace } from '@studio/shared'
import { cost, pretty, time, unavailable, type Inspection } from './inspect'
import css from './panel.module.scss'

export const statuses = { running: '运行中', succeeded: '已完成', failed: '失败', cancelled: '已取消' }
const stages = {
  AgentRun: ['本轮运行', Activity],
  PromptAssembly: ['上下文组装', Layers],
  SkillActivation: ['激活技能', Sparkles],
  ToolCall: ['调用工具', Wrench],
  LLMGeneration: ['模型生成', Cpu]
} as const
const purposes = { main: '主模型', light: '轻量模型', compressor: '历史压缩', judge: '裁判模型' }

function Metric({ label, value }: { label: string; value: number | string | null }) {
  return <div className={css.metric}><span>{label}</span><strong>{value ?? unavailable}</strong></div>
}

function omitted(span: Span) {
  return span.omitted === 'disabled' ? '详细追踪已关闭，仅保留状态和耗时。' : '内容无法安全脱敏，详情已省略。'
}

function Code({ label, text }: { label: string; text: string }) {
  return <><p className={css.caption}>{label}</p><pre>{text}</pre></>
}

function Measures({ data }: { data: SpanData['LLMGeneration'] }) {
  const { usage } = data
  return <>
    <Metric label="首字延迟" value={time(data.ttftMs)} />
    <Metric label="输入 Token" value={usage.inputTokens} />
    <Metric label="输出 Token" value={usage.outputTokens} />
    <Metric label="缓存命中" value={usage.cacheHit == null ? null : usage.cacheHit ? '是' : '否'} />
    <Metric label="缓存读取 Token" value={usage.cachedInputTokens} />
    <Metric label="预估费用" value={cost(usage.estimatedCostUsd)} />
  </>
}

function sourceLink(value: Json | undefined, label?: Json) {
  if (typeof value !== 'string') return null
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.username || url.password) return null
    return <a className={css.link} href={url.href} target="_blank" rel="noopener noreferrer">
      {typeof label === 'string' && label ? label : url.href}
    </a>
  } catch { return null }
}

function WebToolDetails({ name, rawResult }: SpanData['ToolCall']) {
  if (name === 'web_search' && Array.isArray(rawResult)) {
    return <><p className={css.caption}>搜索来源</p><ul>{rawResult.map((item, index) =>
      item && typeof item === 'object' && !Array.isArray(item)
        ? <li key={index}>{sourceLink(item.url, item.title)}</li> : null)}</ul></>
  }
  if (!rawResult || typeof rawResult !== 'object' || Array.isArray(rawResult)) return null
  if (name === 'read_web_page') return <>{sourceLink(rawResult.url, rawResult.title)}</>
  if (name === 'download_asset') return <>
    <p className={css.caption}>素材下载</p>
    {sourceLink(rawResult.source)}
    <Metric label="项目路径" value={typeof rawResult.path === 'string' ? rawResult.path : null} />
    <Metric label="字节数" value={typeof rawResult.bytes === 'number' ? rawResult.bytes : null} />
  </>
  return null
}

function Payload({ span, showRequest }: { span: Span; showRequest: (id: string) => void }) {
  if (!span.data) return <p>{omitted(span)}</p>
  switch (span.kind) {
    case 'AgentRun':
      return <Code label="运行记录" text={JSON.stringify(span.data, null, 2)} />
    case 'PromptAssembly':
      return <button className={css.link} onClick={() => showRequest(span.spanId)}>查看该次请求</button>
    case 'SkillActivation':
      return <Code label="注入正文" text={pretty(span.data.injectedContent)} />
    case 'ToolCall':
      return <>
        <Metric label="调用 ID" value={span.data.callId} />
        <Code label="工具参数" text={JSON.stringify(span.data.arguments, null, 2)} />
        <WebToolDetails {...span.data} />
        <Code label="原始返回" text={JSON.stringify(span.data.rawResult, null, 2)} />
      </>
    case 'LLMGeneration':
      return <>
        <Measures data={span.data} />
        {span.data.reasoningSummary && <Code label="公开推理摘要" text={span.data.reasoningSummary} />}
        <Code label="模型输出" text={JSON.stringify(span.data.rawOutput, null, 2)} />
      </>
  }
}

function Entry({ span, children }: { span: Span; children: ReactNode }) {
  const [open, setOpen] = useState(false)
  const [label, Icon] = stages[span.kind]
  const name = span.kind === 'ToolCall' || span.kind === 'SkillActivation' ? span.data?.name
    : span.kind === 'LLMGeneration' ? span.data?.model : undefined
  const brand = span.kind === 'LLMGeneration' && name ? modelBrand(name) : undefined
  const failed = span.status === 'failed' || span.status === 'cancelled'
  return <details className={css.entry} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>
      {brand ? <ModelIcon brand={brand} size={16} /> : <Icon className={css.icon} aria-hidden="true" />}
      <span>{label}{name && <small>{name}</small>}
        {failed && <small className={css.warning}>{statuses[span.status]}</small>}
      </span>
      <span className={css.duration}>{span.endedAtMs === null ? '运行中' : time(span.endedAtMs - span.startedAtMs)}</span>
      <ChevronRight size={14} aria-hidden="true" className={css.chevron} />
    </summary>
    {open && <div className={css.payload}>
      {failed && !span.omitted && <p className={css.warning}>{span.code}{span.message === span.code ? '' : ' · ' + span.message}</p>}
      {children}
    </div>}
  </details>
}

export function Timeline({ trace, model, showRequest }: {
  trace: Trace; model: Inspection; showRequest: (id: string) => void
}) {
  function tree(parent: string | null): ReactNode {
    const branches = model.children.get(parent)
    if (!branches) return null
    return <ol className={css.track}>{branches.map(span => <li key={span.spanId}>
      <Entry span={span}><Payload span={span} showRequest={showRequest} /></Entry>
      {tree(span.spanId)}
    </li>)}</ol>
  }
  return <>
    <Metric label="总耗时" value={trace.endedAtMs === null ? '运行中' : time(trace.endedAtMs - trace.startedAtMs)} />
    {model.generations.length > 0 && <>
      <Metric label="首字延迟" value={time(model.firstTextMs)} />
      <Metric label="Token 用量" value={model.tokens} />
    </>}
    {tree(null)}
    <p className={css.traceId}>Trace ID · {trace.traceId}</p>
  </>
}

export function Requests({ prompts, selected, onSelect }: {
  prompts: Inspection['prompts']; selected?: string; onSelect: (id: string) => void
}) {
  const [raw, setRaw] = useState(false)
  const prompt = prompts.find(s => s.spanId === selected) ?? prompts[0]
  if (!prompt) return <p>本轮暂无模型请求。</p>
  const body = prompt.data?.requestJson
  return <>
    <label className={css.caption}>请求记录
      <GlassSelect label="请求记录" className={css.requestPicker} value={prompt.spanId} onChange={onSelect}
        options={prompts.map((item, i) => ({
          value: item.spanId, icon: <Layers size={15} />,
          label: (i + 1) + ' · 第 ' + item.step + ' 步 · ' + (item.data
            ? (item.data.stage ?? purposes[item.data.purpose]) + ' · 尝试 ' + item.data.attempt : statuses[item.status])
        }))} />
    </label>
    {!prompt.data ? <p>{omitted(prompt)}</p> : !body ? <p>尚未采集到请求正文。</p> : <>
      <Metric label="模型" value={prompt.data.model} />
      <Metric label="请求 ID" value={prompt.data.requestId} />
      <div className={css.switcher}>
        <span>完整请求 · 已脱敏</span>
        <button className={css.link} onClick={() => setRaw(!raw)}>{raw ? '格式化' : '查看原文'}</button>
      </div>
      <pre>{raw ? body : pretty(body)}</pre>
    </>}
  </>
}

export function Usage({ model }: { model: Inspection }) {
  if (!model.generations.length) return <p>本轮暂无模型调用。</p>
  return <>
    <Metric label="输入 Token" value={model.input} />
    <Metric label="输出 Token" value={model.output} />
    <Metric label="合计 Token" value={model.tokens} />
    <Metric label="缓存读取 Token" value={model.cached} />
    <Metric label="预估费用" value={cost(model.cost)} />
    <p className={css.caption}>模型调用 · {model.generations.length} 次</p>
    {model.generations.map(span => <Entry key={span.spanId} span={span}>
      {span.data ? <>
        <Metric label={span.data.stage ?? purposes[span.data.purpose]} value={'第 ' + span.step + ' 步 · 尝试 ' + span.data.attempt} />
        <Measures data={span.data} />
      </> : <p>{omitted(span)}</p>}
    </Entry>)}
  </>
}

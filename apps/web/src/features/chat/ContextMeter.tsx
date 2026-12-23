import * as Menu from '@radix-ui/react-dropdown-menu'
import { useEffect, useRef, useState } from 'react'
import type { WorkspaceInfo } from '@studio/shared'
import type { Execution } from './execution'
import styles from './chat.module.scss'

interface Props {
  model?: WorkspaceInfo['modelOptions'][number]
  context?: Execution['context']
  draft: string
  reply: string
}

function useCounts(draft: string, reply: string) {
  const worker = useRef<Worker | null>(null)
  const [counts, setCounts] = useState({ draft: 0, reply: 0 })
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    const instance = new Worker(new URL('./tokens.worker.ts', import.meta.url), { type: 'module' })
    instance.onerror = () => setFailed(true)
    worker.current = instance
    return () => instance.terminate()
  }, [])
  useEffect(() => {
    const instance = worker.current!
    instance.onmessage = ({ data }) => setCounts(data)
    instance.postMessage({ draft, reply })
  }, [draft, reply])
  return { draft: draft ? counts.draft : 0, reply: reply ? counts.reply : 0, failed }
}

export function contextReading({ model, context }: Pick<Props, 'model' | 'context'>, draft: number, reply: number) {
  const limit = model?.windowTokens ?? 0
  const input = context?.inputTokens ?? context?.used ?? 0
  const source = !context ? '仅估算草稿，发送后计入系统提示和工具'
    : context.model && context.model !== model?.name ? '沿用上一模型的输入量估算，发送后重新校准'
    : context.inputTokens != null ? '最近请求的输入量由模型接口返回' : '最近请求的输入量为估算值'
  return { used: input + draft + reply, input, limit, source }
}

export function ContextMeter({ model, context, draft, reply }: Props) {
  const counts = useCounts(draft, reply)
  const { used, input, limit, source } = contextReading({ model, context }, counts.draft, counts.reply)
  const percentage = limit ? 100 * used / limit : 0
  const high = model?.compressionAt ? used >= model.compressionAt : percentage >= 85
  const value = !limit || counts.failed ? '未知' : percentage > 0 && percentage < 0.01 ? '<0.01%'
    : Number(percentage.toFixed(percentage < 1 ? 2 : 1)) + '%'
  const quantity = (counts.failed ? '—' : '≈ ' + used.toLocaleString()) + ' / ' + (limit ? limit.toLocaleString() : '—') + ' tokens'
  return <Menu.Root>
    <Menu.Trigger type="button" className={styles.meter} data-high={high}
      title={source + ' · ' + quantity} aria-label={'上下文使用情况 · ' + value + ' · ' + quantity}>
      <svg width="17" height="17" viewBox="0 0 20 20" aria-hidden="true">
        <circle cx="10" cy="10" r="7.5" fill="none" stroke="currentColor" strokeWidth="2.4" opacity=".22" />
        <circle cx="10" cy="10" r="7.5" fill="none" pathLength={100} transform="rotate(-90 10 10)"
          stroke="currentColor" strokeWidth="2.4" strokeDasharray={Math.min(100, percentage) + ' 100'} />
      </svg>
      <span>上下文 </span>{value}
    </Menu.Trigger>
    <Menu.Portal>
      <Menu.Content align="end" side="top" sideOffset={9} collisionPadding={10} className={styles.roles}>
        <Menu.Label className={styles.menuLabel}>上下文使用情况</Menu.Label>
        <Menu.Label className={styles.quantity}>{quantity}</Menu.Label>
        <Menu.Label className={styles.hint}>{counts.failed ? '本地分词器加载失败，请刷新页面。' : source}</Menu.Label>
        {context && <Menu.Label className={styles.hint}>最近输入 {input.toLocaleString()}</Menu.Label>}
        {!counts.failed && <Menu.Label className={styles.hint}>
          本地估算 · 回复 {counts.reply.toLocaleString()} · 草稿 {counts.draft.toLocaleString()}
        </Menu.Label>}
        {model?.inputBudget && <Menu.Label className={styles.hint}>
          可用输入 {model.inputBudget.toLocaleString()} · 自动压缩 {model.compressionAt?.toLocaleString()}
        </Menu.Label>}
      </Menu.Content>
    </Menu.Portal>
  </Menu.Root>
}

import * as Menu from '@radix-ui/react-dropdown-menu'
import styles from './chat.module.scss'

export interface ContextReading {
  used: number
  limit: number
  source: string
}

export function estimateDraft(text: string) {
  return Math.ceil(text.length / 3 + (new TextEncoder().encode(text).length - text.length) / 2)
}

export function ContextMeter({ used, limit, source }: ContextReading) {
  const percentage = limit ? 100 * used / limit : 0
  const high = percentage >= 85
  const value = !limit ? '未知' : percentage > 0 && percentage < 1 ? '<1%' : Math.round(percentage) + '%'
  const quantity = used.toLocaleString() + ' / ' + (limit ? limit.toLocaleString() : '—') + ' tokens'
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
        <Menu.Label className={styles.hint}>{source}。实际用量以模型返回为准。</Menu.Label>
      </Menu.Content>
    </Menu.Portal>
  </Menu.Root>
}

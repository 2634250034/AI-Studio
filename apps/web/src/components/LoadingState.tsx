import s from './loadingState.module.scss'

export interface LoadingStateProps {
  /** Short label shown alongside or beneath the spinner. */
  label?: string
  /**
   * Visual layout:
   * - `page`: centered inside a full route / workspace pane
   * - `section`: compact centered loader or soft skeleton block inside a panel
   * - `inline`: single-line horizontal spinner + label for sidebars & dialogs
   */
  variant?: 'page' | 'section' | 'inline'
  /** Optional shimmer skeleton row count (for list/content sections). */
  rows?: number
  className?: string
  /** Set true to skip the 120ms anti-flicker delay (e.g. inside Suspense fallbacks). */
  immediate?: boolean
}

export function Spinner({ size = 18 }: { size?: number }) {
  return <span
    className={s.spinner}
    style={{ width: size, height: size }}
    aria-hidden="true"
  />
}

export function LoadingState({
  label = '加载中',
  variant = 'page',
  rows,
  className,
  immediate = false
}: LoadingStateProps) {
  const cls = [s.root, s[variant], immediate ? s.immediate : '', className ?? ''].filter(Boolean).join(' ')
  if (rows && rows > 0) {
    return <div className={cls + ' ' + s.withSkeleton} role="status" aria-live="polite" aria-busy="true">
      <div className={s.skeleton} aria-hidden="true">
        {Array.from({ length: rows }, (_, i) => (
          <div key={i} className={s.skeletonRow}>
            <span className={s.skeletonDot} />
            <span className={s.skeletonBars}>
              <i style={{ width: `${i % 2 === 0 ? 52 : 38}%` }} />
              <i style={{ width: `${i % 3 === 0 ? 78 : 64}%` }} />
            </span>
          </div>
        ))}
      </div>
      <span className={s.sr}>{label}</span>
    </div>
  }
  return <div className={cls} role="status" aria-live="polite" aria-busy="true">
    <span className={s.orbWrap} aria-hidden="true">
      {variant === 'page' && <span className={s.halo} />}
      <Spinner size={variant === 'page' ? 28 : variant === 'section' ? 20 : 14} />
    </span>
    {label && <span className={s.label}>{label}</span>}
  </div>
}

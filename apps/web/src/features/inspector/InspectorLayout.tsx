import { lazy, Suspense, useCallback, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import type { FileChange } from '@studio/shared'
import { OpenChanges, openTabs, type Tabs } from './tabs'
import { LoadingState } from '../../components/LoadingState'
import s from './inspector.module.scss'

const Panel = lazy(() => import('./Panel'))

export function InspectorLayout({ projectId, children }: { projectId?: string; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null)
  const [tabs, setTabs] = useState<Tabs>({ items: [] })
  const [full, setFull] = useState(false)
  const [narrow, setNarrow] = useState(false)
  const [width, setWidth] = useState(52)
  const open = useCallback((traceId: string, changes: FileChange[]) => {
    setTabs(state => openTabs(state, traceId, changes))
  }, [])
  useLayoutEffect(() => {
    const node = box.current!
    const observer = new ResizeObserver(() => setNarrow(node.clientWidth < 800))
    observer.observe(node)
    setNarrow(node.clientWidth < 800)
    return () => observer.disconnect()
  }, [])
  useLayoutEffect(() => {
    box.current?.style.setProperty('--inspector-width', width + '%')
  }, [width])
  function close() {
    setFull(false)
    setTabs({ items: [] })
  }
  const resize = (value: number) => setWidth(Math.max(33, Math.min(74, Math.round(value))))
  const overlay = narrow || full
  const panel = tabs.selected && projectId ? <Suspense fallback={<LoadingState variant="section" label="加载变更" />}>
    <Panel tabs={tabs} setTabs={setTabs} projectId={projectId} onClose={close} full={full}
      onExpand={narrow ? undefined : () => setFull(!full)} />
  </Suspense> : null
  return <div className={s.layout} ref={box} data-split={!!panel && !overlay}>
    <OpenChanges.Provider value={projectId ? open : null}>{children}</OpenChanges.Provider>
    {panel && (overlay ? <Dialog.Root open onOpenChange={value => { if (!value) close() }}>
      <Dialog.Portal>
        <Dialog.Overlay className={s.shade} />
        <Dialog.Content className={s.full} aria-describedby={undefined}>
          <Dialog.Title className={s.sr}>文件变更</Dialog.Title>
          {panel}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root> : <>
      <div className={s.divider} role="separator" tabIndex={0} aria-label="调整代码面板宽度"
        aria-orientation="vertical" aria-valuemin={33} aria-valuemax={74} aria-valuenow={width}
        onPointerDown={event => event.currentTarget.setPointerCapture(event.pointerId)}
        onPointerMove={event => {
          if (!event.currentTarget.hasPointerCapture(event.pointerId)) return
          const rect = box.current!.getBoundingClientRect()
          resize((rect.right - event.clientX) * 100 / rect.width)
        }}
        onKeyDown={event => {
          if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
            event.preventDefault()
            resize(width + (event.key === 'ArrowLeft' ? 3 : -3))
          }
        }} />
      <aside className={s.side} aria-label="文件变更">{panel}</aside>
    </>)}
  </div>
}

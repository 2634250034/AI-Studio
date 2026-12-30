import { lazy, Suspense, useLayoutEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ArrowDown, ArrowUp, Check, Copy, FileCode2, Maximize2, Minimize2, WrapText, X } from 'lucide-react'
import { ChangeDetail } from '@studio/shared'
import { api, ApiError } from '../../api'
import { LoadingState } from '../../components/LoadingState'
import { closeTab, lineFor, type Tab, type Tabs, type View } from './tabs'
import { content, fileUrl } from '../files/source'
import s from './inspector.module.scss'

const CodeSurface = lazy(() => import('./CodeSurface'))
const views = { diff: '差异', before: '修改前', after: '修改后', current: '当前文件' } as const

interface Props {
  projectId: string
  tabs: Tabs
  setTabs: Dispatch<SetStateAction<Tabs>>
  full: boolean
  onClose(): void
  onExpand?: () => void
}

function CopyCode({ text }: { text: string }) {
  const [status, setStatus] = useState('复制代码')
  return <button aria-label={status} title={status} onBlur={() => setStatus('复制代码')} onClick={async () => {
    try {
      await navigator.clipboard.writeText(text)
      setStatus('已复制')
    } catch { setStatus('请手动复制') }
  }}>
    {status === '已复制' ? <Check size={15} /> : <Copy size={15} />}
    {status === '请手动复制' && status}
  </button>
}

function Contents({ projectId, tab, update }: {
  projectId: string; tab: Tab; update(value: Partial<Pick<Tab, 'view' | 'hunk'>>): void
}) {
  const { traceId, change, view, hunk } = tab
  const [wrap, setWrap] = useState(false)
  const snapshot = useQuery({
    queryKey: ['change', traceId, change.id],
    queryFn: async ({ signal }) => ChangeDetail.parse(await api('/api/traces/' + traceId + '/files/' + change.id, { signal })),
    retry: false, gcTime: 0
  })
  const current = useQuery({
    queryKey: ['files', projectId, 'content', change.path],
    queryFn: async ({ signal }) => content.parse(await api(fileUrl(projectId, change.path), { signal })),
    enabled: view === 'current', retry: false
  })
  const file = snapshot.data
  const disk = view === 'current'
  const lines = file?.lines ?? []
  const line = lineFor(view, hunk, lines)
  const text = disk ? (current.data?.kind === 'text' ? current.data.text : undefined)
    : view === 'before' ? file?.before : view === 'after' ? file?.after : file?.after ?? file?.before
  const query = disk ? current : snapshot
  const error = query.error instanceof ApiError && query.error.status === 404
    ? '找不到此文件或已无法访问。' : '读取失败，请检查项目权限。'
  const deleted = change.kind === 'delete'
  return <>
    <div className={s.toolbar}>
      <div className={s.modes} role="group" aria-label="查看版本">
        {(Object.keys(views) as View[]).map(key => <button key={key} aria-pressed={key === view}
          disabled={(key === 'before' && change.kind === 'create') || (key === 'after' && deleted)}
          onClick={() => update({ view: key })}>{views[key]}</button>)}
      </div>
      <div className={s.controls}>
        <button aria-pressed={wrap} title="自动换行" aria-label="自动换行" onClick={() => setWrap(!wrap)}><WrapText size={16} /></button>
        {text != null && <CopyCode key={view} text={text} />}
      </div>
    </div>
    <div className={s.location}>
      <bdi dir="ltr" title={change.path}>{change.path}</bdi>
      {!disk && lines.length > 0 && <div className={s.controls}>
        <button aria-label="上一处修改" title="上一处修改" disabled={hunk === 0} onClick={() => update({ hunk: hunk - 1 })}><ArrowUp size={14} /></button>
        <span>{hunk + 1} / {lines.length}</span>
        <button aria-label="下一处修改" title="下一处修改" disabled={hunk + 1 >= lines.length} onClick={() => update({ hunk: hunk + 1 })}><ArrowDown size={14} /></button>
      </div>}
    </div>
    {query.isError ? <div className={s.message} role="alert">{error}<button onClick={() => void query.refetch()}>重试</button></div>
      : query.isPending ? <LoadingState variant="section" label="读取文件" />
      : text == null ? <p className={s.message}>当前文件已受保护、超过大小限制或无法作为文本读取。</p>
      : <Suspense fallback={<LoadingState variant="section" label="加载代码查看器" />}>
        <CodeSurface path={change.path} line={line} wrap={wrap}
          original={view === 'diff' ? file?.before ?? '' : undefined}
          text={view === 'diff' && deleted ? '' : text} />
      </Suspense>}
    <footer className={s.footer}>
      <span>{disk ? '磁盘当前版本' : '历史快照'} · 只读</span>
      {disk ? <button onClick={() => void current.refetch()}>刷新文件</button> : <>
        <span>{new Date(change.createdAt).toLocaleTimeString('zh-CN', { hour12: false })}</span>
        <span className={s.add}>+{change.added}</span><span className={s.remove}>−{change.removed}</span>
      </>}
    </footer>
  </>
}

export default function Panel({ projectId, tabs, setTabs, full, onClose, onExpand }: Props) {
  const active = tabs.items.find(item => item.change.id === tabs.selected)!
  const selected = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    selected.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [tabs.selected])
  function update(value: Partial<Pick<Tab, 'view' | 'hunk'>>) {
    setTabs(state => ({ ...state, items: state.items.map(item => item === active ? { ...item, ...value } : item) }))
  }
  return <div className={s.panel}>
    <header className={s.bar}>
      <div className={s.tabs} aria-label="已打开的变更">
        {tabs.items.map(({ change }, index) => {
          const chosen = tabs.selected === change.id
          const label = change.path.split('/').at(-1)
          const duplicate = tabs.items.some(item => item.change.id !== change.id && item.change.path.split('/').at(-1) === label)
          return <div key={change.id} className={s.tab} data-current={chosen}>
            <button ref={chosen ? selected : undefined} aria-pressed={chosen} title={change.path}
              onClick={() => setTabs({ ...tabs, selected: change.id })}>
              <FileCode2 size={14} /><bdi dir="ltr">{label}</bdi>{duplicate && ' · ' + (index + 1)}
            </button>
            <button aria-label={'关闭 ' + change.path} onClick={() => {
              if (tabs.items.length === 1) onClose()
              else setTabs(state => closeTab(state, change.id))
            }}><X size={13} /></button>
          </div>
        })}
      </div>
      <div className={s.controls}>
        {onExpand && <button aria-label={full ? '退出全屏' : '全屏查看'} onClick={onExpand}>
          {full ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
        </button>}
        <button aria-label="关闭代码面板" onClick={onClose}><X size={17} /></button>
      </div>
    </header>
    <Contents key={active.change.id} tab={active} projectId={projectId} update={update} />
  </div>
}

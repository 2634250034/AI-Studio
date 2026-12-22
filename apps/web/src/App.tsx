import { Suspense, lazy, useEffect, useRef, useState } from 'react'
import { Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom'
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query'
import * as Dialog from '@radix-ui/react-dialog'
import { CalendarDays, Monitor, Moon, PanelLeft, PanelRight, Settings2, SquarePen, Sun } from 'lucide-react'
import type { ConversationList } from '@studio/shared'
import { api } from './api'
import { useWorkspace } from './workspace'
import { Chat } from './features/chat'
import { Library, Resources, useProjects } from './components/Library'
import { ProfileDialog } from './components/ProfileDialog'
import styles from './App.module.scss'

const Meetings = lazy(() => import('./features/meetings').then(m => ({ default: m.Meetings })))
const DebugPanel = lazy(() => import('./features/debug').then(m => ({ default: m.DebugPanel })))

function ThemePicker() {
  const [theme, setTheme] = useState(() => document.documentElement.dataset.theme || 'light')
  const options = [['light', '浅色', Sun], ['dark', '深色', Moon], ['system', '跟随系统', Monitor]] as const
  function select(value: string) {
    setTheme(value)
    document.documentElement.dataset.theme = value
    try { localStorage.setItem('studio.theme', value) } catch { /* Session-only preference. */ }
  }
  return <div role="group" aria-label="外观" className={styles.themes}>
    {options.map(([id, name, Icon]) => <button key={id} aria-pressed={theme === id}
      aria-label={name} title={name} onClick={() => select(id)}><Icon size={16} /></button>)}
  </div>
}

interface NavProps {
  dismiss(): void
  collapse(): void
  editProfile(): void
}

function Sidebar({ dismiss, collapse, editProfile }: NavProps) {
  const navigate = useNavigate()
  const { pathname } = useLocation()
  const projects = useProjects()
  const history = useInfiniteQuery({
    queryKey: ['conversations'], initialPageParam: 0,
    queryFn: ({ pageParam, signal }) => api<ConversationList>('/api/conversations?offset=' + pageParam, { signal }),
    getNextPageParam: page => page.nextOffset
  })
  const rows = history.data?.pages.flatMap(p => p.items) ?? []
  function go(path: string) {
    dismiss()
    if (pathname !== path) useWorkspace.getState().setTrace(null)
    navigate(path, { state: path === '/' ? { reset: true } : null })
  }
  return <nav className={styles.rail} aria-label="工作区">
    <header><img src="/orb.svg" alt="" width="30" height="30" />AI Studio
      <button onClick={collapse} aria-label="收起导航" className={styles.icon}><PanelLeft size={17} /></button>
    </header>
    <button aria-current={pathname === '/' ? 'page' : undefined} onClick={() => go('/')}><SquarePen size={17} />新对话</button>
    <button aria-current={pathname.startsWith('/meetings') ? 'page' : undefined}
      onClick={() => go('/meetings')}><CalendarDays size={17} />会议</button>
    <Resources dismiss={dismiss} />
    <h2>最近对话</h2>
    <div className={styles.history}>
      {rows.map(row => <button key={row.id} title={row.title}
        aria-current={pathname === '/chat/' + row.id ? 'page' : undefined}
        onClick={() => go('/chat/' + row.id)}>{row.title}
        <small>{row.mode === 'legacy' ? '待归档' : row.mode === 'workflow' ? 'Workflow'
          : projects.data?.find(p => p.id === row.projectId)?.name ?? '项目'}</small>
      </button>)}
      {history.isError ? <button onClick={() => history.refetch()}>加载失败，点击重试</button>
        : history.isPending ? <span>加载中…</span>
        : !rows.length ? <span>暂无对话</span> : null}
      {history.hasNextPage && <button onClick={() => history.fetchNextPage()}
        disabled={history.isFetchingNextPage}>加载更多</button>}
    </div>
    <button className={styles.account} aria-label="个人工作区，编辑角色画像" onClick={editProfile}>
      <span>我</span>个人工作区<Settings2 size={16} />
    </button>
  </nav>
}

function useMedia(query: string) {
  const [matches, setMatches] = useState(() => matchMedia(query).matches)
  useEffect(() => {
    const media = matchMedia(query)
    const change = () => setMatches(media.matches)
    media.addEventListener('change', change)
    change()
    return () => media.removeEventListener('change', change)
  }, [query])
  return matches
}

export function App() {
  const { pathname } = useLocation()
  const narrow = useMedia('(max-width: 760px)')
  const compact = useMedia('(max-width: 1060px)')
  const [folded, setFolded] = useState(false)
  const [navOpen, setNavOpen] = useState(false)
  const [profile, setProfile] = useState(false)
  const { title, traceId, debugOpen, toggleDebug, closeDebug, library } = useWorkspace()
  const menu = useRef<HTMLButtonElement>(null)
  const debug = useRef<HTMLButtonElement>(null)
  const restore = useRef<HTMLElement | null>(null)
  useEffect(() => {
    if (!narrow) setNavOpen(false)
  }, [narrow])
  useEffect(() => {
    if (pathname === '/' || pathname === '/meetings' || pathname === '/meetings/new') closeDebug()
  }, [pathname, closeDebug])
  const showSidebar = !narrow && !folded && !(compact && debugOpen)
  const client = useQueryClient()
  const health = useQuery({ queryKey: ['health'], queryFn: () => api<{ preview: boolean }>('/api/health') })
  useEffect(() => {
    function escape(e: KeyboardEvent) {
      if (e.key === 'Escape' && !e.defaultPrevented && debugOpen && !narrow && !profile && !library) {
        closeDebug()
        debug.current?.focus()
      }
    }
    window.addEventListener('keydown', escape)
    return () => window.removeEventListener('keydown', escape)
  }, [closeDebug, debugOpen, narrow, profile, library])
  useEffect(() => { document.title = (title || '工作台') + ' · AI Studio' }, [title])
  const sidebar = <Sidebar dismiss={() => { setNavOpen(false); closeDebug() }}
    collapse={() => { if (narrow) setNavOpen(false); else setFolded(true) }}
    editProfile={() => { setNavOpen(false); setProfile(true) }} />
  const inspector = <Suspense fallback={<div className={styles.loading}>加载详情…</div>}>
    <DebugPanel traceId={traceId} onClose={() => { closeDebug(); debug.current?.focus() }} />
  </Suspense>
  return <div className={styles.shell}>
    {showSidebar && sidebar}
    <main className={styles.main}>
      <header className={styles.bar}>
        {!showSidebar && <button ref={menu} className={styles.icon} aria-label="展开导航" onClick={() => {
          if (narrow) setNavOpen(true)
          else setFolded(false)
          if (compact) closeDebug()
        }}><PanelLeft size={18} /></button>}
        <h1>{title}</h1>
        {health.data?.preview && <span className={styles.preview}>离线演示</span>}
        <ThemePicker />
        <button className={styles.debug} ref={debug} aria-pressed={debugOpen}
          onClick={toggleDebug} aria-label="Debug 运行详情"><PanelRight size={17} /><span>Debug</span></button>
      </header>
      {health.isError && <div className={styles.offline} role="alert">本地服务未连接
        <button onClick={async () => {
          const result = await health.refetch()
          if (result.isSuccess) void client.invalidateQueries({ queryKey: ['conversations'] })
        }}>重新连接</button></div>}
      <div className={styles.body}>
        <Suspense fallback={<div className={styles.loading}>加载中…</div>}>
          <Routes>
            <Route path="/" element={<Chat />} />
            <Route path="/chat/:id" element={<Chat />} />
            <Route path="/meetings" element={<Meetings />} />
            <Route path="/meetings/new" element={<Meetings />} />
            <Route path="/meetings/:id" element={<Meetings />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </Suspense>
      </div>
    </main>
    {!narrow && debugOpen && <aside className={styles.inspector} aria-label="运行详情">{inspector}</aside>}
    {narrow && <Dialog.Root open={navOpen || debugOpen} onOpenChange={open => {
      if (!open) { setNavOpen(false); closeDebug() }
    }}>
      <Dialog.Portal>
        <Dialog.Overlay className={styles.shade} />
        <Dialog.Content className={navOpen ? styles.mobileNav : styles.mobileDebug} aria-describedby={undefined}
          onOpenAutoFocus={() => {
            restore.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
          }}
          onCloseAutoFocus={e => {
            e.preventDefault()
            const previous = restore.current
            if (previous?.isConnected && previous !== document.body) previous.focus()
            else menu.current?.focus()
          }}>
          <Dialog.Title className={styles.sr}>{navOpen ? '导航' : '运行详情'}</Dialog.Title>
          {navOpen ? sidebar : inspector}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>}
    <Library />
    <ProfileDialog open={profile} close={() => setProfile(false)} />
  </div>
}

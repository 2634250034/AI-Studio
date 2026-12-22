import { Suspense, lazy, useEffect, useRef, useState } from 'react'
import { Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import * as Dialog from '@radix-ui/react-dialog'
import { CalendarDays, LayoutDashboard, Monitor, Moon, PanelLeft, PanelRight, Settings2, SquarePen, Sun } from 'lucide-react'
import { Glass, GlassSystemProvider } from 'open-glass-ui'
import { ProjectHistory } from './components/ProjectHistory'
import { api } from './api'
import { useWorkspace } from './workspace'
import { Chat } from './features/chat'
import { Library, Resources } from './components/Library'
import { ProfileDialog } from './components/ProfileDialog'
import styles from './App.module.scss'

const Cockpit = lazy(() => import('./features/cockpit').then(m => ({ default: m.Cockpit })))
const Meetings = lazy(() => import('./features/meetings').then(m => ({ default: m.Meetings })))
const DebugPanel = lazy(() => import('./features/debug').then(m => ({ default: m.DebugPanel })))

type Theme = 'light' | 'dark' | 'system'
function ThemePicker({ theme, setTheme }: { theme: Theme; setTheme(value: Theme): void }) {
  const options = [['light', '浅色', Sun], ['dark', '深色', Moon], ['system', '跟随系统', Monitor]] as const
  function select(value: Theme) {
    setTheme(value)
    document.documentElement.dataset.theme = value
    try { localStorage.setItem('studio.theme', value) } catch { /* Session-only preference. */ }
  }
  return <Glass material="regular" role="group" aria-label="外观" className={styles.themes}>
    {options.map(([id, name, Icon]) => <button key={id} aria-pressed={theme === id}
      aria-label={name} title={name} onClick={() => select(id)}><Icon size={16} /></button>)}
  </Glass>
}

interface NavProps {
  dismiss(): void
  collapse(): void
  editProfile(): void
}

function Sidebar({ dismiss, collapse, editProfile }: NavProps) {
  const navigate = useNavigate()
  const { pathname } = useLocation()
  function go(path: string) {
    dismiss()
    if (pathname !== path) useWorkspace.getState().setTrace(null)
    navigate(path, { state: path === '/' ? { reset: true } : null })
  }
  return <Glass as="nav" material="regular" className={styles.rail} aria-label="工作区">
    <header><img src="/orb.svg" alt="" width="30" height="30" />AI Studio
      <button onClick={collapse} aria-label="收起导航" className={styles.icon}><PanelLeft size={17} /></button>
    </header>
    <button aria-current={pathname === '/' ? 'page' : undefined} onClick={() => go('/')}><SquarePen size={17} />新对话</button>
    <button aria-current={pathname.startsWith('/cockpit') ? 'page' : undefined}
      onClick={() => go('/cockpit')}><LayoutDashboard size={17} />驾驶舱</button>
    <button aria-current={pathname.startsWith('/meetings') ? 'page' : undefined}
      onClick={() => go('/meetings')}><CalendarDays size={17} />会议</button>
    <Resources dismiss={dismiss} />
    <ProjectHistory go={go} />
    <button className={styles.account} aria-label="个人工作区，编辑角色画像" onClick={editProfile}>
      <span>我</span>个人工作区<Settings2 size={16} />
    </button>
  </Glass>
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
  const [theme, setTheme] = useState<Theme>(() => {
    const saved = document.documentElement.dataset.theme
    return saved === 'dark' || saved === 'system' ? saved : 'light'
  })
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
    if (pathname === '/' || pathname === '/meetings' || pathname === '/meetings/new' || pathname.startsWith('/cockpit')) closeDebug()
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
  return <GlassSystemProvider design="liquid" toasts={false}
    theme={{ appearance: theme, theme: { preset: 'cobalt', radius: 'soft', glass: { rim: 1.2, shadow: 0.6 } } }}>
    <div className={styles.shell}>
      {showSidebar && sidebar}
      <Glass role="main" material="frosted" className={styles.main}>
        <header className={styles.bar}>
          {!showSidebar && <button ref={menu} className={styles.icon} aria-label="展开导航" onClick={() => {
            if (narrow) setNavOpen(true)
            else setFolded(false)
            if (compact) closeDebug()
          }}><PanelLeft size={18} /></button>}
          <Glass className={styles.title} material="regular"><h1 title={title}>{title}</h1></Glass>
          {health.data?.preview && <span className={styles.preview}>离线演示</span>}
          <ThemePicker theme={theme} setTheme={setTheme} />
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
              <Route path="/cockpit" element={<Cockpit />} />
              <Route path="/cockpit/:id" element={<Cockpit />} />
              <Route path="/meetings" element={<Meetings />} />
              <Route path="/meetings/new" element={<Meetings />} />
              <Route path="/meetings/:id" element={<Meetings />} />
              <Route path="*" element={<Navigate to="/" replace />} />
            </Routes>
          </Suspense>
        </div>
      </Glass>
      {!narrow && debugOpen && <Glass as="aside" material="regular" className={styles.inspector} aria-label="运行详情">{inspector}</Glass>}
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
  </GlassSystemProvider>
}

import { Suspense, lazy, useContext, useEffect, useRef, useState } from 'react'
import { Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import * as Dialog from '@radix-ui/react-dialog'
import { Bot, CalendarDays, Cpu, Folder, Gauge, KeyRound, LayoutDashboard, LogOut, MessagesSquare, Monitor, Moon, PanelLeft, PanelLeftOpen, PanelRight, Settings2, Sparkles, SquarePen, Sun } from 'lucide-react'
import { Glass, GlassSystemProvider } from 'open-glass-ui'
import { Account } from './account'
import { AuthGate } from './features/auth'
import { HistoryControls } from './components/HistoryControls'
import { useDockMotion } from './components/useDockMotion'
import { ProjectHistory } from './components/ProjectHistory'
import { api } from './api'
import { useWorkspace } from './workspace'
import { WorkspaceTabs } from './features/workspace/Tabs'
import { workspaceRoute } from './features/workspace/routes'
import { Library, Resources } from './components/Library'
import { ProfileDialog } from './components/ProfileDialog'
import styles from './App.module.scss'

const Chat = lazy(() => import('./features/chat').then(m => ({ default: m.Chat })))
const BotsPage = lazy(() => import('./features/bots').then(m => ({ default: m.BotsPage })))
const ConnectionsPage = lazy(() => import('./features/models/Connections').then(m => ({ default: m.ConnectionsPage })))
const ModelsPage = lazy(() => import('./features/models').then(m => ({ default: m.ModelsPage })))
const ProjectsPage = lazy(() => import('./components/ProjectsPage').then(m => ({ default: m.ProjectsPage })))
const Cockpit = lazy(() => import('./features/cockpit').then(m => ({ default: m.Cockpit })))
const Meetings = lazy(() => import('./features/meetings').then(m => ({ default: m.Meetings })))
const SkillsPage = lazy(() => import('./features/skills').then(m => ({ default: m.SkillsPage })))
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
  folded: boolean
  preview: boolean
  dismiss(): void
  collapse(): void
  editProfile(): void
}

function Sidebar({ dismiss, collapse, editProfile, folded, preview }: NavProps) {
  const { user, logout } = useContext(Account)!
  const rail = useDockMotion(folded)
  const library = useWorkspace(state => state.library)
  const show = useWorkspace(state => state.setLibrary)
  const navigate = useNavigate()
  const { pathname, search, hash } = useLocation()
  function go(path: string) {
    dismiss()
    const samePage = pathname === path && !search && !hash
    if (samePage && path !== '/') return
    if (pathname !== path) useWorkspace.getState().setTrace(null)
    navigate(path, { replace: samePage, state: path === '/' ? { reset: true } : null })
  }
  const actions = [
    ['新对话', SquarePen, '/'], ['驾驶舱', LayoutDashboard, '/cockpit'], ['Bots', Bot, '/bots'], ['Skills', Sparkles, '/skills'], ['会议', CalendarDays, '/meetings']
  ] as const
  return <Glass ref={rail} as="nav" material="regular" className={styles.rail} aria-label="工作区" data-folded={folded}>
    <header><img src="/orb.svg" alt="" width="30" height="30" />{!folded && 'AI Studio'}
      <button onClick={collapse} aria-label={folded ? '展开导航' : '收起导航'}
        title={folded ? '展开导航' : '收起导航'} className={styles.icon}>
        {folded ? <PanelLeftOpen size={18} /> : <PanelLeft size={17} />}
      </button>
    </header>
    {actions.map(([label, Icon, path]) => <button data-dock key={path} aria-label={label} title={label}
      aria-current={(path === '/' ? pathname === path || pathname.startsWith('/workspace/') : pathname.startsWith(path)) ? 'page' : undefined}
      onClick={() => go(path)}><Icon size={18} />{!folded && <span data-dock-label>{label}</span>}</button>)}
    {folded ? <>
      <button data-dock aria-current={pathname === '/projects' ? 'page' : undefined} title="本地项目" aria-label="本地项目" onClick={() => go('/projects')}><Folder size={18} /></button>
      {user.admin && !preview && <button data-dock aria-pressed={library === 'credentials'} title="我的凭证" aria-label="我的凭证" onClick={() => show('credentials')}><KeyRound size={18} /></button>}
      {user.admin && <button data-dock aria-pressed={library === 'quota'} title="剩余额度" aria-label="剩余额度" onClick={() => show('quota')}><Gauge size={18} /></button>}
      <button data-dock title="展开项目对话" aria-label="展开项目对话" onClick={collapse}><MessagesSquare size={18} /></button>
    </> : <>
      <Resources dismiss={dismiss} />
      <ProjectHistory go={go} />
    </>}
    {user.admin ? <button data-dock aria-label="模型中心" title="模型中心"
      aria-current={pathname.startsWith('/admin/models') || pathname === '/connections' ? 'page' : undefined} onClick={() => go('/admin/models')}>
      <Cpu size={18} />{!folded && <span data-dock-label>模型中心</span>}
    </button> : <button data-dock aria-label="授权中心" title="授权中心" aria-current={pathname === '/connections' ? 'page' : undefined}
      onClick={() => go('/connections')}><Cpu size={18} />{!folded && <span data-dock-label>授权中心</span>}</button>}
    <div className={styles.accountRow}>
      <button className={styles.account} title={user.name + ' · 角色画像'} aria-label="编辑角色画像" onClick={editProfile}>
        <span>{user.name.slice(0,1)}</span>{!folded && <><b>{user.name}</b><Settings2 size={15} /></>}
      </button>
      <button className={styles.icon} title="退出登录" aria-label="退出登录" onClick={logout}><LogOut size={16} /></button>
    </div>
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
  return <GlassSystemProvider design="liquid" toasts={false}
    theme={{ appearance: theme, theme: { preset: 'cobalt', radius: 'soft', glass: { rim: 1.2, shadow: 0.6 } } }}>
    <AuthGate>{(user, logout) => <Account.Provider value={{ user, logout }}>
      <Workspace key={user.id} theme={theme} setTheme={setTheme} />
    </Account.Provider>}</AuthGate>
  </GlassSystemProvider>
}

export function Workspace({ theme, setTheme }: { theme: Theme; setTheme(value: Theme): void }) {
  const { pathname } = useLocation()
  const workspace = workspaceRoute(pathname)
  const admin = useContext(Account)?.user.admin
  const isMeeting = pathname.startsWith('/meetings')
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
    if (!isMeeting || pathname === '/meetings' || pathname === '/meetings/new') closeDebug()
  }, [pathname, closeDebug, isMeeting])
  const iconOnly = !narrow && (folded || (compact && debugOpen))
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
  const sidebar = <Sidebar folded={iconOnly} preview={health.data?.preview ?? true} dismiss={() => { setNavOpen(false); closeDebug() }}
    collapse={() => {
      if (narrow) setNavOpen(false)
      else {
        setFolded(!iconOnly)
        if (iconOnly && compact) closeDebug()
      }
    }}
    editProfile={() => { setNavOpen(false); setProfile(true) }} />
  const inspector = <Suspense fallback={<div className={styles.loading}>加载详情…</div>}>
    <DebugPanel traceId={traceId} onClose={() => { closeDebug(); debug.current?.focus() }} />
  </Suspense>
  const bar = <header className={styles.bar}>
    {narrow && <button ref={menu} className={styles.icon} aria-label="展开导航" onClick={() => {
      setNavOpen(true)
      closeDebug()
    }}><PanelLeft size={18} /></button>}
    <HistoryControls />
    <div className={styles.heading}>
      <Glass className={styles.title} material="regular"><h1 title={title}>{title}</h1></Glass>
      {health.data?.preview && <span className={styles.preview}>离线演示</span>}
    </div>
    <ThemePicker theme={theme} setTheme={setTheme} />
    {isMeeting && <button className={styles.debug} ref={debug} aria-pressed={debugOpen}
      onClick={toggleDebug} aria-label="Debug 运行详情"><PanelRight size={17} /><span>Debug</span></button>}
  </header>
  return <div className={styles.shell}>
      {!narrow && sidebar}
      <div className={styles.column}>
        {bar}
        <Glass role="main" material="frosted" className={styles.main}>
          {workspace && <div className={styles.tabsRow}><WorkspaceTabs /></div>}
          {health.isError && <div className={styles.offline} role="alert">本地服务未连接
            <button onClick={async () => {
              const result = await health.refetch()
              if (result.isSuccess) void client.invalidateQueries({ queryKey: ['conversations'] })
            }}>重新连接</button></div>}
          <div className={styles.body}>
            <Suspense fallback={<div className={styles.loading}>加载中…</div>}>
              <Routes>
                <Route path="/" element={<Chat />} />
                <Route path="/chat/:id/:tab?" element={<Chat />} />
                <Route path="/workspace/:tab" element={<Chat />} />
                <Route path="/bots/:id?" element={<BotsPage />} />
                <Route path="/connections" element={<ConnectionsPage />} />
                {admin && <Route path="/admin/models/catalog" element={<ModelsPage />} />}
                {admin && <Route path="/admin/models" element={<ModelsPage />} />}
                <Route path="/projects" element={<ProjectsPage />} />
                <Route path="/cockpit" element={<Cockpit />} />
                <Route path="/cockpit/:id" element={<Cockpit />} />
                <Route path="/meetings" element={<Meetings />} />
                <Route path="/meetings/new" element={<Meetings />} />
                <Route path="/meetings/:id" element={<Meetings />} />
                <Route path="/skills" element={<SkillsPage />} />
                <Route path="*" element={<Navigate to="/" replace />} />
              </Routes>
            </Suspense>
          </div>
        </Glass>
      </div>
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
}

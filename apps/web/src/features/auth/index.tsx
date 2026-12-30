import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Navigate, useLocation } from 'react-router-dom'
import { ArrowRight, LockKeyhole, ShieldCheck, UserRound } from 'lucide-react'
import { Glass } from 'open-glass-ui'
import { LoadingState } from '../../components/LoadingState'
import type { User } from '@studio/shared'
import { api, ApiError } from '../../api'
import { useWorkspace } from '../../workspace'
import s from './login.module.scss'
import { DingTalkIcon, FeishuIcon, WeComIcon } from './BrandIcons'

type Provider = Exclude<User['provider'], 'admin'>
interface Session {
  user: User | null
  revision?: string
  providers: Provider[]
  preview: boolean
}

const services = [
  ['wecom', '企业微信', WeComIcon],
  ['dingtalk', '钉钉', DingTalkIcon],
  ['feishu', '飞书', FeishuIcon]
] as const

const problems: Record<string, string> = {
  invalid_state: '登录请求已失效，请重新发起授权。',
  cancelled: '授权未完成，请重新选择登录方式。',
  authorization_failed: '暂时无法验证企业身份，请重试或联系管理员。',
  INVALID_CREDENTIALS: '账号或密码错误。',
  LOGIN_RATE_LIMIT: '登录尝试过于频繁，请稍后再试。',
  INVALID_ORIGIN: '当前页面地址与登录配置不一致，请从已配置的站点进入。'
}

function Login({ session, success, notice }: { session: Session; success(): void; notice: string }) {
  const location = useLocation()
  const [admin, setAdmin] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(() => {
    const key = new URLSearchParams(location.search).get('error')
    return key && Object.hasOwn(problems, key) ? problems[key] : notice
  })

  async function signIn(body: { username: string; password: string } | { as: 'admin' | 'member' }) {
    setError('')
    setBusy(true)
    try {
      const endpoint = 'as' in body ? 'preview' : 'admin'
      await api<{ user: User }>('/api/auth/' + endpoint, { method: 'POST', body })
      success()
    } catch (cause) {
      setError(cause instanceof ApiError && problems[cause.code] || '登录失败，请检查连接后重试。')
    } finally {
      setBusy(false)
    }
  }

  return <Glass as="section" material="frosted" className={s.card} aria-labelledby="login-title">
    <img src="/orb.svg" width="68" height="68" alt="" />
    <h1 id="login-title">AI Studio</h1>
    <p>{admin ? '管理员登录' : '登录你的项目工作台'}</p>
    {!admin && <div className={s.choices}>
      {services.map(([id, name, Icon]) => {
        const configured = session.providers.includes(id)
        return <button key={id} data-provider={id} disabled={!configured || busy}
          onClick={() => window.location.assign('/api/auth/' + id + '/start')}>
          <Icon size={21} />
          <span>{name}登录</span>
          {configured ? <ArrowRight size={17} /> : <small>未配置</small>}
        </button>
      })}
    </div>}
    {session.preview
      ? <div className={s.preview}>
          <p>离线演示 · 使用模拟身份和临时数据</p>
          <button className={s.submit} disabled={busy} onClick={() => signIn({ as: admin ? 'admin' : 'member' })}>
            {busy ? '正在登录…' : admin ? '以演示管理员登录' : '以演示成员登录'}<ArrowRight size={17} />
          </button>
        </div>
      : admin ? <form className={s.form} onSubmit={event => {
          event.preventDefault()
          const fields = new FormData(event.currentTarget)
          void signIn({ username: String(fields.get('username')), password: String(fields.get('password')) })
        }}>
          <label><UserRound size={18} /><input name="username" aria-label="管理员账号" autoComplete="username"
            placeholder="管理员账号" maxLength={128} required disabled={busy} /></label>
          <label><LockKeyhole size={18} /><input name="password" aria-label="密码" autoComplete="current-password"
            placeholder="密码" type="password" maxLength={256} required disabled={busy} /></label>
          <button className={s.submit} disabled={busy}>{busy ? '正在登录…' : '登录'}<ArrowRight size={17} /></button>
        </form>
        : !session.providers.length && <p className={s.hint}>企业登录尚未接入，请使用管理员登录。</p>}
    {error && <p role="alert">{error}</p>}
    <button className={s.toggle} disabled={busy} onClick={() => { setError(''); setAdmin(!admin) }}>
      {admin ? <UserRound size={15} /> : <ShieldCheck size={15} />}
      {admin ? '返回企业登录' : '管理员登录'}
    </button>
  </Glass>
}

type Props = { children(user: User, logout: () => void): ReactNode }

export function AuthGate({ children }: Props) {
  const client = useQueryClient()
  const location = useLocation()
  const [session, setSession] = useState<Session | null>(null)
  const [notice, setNotice] = useState('')
  const [failed, setFailed] = useState(false)
  const [reload, setReload] = useState(0)
  const broadcast = useRef<BroadcastChannel | null>(null)
  const leaving = useRef(false)
  const reset = useCallback((loggedIn: boolean, announce = false) => {
    if (leaving.current) return
    leaving.current = true
    setSession(null)
    client.clear()
    useWorkspace.setState(useWorkspace.getInitialState(), true)
    if (announce) broadcast.current?.postMessage('changed')
    // Replace the current document to discard drafts, active streams and history state.
    window.location.replace(loggedIn ? '/' : '/login')
  }, [client])

  useEffect(() => {
    const controller = new AbortController()
    setFailed(false)
    api<Session>('/api/auth/session', { signal: controller.signal }).then(data => {
      if (!controller.signal.aborted) setSession(data)
    }).catch(() => {
      if (!controller.signal.aborted) setFailed(true)
    })
    return () => controller.abort()
  }, [reload])

  useEffect(() => {
    if (!session) return
    let request: AbortController | undefined
    async function revalidate() {
      request?.abort()
      request = new AbortController()
      const { signal } = request
      try {
        const fresh = await api<Session>('/api/auth/session', { signal })
        if (!signal.aborted && (fresh.revision !== session?.revision || fresh.user?.id !== session?.user?.id)) {
          reset(!!fresh.user)
        }
      } catch {
        if (!signal.aborted && session?.user) reset(false)
      }
    }
    const expired = () => reset(false)
    const restored = (event: PageTransitionEvent) => { if (event.persisted) void revalidate() }
    const channel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('studio:auth') : null
    broadcast.current = channel
    if (channel) channel.onmessage = revalidate
    window.addEventListener('focus', revalidate)
    window.addEventListener('pageshow', restored)
    window.addEventListener('studio:unauthorized', expired)
    return () => {
      request?.abort()
      channel?.close()
      window.removeEventListener('focus', revalidate)
      window.removeEventListener('pageshow', restored)
      window.removeEventListener('studio:unauthorized', expired)
    }
  }, [reset, session])

  async function logout() {
    try {
      await api('/api/auth/logout', { method: 'POST', body: {} })
      reset(false, true)
    } catch {
      setNotice('退出失败，请检查连接后重新退出。')
    }
  }

  if (session?.user) {
    if (location.pathname === '/login') return <Navigate to="/" replace />
    return <>
      {children(session.user, logout)}
      {notice && <button className={s.failure} role="alert" onClick={() => setNotice('')}>{notice}</button>}
    </>
  }
  if (session && location.pathname !== '/login') return <Navigate to="/login" replace />
  return <main className={s.stage}>
    {failed ? <button className={s.toggle} onClick={() => setReload(v => v + 1)}>无法连接登录服务，点击重试</button>
      : !session ? <LoadingState variant="page" label="正在连接工作台" />
      : <Login session={session} notice={notice} success={() => reset(true, true)} />}
  </main>
}

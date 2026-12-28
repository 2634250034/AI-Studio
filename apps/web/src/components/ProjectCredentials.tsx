import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ExternalLink, Figma, Github, Globe } from 'lucide-react'
import { api, ApiError } from '../api'
import { GlassSelect } from './GlassSelect'
import s from './library.module.scss'

type Credentials = { configured: boolean; login: string | null }
type Device = { code: string; expiresAt: number; intervalMs: number; url: string }
type Poll = { status: 'pending'; intervalMs: number } | { status: 'ready'; login: string } | { status: 'denied' | 'expired' }
export type GitHubRepository = { name: string; private: boolean; defaultBranch: string; installationId: string }
const endpoint = '/api/projects/credentials/github'
const credentialsKey = ['project-github-credentials']
const repositoriesKey = ['github-account-repositories']

function errorMessage(error: unknown) {
  if (error instanceof ApiError) {
    if (error.code === 'GITHUB_APP_ACCESS_DENIED') return '这个 GitHub 账号或 App 安装没有仓库访问权限。'
    if (error.code === 'GITHUB_DEVICE_FAILED') return 'GitHub 授权失败或已过期，请重新授权。'
    if (error.code === 'GITHUB_NETWORK_ERROR') return '连接 GitHub 失败，请检查网络后重试。'
    if (error.code === 'GITHUB_DEVICE_BUSY') return '正在获取设备码，请稍后再试。'
  }
  return '暂时无法完成，请稍后重试。'
}

export function GitHubAuthorization({ auto = false, compact = false, bare = false, onSelect, repository, disabled }: {
  auto?: boolean
  compact?: boolean
  bare?: boolean
  repository?: GitHubRepository | null
  onSelect?(repo: GitHubRepository | null): void
  disabled?: boolean
}) {
  const [device, setDevice] = useState<Device | null>(null)
  const [notice, setNotice] = useState('')
  const [reauth, setReauth] = useState(false)
  const autoStarted = useRef(false)
  const client = useQueryClient()
  const info = useQuery({ queryKey: credentialsKey, queryFn: ({ signal }) => api<Credentials>(endpoint, { signal }) })
  const login = info.data?.login
  const repos = useQuery({ queryKey: [...repositoriesKey, login], enabled: !!login && !!onSelect && !reauth,
    queryFn: ({ signal }) => api<GitHubRepository[]>(endpoint + '/repositories', { signal }), retry: false })
  function forgetRepos() {
    onSelect?.(null)
    client.removeQueries({ queryKey: repositoriesKey })
  }
  function connected(value: string) {
    forgetRepos()
    client.setQueryData<Credentials>(credentialsKey, { configured: true, login: value })
    setDevice(null)
    setReauth(false)
    setNotice('')
  }
  const start = useMutation({
    mutationFn: () => api<Device>(endpoint + '/device', { method: 'POST', body: {} }),
    onMutate: () => { setNotice(''); setDevice(null); setReauth(true) },
    onSuccess: setDevice,
    onError: error => setNotice(errorMessage(error))
  })
  const disconnect = useMutation({
    mutationFn: () => api(endpoint, { method: 'DELETE' }),
    onSuccess: () => {
      forgetRepos()
      client.setQueryData<Credentials>(credentialsKey, data => data && { ...data, login: null })
      setDevice(null)
      setReauth(false)
      setNotice('已断开此 GitHub 账号。')
    },
    onError: error => setNotice(errorMessage(error))
  })
  useEffect(() => {
    if (auto && info.isFetchedAfterMount && info.data?.configured && !login && !autoStarted.current) {
      autoStarted.current = true
      start.mutate()
    }
  }, [auto, info.isFetchedAfterMount, info.data?.configured, login, start.mutate])

  useEffect(() => {
    if (!device) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    function schedule(ms: number) { timer = setTimeout(() => { void poll() }, ms) }
    async function poll() {
      if (!device || Date.now() >= device.expiresAt) {
        setDevice(null)
        setNotice('设备码已过期，请重新授权。')
        return
      }
      try {
        const result = await api<Poll>(endpoint + '/device/poll', { method: 'POST', body: {}, signal: controller.signal })
        if (controller.signal.aborted) return
        if (result.status === 'pending') schedule(result.intervalMs)
        else if (result.status === 'ready') connected(result.login)
        else {
          setDevice(null)
          setNotice(result.status === 'denied' ? 'GitHub 授权已取消。' : '设备码已过期，请重新授权。')
        }
      } catch {
        if (!controller.signal.aborted) schedule(device.intervalMs)
      }
    }
    schedule(device.intervalMs)
    return () => { clearTimeout(timer); controller.abort() }
  }, [device])

  const ready = !!login && !reauth && !device
  const authButton = info.data?.configured && !device && (
    <button type="button" className={s.credentialBtn} disabled={disabled || start.isPending} onClick={() => start.mutate()}>
      {start.isPending ? '正在获取设备码…' : login ? '重新授权 GitHub' : '授权 GitHub'}
    </button>
  )
  return <section className={bare ? s.credentialsBare : onSelect ? s.credentialsCard : s.credentials}>
    {info.isError && <button type="button" className={s.credentialBtn} onClick={() => void info.refetch()}>读取失败，重试</button>}
    {info.data && !info.data.configured && <p>管理员需要在服务端配置 GitHub App，并在 GitHub 启用设备授权。</p>}
    {onSelect || compact ? <>
      <div className={s.credentialsRow}>
        {ready ? <span>当前 GitHub 账号 <b>@{login}</b></span> : <span>{device ? '正在等待 GitHub 授权确认' : '连接 GitHub 账号以继续'}</span>}
        {authButton}
      </div>
    </> : <>
      {ready && <div className={s.credentialsRow}><span>当前 GitHub 账号 <b>@{login}</b></span></div>}
      {!device && <div className={s.credentialsActions}>
        {authButton}
        {ready && <button type="button" className={s.credentialBtn} disabled={disconnect.isPending} onClick={() => disconnect.mutate()}>断开 GitHub</button>}
      </div>}
    </>}
    {device && <div className={s.deviceBox}>
      <p>在 GitHub 输入下面的设备码并确认授权。</p>
      <div className={s.deviceRow}>
        <code className={s.deviceCode}>{device.code}</code>
        <a href={device.url} target="_blank" rel="noopener noreferrer">前往 GitHub 授权 <ExternalLink size={14} /></a>
      </div>
      <p role="status">等待 GitHub 确认…</p>
    </div>}
    {ready && onSelect && <>
      {repos.isPending && <p role="status">正在读取可访问的仓库…</p>}
      {repos.isError && <p role="alert">{errorMessage(repos.error)} <button type="button" className={s.credentialLink} onClick={() => void repos.refetch()}>重试</button></p>}
      {repos.data?.length === 0 && <p>这个账号没有 App 已获准访问的仓库。请核对 GitHub App 的安装范围。</p>}
      {!!repos.data?.length && <GlassSelect
        label="GitHub 仓库" searchPlaceholder="搜索仓库名称" placeholder="选择要导入的仓库" disabled={disabled}
        value={repository?.name ?? ''} onChange={name => onSelect(repos.data?.find(repo => repo.name === name) ?? null)}
        options={repos.data.map(repo => ({ value: repo.name, label: repo.name, hint: repo.private ? '私有' : '公开' }))}
      />}
    </>}
    {notice && <p role="status">{notice}</p>}
  </section>
}

export function GitHubRepositoryPicker({ repository, onSelect, disabled, bare = false }: {
  repository: GitHubRepository | null
  onSelect(repo: GitHubRepository | null): void
  disabled: boolean
  bare?: boolean
}) {
  return <GitHubAuthorization auto bare={bare} repository={repository} onSelect={onSelect} disabled={disabled} />
}

type CredentialKey = 'github' | 'figma' | 'network'
interface CredentialEntry {
  id: CredentialKey
  label: string
  description: string
  icon: ReactNode
  ready: boolean
  emptyHint?: string
}

const credentialEntries: readonly CredentialEntry[] = [
  {
    id: 'github',
    label: 'GitHub',
    description: '用于授权账号、列出可访问仓库及导入项目代码。',
    icon: <Github size={17} />,
    ready: true
  },
  {
    id: 'figma',
    label: 'Figma',
    description: '用于连接 Figma 文件与设计规范，辅助 UI 评审与还原。',
    icon: <Figma size={17} />,
    ready: false,
    emptyHint: 'Figma 凭证接入正在规划中，后续可在此配置个人访问令牌或 OAuth 授权。'
  },
  {
    id: 'network',
    label: '网络与 API',
    description: '用于管理外部接口密钥、Webhook 或网络代理凭证。',
    icon: <Globe size={17} />,
    ready: false,
    emptyHint: '外部网络与 API 凭证管理正在规划中，后续将统一在此集中维护。'
  }
]

export function CredentialsPanel() {
  const [selected, setSelected] = useState<CredentialKey>('github')
  const info = useQuery({ queryKey: credentialsKey, queryFn: ({ signal }) => api<Credentials>(endpoint, { signal }) })
  const active = credentialEntries.find(item => item.id === selected) ?? credentialEntries[0]
  const githubConnected = !!info.data?.login

  return <div className={s.credentialsLayout}>
    <nav className={s.credentialsNav} aria-label="凭证列表" role="tablist">
      {credentialEntries.map(item => {
        const isActive = item.id === selected
        const statusText = item.id === 'github'
          ? (githubConnected ? '已连接' : '未连接')
          : '规划中'
        return <button
          key={item.id}
          type="button"
          role="tab"
          aria-selected={isActive}
          className={s.credentialsItem}
          onClick={() => setSelected(item.id)}
        >
          <span className={s.credentialsIcon}>{item.icon}</span>
          <span className={s.credentialsMeta}>
            <b>{item.label}</b>
            <small>
              {item.id === 'github' && <i className={s.credentialsDot} data-connected={githubConnected} />}
              {statusText}
            </small>
          </span>
        </button>
      })}
    </nav>
    <div className={s.credentialsPane} role="tabpanel" aria-label={active.label}>
      <header className={s.credentialsPaneHead}>
        <div>
          <h3>{active.icon}{active.label}</h3>
          <p>{active.description}</p>
        </div>
        {active.id === 'github' ? (
          <span className={s.credentialsBadge} data-connected={githubConnected}>
            {githubConnected ? '@' + info.data!.login : '未连接'}
          </span>
        ) : (
          <span className={s.credentialsBadge}>即将支持</span>
        )}
      </header>
      {active.id === 'github' ? (
        <GitHubAuthorization />
      ) : (
        <div className={s.credentialsEmpty}>
          <span className={s.credentialsEmptyIcon}>{active.icon}</span>
          <p>{active.emptyHint}</p>
        </div>
      )}
    </div>
  </div>
}

import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Check, Copy, ExternalLink, Figma, Github, Globe, Terminal, Trash2 } from 'lucide-react'
import { api, ApiError } from '../api'
import { GlassSelect } from './GlassSelect'
import s from './library.module.scss'

type Credentials = { configured: boolean; login: string | null }
type Device = { code: string; expiresAt: number; intervalMs: number; url: string }
type Poll = { status: 'pending'; intervalMs: number } | { status: 'ready'; login: string } | { status: 'denied' | 'expired' }
type FigmaStatus = { configured: boolean; handle: string | null; email: string | null; hint: string | null; updatedAt: number | null }
type ApiCredential = { id: string; name: string; baseUrl: string; headerName: string; hint: string; updatedAt: number }
export type GitHubRepository = { name: string; private: boolean; defaultBranch: string; installationId: string }

const endpoint = '/api/projects/credentials/github'
const credentialsKey = ['project-github-credentials']
const repositoriesKey = ['github-account-repositories']
const figmaKey = ['user-figma-credential']
const apisKey = ['user-api-credentials']

function errorMessage(error: unknown) {
  if (error instanceof ApiError) {
    if (error.code === 'GITHUB_APP_ACCESS_DENIED') return '这个 GitHub 账号或 App 安装没有仓库访问权限。'
    if (error.code === 'GITHUB_DEVICE_FAILED') return 'GitHub 授权失败或已过期，请重新授权。'
    if (error.code === 'GITHUB_NETWORK_ERROR') return '连接 GitHub 失败，请检查网络后重试。'
    if (error.code === 'GITHUB_DEVICE_BUSY') return '正在获取设备码，请稍后再试。'
    if (error.code === 'FIGMA_TOKEN_INVALID') return 'Figma Token 无效或权限不足，请重新生成后重试。'
    if (error.code === 'FIGMA_NETWORK_ERROR') return '连接 Figma 失败，请检查网络后重试。'
    if (error.code === 'CREDENTIAL_EXISTS') return '同名凭证已存在，请更换名称或先删除旧项。'
    if (error.code === 'INVALID_INPUT') return '请检查输入格式（API 地址需为 HTTPS，不能含查询参数）。'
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

function CopySnippet({ label, value, wrap = false }: { label: string; value: string; wrap?: boolean }) {
  const [copied, setCopied] = useState(false)
  async function copy() {
    try {
      await navigator.clipboard.writeText(value)
      setCopied(true)
      setTimeout(() => setCopied(false), 1800)
    } catch { /* clipboard unavailable */ }
  }
  return <div className={s.snippetBox}>
    <div className={s.snippetHead}>
      <span>{label}</span>
      <button type="button" className={s.credentialBtn} onClick={() => void copy()}>
        {copied ? <><Check size={13} />已复制</> : <><Copy size={13} />复制</>}
      </button>
    </div>
    <pre className={`${s.snippetCode} ${wrap ? s.snippetWrap : ''}`}><code>{value}</code></pre>
  </div>
}

interface FigmaBridgeStatus {
  hasToken: boolean
  hint: string | null
  createdAt: number | null
  connected: boolean
  connectedAt: number | null
  pluginVersion: string | null
  token?: string
}

const figmaBridgeKey = ['credentials', 'figma', 'bridge'] as const

function FigmaCredentials() {
  const client = useQueryClient()
  const [token, setToken] = useState('')
  const [notice, setNotice] = useState('')
  const [bridgeToken, setBridgeToken] = useState<string | null>(null)
  const [bridgeNotice, setBridgeNotice] = useState('')
  const info = useQuery({ queryKey: figmaKey, queryFn: ({ signal }) => api<FigmaStatus>('/api/credentials/figma', { signal }) })
  const bridge = useQuery({
    queryKey: figmaBridgeKey,
    queryFn: ({ signal }) => api<FigmaBridgeStatus>('/api/credentials/figma/bridge', { signal }),
    refetchInterval: 4000
  })
  const origin = typeof window !== 'undefined' ? window.location.origin : 'https://your-studio-origin'
  const pluginInstallCmd = `curl -fsSL ${origin}/figma-bridge/plugin-install.sh | sh`
  const installCmd = `curl -fsSL ${origin}/figma-bridge/install.sh | sh`
  const mcpSnippet = JSON.stringify({
    name: 'figmaLocal',
    enabled: true,
    transport: 'stdio',
    timeoutMs: 30000,
    command: 'node',
    args: ['<HOME>/.ai-studio/figma-bridge/server.mjs']
  }, null, 2)

  const issueBridge = useMutation({
    mutationFn: () => api<FigmaBridgeStatus>('/api/credentials/figma/bridge/token', { method: 'POST', body: {} }),
    onSuccess: data => {
      setBridgeToken(data.token ?? null)
      const { token: _t, ...status } = data
      client.setQueryData(figmaBridgeKey, status)
      setBridgeNotice('已生成专属连接码（仅本次显示），请立即复制并粘贴到 Figma 插件。')
    },
    onError: error => setBridgeNotice(errorMessage(error))
  })
  const disconnectBridge = useMutation({
    mutationFn: () => api<FigmaBridgeStatus>('/api/credentials/figma/bridge/disconnect', { method: 'POST', body: {} }),
    onSuccess: data => {
      client.setQueryData(figmaBridgeKey, data)
      setBridgeNotice('已断开当前 Figma 插件连接。')
    },
    onError: error => setBridgeNotice(errorMessage(error))
  })
  const revokeBridge = useMutation({
    mutationFn: () => api<FigmaBridgeStatus>('/api/credentials/figma/bridge', { method: 'DELETE' }),
    onSuccess: data => {
      setBridgeToken(null)
      client.setQueryData(figmaBridgeKey, data)
      setBridgeNotice('已吊销连接码。')
    },
    onError: error => setBridgeNotice(errorMessage(error))
  })

  const save = useMutation({
    mutationFn: () => api<FigmaStatus>('/api/credentials/figma', { method: 'PUT', body: { token: token.trim() } }),
    onSuccess: data => {
      client.setQueryData(figmaKey, data)
      setToken('')
      setNotice('Figma Token 已验证并加密保存在本机受限目录。')
    },
    onError: error => setNotice(errorMessage(error))
  })
  const verify = useMutation({
    mutationFn: () => api<FigmaStatus>('/api/credentials/figma/verify', { method: 'POST', body: {} }),
    onSuccess: data => {
      client.setQueryData(figmaKey, data)
      setNotice('Figma 连接有效。')
    },
    onError: error => setNotice(errorMessage(error))
  })
  const remove = useMutation({
    mutationFn: () => api('/api/credentials/figma', { method: 'DELETE' }),
    onSuccess: () => {
      client.setQueryData<FigmaStatus>(figmaKey, { configured: false, handle: null, email: null, hint: null, updatedAt: null })
      setNotice('已断开 Figma 凭证。')
    },
    onError: error => setNotice(errorMessage(error))
  })

  return <section className={s.credentials}>
    <div className={s.bridgeSection} style={{ marginTop: 0, paddingTop: 0, borderTop: 0 }}>
      <div className={s.credentialsRow}>
        <h4><Terminal size={15} />直连 Figma 桌面插件（推荐 · 免配 config.json）</h4>
        <span className={s.bridgeStatus}>
          <span className={`${s.bridgeDot} ${bridge.data?.connected ? s.bridgeDotOn : ''}`} />
          {bridge.data?.connected ? '已连接' : '未连接'}
        </span>
      </div>
      <p>只需下载插件并在 Figma 导入连接一次，无需安装 Node.js、无需改 <code>config.json</code>、无需重启服务，连接后 AI 对话自动获得 8 个画布读写工具。</p>
      <div className={s.credentialsCard}>
        <div className={s.credentialsRow}>
          <span>{bridge.data?.hasToken ? '当前连接码' : '尚未生成连接码'}</span>
          {bridge.data?.hint && <code className={s.secretMask}>{bridge.data.hint}</code>}
        </div>
        <div className={s.credentialsActions}>
          <button type="button" className={s.credentialBtn} disabled={issueBridge.isPending} onClick={() => issueBridge.mutate()}>
            {issueBridge.isPending ? '生成中…' : bridge.data?.hasToken ? '重置连接码' : '生成连接码'}
          </button>
          {bridge.data?.connected && <button type="button" className={s.credentialBtn} disabled={disconnectBridge.isPending} onClick={() => disconnectBridge.mutate()}>
            断开连接
          </button>}
          {bridge.data?.hasToken && <button type="button" className={s.credentialBtn} disabled={revokeBridge.isPending} onClick={() => revokeBridge.mutate()}>
            吊销连接码
          </button>}
        </div>
      </div>
      {bridgeToken && <CopySnippet label="专属连接码（仅本次显示，请立即复制）" value={bridgeToken} wrap />}
      {bridgeNotice && <p role="status">{bridgeNotice}</p>}
      <CopySnippet label="一键下载 Figma 插件（不含脚本服务）" value={pluginInstallCmd} wrap />
      <ol className={s.bridgeSteps}>
        <li>复制上方指令到终端运行，插件会下载到 <code>~/.ai-studio/figma-bridge/</code>。</li>
        <li>在 Figma 桌面端打开 <b>Plugins → Development → Import plugin from manifest...</b>，选择 <code>manifest.json</code>。</li>
        <li>打开插件，粘贴上方「专属连接码」并点连接，此处显示绿灯「已连接」即可在对话里读写画布。</li>
      </ol>
      <details className={s.bridgeAdvanced}>
        <summary>高级模式：纯本机 stdio MCP 桥接（可选）</summary>
        <div className={s.bridgeAdvancedBody}>
          <p>供离线本机或第三方 MCP 客户端使用，需本机 Node 22+ 并监听 <code>localhost:3055</code>。</p>
          <CopySnippet label="1. 一键安装插件 + server.mjs" value={installCmd} wrap />
          <CopySnippet label="2. config.json → mcpServers 配置片段" value={mcpSnippet} />
        </div>
      </details>
    </div>

    <div className={s.bridgeSection}>
      <h4>Figma REST API Token（可选 · 仅用于只读设计稿链接）</h4>
      {info.data?.configured && <div className={s.credentialsCard}>
        <div className={s.credentialsRow}>
          <span>账号 <b>{info.data.handle}</b>{info.data.email ? ` · ${info.data.email}` : ''}</span>
          <code className={s.secretMask}>{info.data.hint}</code>
        </div>
        <div className={s.credentialsActions}>
          <button type="button" className={s.credentialBtn} disabled={verify.isPending} onClick={() => verify.mutate()}>
            {verify.isPending ? '验证中…' : '验证连接'}
          </button>
          <button type="button" className={s.credentialBtn} disabled={remove.isPending} onClick={() => remove.mutate()}>
            断开 Figma
          </button>
        </div>
      </div>}
      <form className={s.credentialForm} onSubmit={event => {
        event.preventDefault()
        if (token.trim().length >= 10 && !save.isPending) save.mutate()
      }}>
        <label>{info.data?.configured ? '更新 Personal Access Token' : 'Personal Access Token'}
          <input type="password" autoComplete="off" placeholder="粘贴 figd_...（仅保存在服务端 0600 文件）"
            value={token} disabled={save.isPending} onChange={e => setToken(e.target.value)} />
        </label>
        <div className={s.credentialsActions}>
          <button type="submit" className={s.credentialBtn} disabled={token.trim().length < 10 || save.isPending}>
            {save.isPending ? '正在验证并保存…' : info.data?.configured ? '更新并验证' : '验证并连接'}
          </button>
        </div>
        <small>配置后，对话中自动挂载 <code>read_figma_node</code> 只读工具，模型不接触原始 Token。</small>
      </form>
      {notice && <p role="status">{notice}</p>}
    </div>
  </section>
}

function NetworkApiCredentials() {
  const client = useQueryClient()
  const [name, setName] = useState('')
  const [baseUrl, setBaseUrl] = useState('')
  const [headerName, setHeaderName] = useState('Authorization')
  const [token, setToken] = useState('')
  const [notice, setNotice] = useState('')
  const list = useQuery({ queryKey: apisKey, queryFn: ({ signal }) => api<ApiCredential[]>('/api/credentials/apis', { signal }) })

  const add = useMutation({
    mutationFn: () => api<ApiCredential[]>('/api/credentials/apis', {
      method: 'POST',
      body: { name: name.trim(), baseUrl: baseUrl.trim(), headerName: headerName.trim() || 'Authorization', token: token.trim() }
    }),
    onSuccess: data => {
      client.setQueryData(apisKey, data)
      setName('')
      setBaseUrl('')
      setToken('')
      setNotice('凭证已保存（不会在前端或日志回显完整密钥）。')
    },
    onError: error => setNotice(errorMessage(error))
  })
  const remove = useMutation({
    mutationFn: (id: string) => api('/api/credentials/apis/' + encodeURIComponent(id), { method: 'DELETE' }),
    onSuccess: (_res, id) => {
      client.setQueryData<ApiCredential[]>(apisKey, old => (old ?? []).filter(item => item.id !== id))
      setNotice('已删除该凭证。')
    },
    onError: error => setNotice(errorMessage(error))
  })

  return <section className={s.credentials}>
    {!!list.data?.length && <div className={s.apiCredList}>
      {list.data.map(item => <div key={item.id} className={s.apiCredItem}>
        <div>
          <b>{item.name}</b>
          <small>{item.baseUrl} · {item.headerName}: <code className={s.secretMask}>{item.hint}</code></small>
        </div>
        <button type="button" className={s.credentialIconBtn} aria-label={'删除 ' + item.name}
          disabled={remove.isPending} onClick={() => remove.mutate(item.id)}><Trash2 size={15} /></button>
      </div>)}
    </div>}
    <form className={s.credentialForm} onSubmit={event => {
      event.preventDefault()
      if (name.trim() && baseUrl.trim() && token.trim() && !add.isPending) add.mutate()
    }}>
      <div className={s.credentialGrid}>
        <label>凭证名称<input placeholder="例如 stripe-api" value={name} disabled={add.isPending} onChange={e => setName(e.target.value)} /></label>
        <label>请求头<input placeholder="Authorization" value={headerName} disabled={add.isPending} onChange={e => setHeaderName(e.target.value)} /></label>
      </div>
      <label>HTTPS 基础地址<input placeholder="https://api.example.com" value={baseUrl} disabled={add.isPending} onChange={e => setBaseUrl(e.target.value)} /></label>
      <label>密钥 / Token<input type="password" autoComplete="off" placeholder="保存后仅显示脱敏掩码" value={token} disabled={add.isPending} onChange={e => setToken(e.target.value)} /></label>
      <div className={s.credentialsActions}>
        <button type="submit" className={s.credentialBtn} disabled={!name.trim() || !baseUrl.trim() || !token.trim() || add.isPending}>
          {add.isPending ? '保存中…' : '添加凭证'}
        </button>
      </div>
    </form>
    {notice && <p role="status">{notice}</p>}
  </section>
}

type CredentialKey = 'github' | 'figma' | 'network'
interface CredentialEntry {
  id: CredentialKey
  label: string
  description: string
  icon: ReactNode
}

const credentialEntries: readonly CredentialEntry[] = [
  {
    id: 'github',
    label: 'GitHub',
    description: '用于授权账号、列出/新建仓库及导入项目代码。',
    icon: <Github size={17} />
  },
  {
    id: 'figma',
    label: 'Figma',
    description: '连接 Figma 后，AI 可直接读写当前画布，或通过 Token 读取设计稿链接。',
    icon: <Figma size={17} />
  },
  {
    id: 'network',
    label: '网络与 API',
    description: '集中管理外部服务的 HTTPS 接口密钥（本机 0600 隔离保存）。',
    icon: <Globe size={17} />
  }
]

export function CredentialsPanel() {
  const [selected, setSelected] = useState<CredentialKey>('github')
  const githubInfo = useQuery({ queryKey: credentialsKey, queryFn: ({ signal }) => api<Credentials>(endpoint, { signal }) })
  const figmaInfo = useQuery({ queryKey: figmaKey, queryFn: ({ signal }) => api<FigmaStatus>('/api/credentials/figma', { signal }) })
  const figmaBridgeInfo = useQuery({
    queryKey: figmaBridgeKey,
    queryFn: ({ signal }) => api<FigmaBridgeStatus>('/api/credentials/figma/bridge', { signal }),
    refetchInterval: 4000
  })
  const apisInfo = useQuery({ queryKey: apisKey, queryFn: ({ signal }) => api<ApiCredential[]>('/api/credentials/apis', { signal }) })

  const active = credentialEntries.find(item => item.id === selected) ?? credentialEntries[0]
  const figmaBridgeConnected = !!figmaBridgeInfo.data?.connected
  const figmaTokenConfigured = !!figmaInfo.data?.configured
  const connectedMap: Record<CredentialKey, boolean> = {
    github: !!githubInfo.data?.login,
    figma: figmaBridgeConnected || figmaTokenConfigured,
    network: !!apisInfo.data?.length
  }
  const statusMap: Record<CredentialKey, string> = {
    github: connectedMap.github ? '已连接' : '未连接',
    figma: connectedMap.figma ? '已连接' : '未连接',
    network: apisInfo.data?.length ? `${apisInfo.data.length} 项` : '未添加'
  }
  const badgeMap: Record<CredentialKey, string> = {
    github: connectedMap.github ? '@' + githubInfo.data!.login : '未连接',
    figma: figmaBridgeConnected
      ? '插件已连接'
      : figmaTokenConfigured
        ? figmaInfo.data!.handle || '已连接'
        : '未连接',
    network: apisInfo.data?.length ? `已存 ${apisInfo.data.length} 项` : '未添加'
  }

  return <div className={s.credentialsLayout}>
    <nav className={s.credentialsNav} aria-label="凭证列表" role="tablist">
      {credentialEntries.map(item => {
        const isActive = item.id === selected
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
              <i className={s.credentialsDot} data-connected={connectedMap[item.id]} />
              {statusMap[item.id]}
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
        <span className={s.credentialsBadge} data-connected={connectedMap[active.id]}>
          {badgeMap[active.id]}
        </span>
      </header>
      {active.id === 'github' && <GitHubAuthorization />}
      {active.id === 'figma' && <FigmaCredentials />}
      {active.id === 'network' && <NetworkApiCredentials />}
    </div>
  </div>
}

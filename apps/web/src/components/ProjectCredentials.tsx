import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import * as Dialog from '@radix-ui/react-dialog'
import { ExternalLink, KeyRound, X } from 'lucide-react'
import { Glass } from 'open-glass-ui'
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
  }
  return '暂时无法完成，请稍后重试。'
}

function GitHubAuthorization({ auto = false, onSelect, repository, disabled }: {
  auto?: boolean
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
    mutationFn: () => api<Device>(endpoint + '/device', { method: 'POST' }),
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
        const result = await api<Poll>(endpoint + '/device/poll', { method: 'POST', signal: controller.signal })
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
  return <section className={s.credentials}>
    {info.isError && <button type="button" onClick={() => void info.refetch()}>读取失败，重试</button>}
    {info.data && !info.data.configured && <p>管理员需要在服务端配置 GitHub App，并在 GitHub 启用设备授权。</p>}
    {info.data?.configured && !device && <button type="button" disabled={disabled || start.isPending} onClick={() => start.mutate()}>
      {start.isPending ? '正在获取设备码…' : login ? '重新授权 GitHub' : '授权 GitHub'}
    </button>}
    {device && <>
      <p>在 GitHub 输入下面的设备码并确认授权。</p>
      <code className={s.deviceCode}>{device.code}</code>
      <a href={device.url} target="_blank" rel="noopener noreferrer">前往 GitHub 授权 <ExternalLink size={14} /></a>
      <p role="status">等待 GitHub 确认…</p>
    </>}
    {ready && <p>当前 GitHub 账号 @{login}</p>}
    {ready && !onSelect && <button type="button" disabled={disconnect.isPending} onClick={() => disconnect.mutate()}>断开 GitHub</button>}
    {ready && onSelect && <>
      {repos.isPending && <p role="status">正在读取可访问的仓库…</p>}
      {repos.isError && <p role="alert">{errorMessage(repos.error)} <button type="button" onClick={() => void repos.refetch()}>重试</button></p>}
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

export function GitHubRepositoryPicker({ repository, onSelect, disabled }: {
  repository: GitHubRepository | null
  onSelect(repo: GitHubRepository | null): void
  disabled: boolean
}) {
  return <GitHubAuthorization auto repository={repository} onSelect={onSelect} disabled={disabled} />
}

export function ProjectCredentials() {
  const [open, setOpen] = useState(false)
  return <Dialog.Root open={open} onOpenChange={setOpen}>
    <Dialog.Trigger className={s.credentialsTrigger}><KeyRound size={16} />我的凭证</Dialog.Trigger>
    <Dialog.Portal>
      <Dialog.Overlay className={s.overlay} />
      <Dialog.Content asChild>
        <Glass material="frosted" className={s.dialog}>
          <Dialog.Title>我的凭证</Dialog.Title>
          <Dialog.Description>管理用于导入仓库的 GitHub 账号授权。</Dialog.Description>
          <Dialog.Close className={s.close} aria-label="关闭"><X size={19} /></Dialog.Close>
          <GitHubAuthorization />
        </Glass>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>
}

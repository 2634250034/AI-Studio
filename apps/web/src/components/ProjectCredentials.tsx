import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import * as Dialog from '@radix-ui/react-dialog'
import { ExternalLink, KeyRound, X } from 'lucide-react'
import { Glass } from 'open-glass-ui'
import type { Project } from '@studio/shared'
import { api, ApiError } from '../api'
import { GlassSelect } from './GlassSelect'
import s from './library.module.scss'

type Binding = { repository: string; baseBranch: string; login?: string }
type Credentials = { configured: boolean; projects: Record<string, Binding> }
type Device = { code: string; expiresAt: number; intervalMs: number; url: string }
type Poll = { status: 'pending'; intervalMs: number } | { status: 'ready'; login: string } | { status: 'denied' | 'expired' }
const endpoint = '/api/projects/credentials/github'

function errorMessage(error: unknown) {
  if (error instanceof ApiError) {
    if (error.code === 'GITHUB_APP_ACCESS_DENIED') return '这个 GitHub 账号或 App 安装没有仓库写权限。'
    if (error.code === 'GIT_NOT_REPOSITORY' || error.code === 'GITHUB_REPOSITORY_MISMATCH' || error.code === 'INVALID_GITHUB_URL') {
      return '请选择已配置 GitHub origin 的本地项目。'
    }
    if (error.code === 'GITHUB_APP_KEY_INVALID') return '服务端 GitHub App 私钥无法读取，请检查配置。'
    if (error.code === 'GITHUB_DEVICE_FAILED') return 'GitHub 授权失败或已过期，请重新绑定。'
  }
  return '暂时无法完成，请稍后重试。'
}

export function ProjectCredentials({ projects }: { projects: Project[] }) {
  const [open, setOpen] = useState(false)
  const [device, setDevice] = useState<Device | null>(null)
  const [login, setLogin] = useState('')
  const [project, setProject] = useState('')
  const [notice, setNotice] = useState('')
  const client = useQueryClient()
  const info = useQuery({ queryKey: ['project-github-credentials'], enabled: open,
    queryFn: ({ signal }) => api<Credentials>(endpoint, { signal }) })
  const start = useMutation({
    mutationFn: () => api<Device>(endpoint + '/device', { method: 'POST' }),
    onMutate: () => { setNotice(''); setDevice(null); setLogin('') },
    onSuccess: setDevice,
    onError: error => setNotice(errorMessage(error))
  })
  const bind = useMutation({
    mutationFn: () => api<Binding>(endpoint + '/' + project, { method: 'PUT' }),
    onSuccess: result => {
      setNotice('已绑定 ' + result.repository)
      void client.invalidateQueries({ queryKey: ['project-github-credentials'] })
    },
    onError: error => setNotice(errorMessage(error))
  })

  useEffect(() => {
    if (!open || !device || login) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    function schedule(ms: number) { timer = setTimeout(() => { void poll() }, ms) }
    async function poll() {
      if (Date.now() >= device!.expiresAt) {
        setDevice(null)
        setNotice('设备码已过期，请重新绑定。')
        return
      }
      try {
        const result = await api<Poll>(endpoint + '/device/poll', { method: 'POST', signal: controller.signal })
        if (controller.signal.aborted) return
        if (result.status === 'pending') schedule(result.intervalMs)
        else if (result.status === 'ready') { setLogin(result.login); setDevice(null); setNotice('') }
        else {
          setDevice(null)
          setNotice(result.status === 'denied' ? 'GitHub 授权已取消。' : '设备码已过期，请重新绑定。')
        }
      } catch {
        if (!controller.signal.aborted) schedule(device!.intervalMs)
      }
    }
    schedule(device.intervalMs)
    return () => { clearTimeout(timer); controller.abort() }
  }, [open, device, login])

  return <Dialog.Root open={open} onOpenChange={setOpen}>
    <Dialog.Trigger className={s.credentialsTrigger}><KeyRound size={16} />我的凭证</Dialog.Trigger>
    <Dialog.Portal>
      <Dialog.Overlay className={s.overlay} />
      <Dialog.Content asChild>
        <Glass material="frosted" className={s.dialog}>
          <Dialog.Title>我的凭证</Dialog.Title>
          <Dialog.Description>绑定 GitHub 仓库，供本地项目提交和交付。</Dialog.Description>
          <Dialog.Close className={s.close} aria-label="关闭"><X size={19} /></Dialog.Close>
          <section className={s.credentials}>
            <h3>GitHub</h3>
            {info.isError && <button onClick={() => void info.refetch()}>读取失败，重试</button>}
            {info.data && !info.data.configured && <p>管理员需要先在服务端配置 GitHub App 的 Client ID，并在 GitHub 启用设备授权。</p>}
            {info.data?.configured && !login && !device &&
              <button disabled={start.isPending} onClick={() => start.mutate()}>{start.isPending ? '正在获取设备码…' : '绑定 GitHub'}</button>}
            {device && <>
              <p>复制下面的设备码，到 GitHub 输入并确认授权。</p>
              <code className={s.deviceCode}>{device.code}</code>
              <a href={device.url} target="_blank" rel="noopener noreferrer">前往 GitHub 授权 <ExternalLink size={14} /></a>
              <p role="status">等待 GitHub 确认…</p>
              <button onClick={() => start.mutate()} disabled={start.isPending}>重新获取设备码</button>
            </>}
            {login && <>
              <p>已授权 @{login}。绑定时使用本地项目的 GitHub origin。</p>
              <GlassSelect label="本地项目" value={project} placeholder="选择要绑定的项目"
                options={projects.map(item => ({ value: item.id, label: item.name }))} onChange={setProject} />
              <button disabled={!project || bind.isPending} onClick={() => bind.mutate()}>绑定所选项目</button>
            </>}
            {notice && <p role="status">{notice}</p>}
            {projects.some(item => info.data?.projects[item.id]) && <ul>
              {projects.flatMap(item => {
                const value = info.data?.projects[item.id]
                return value ? [<li key={item.id}>{item.name} · {value.repository} · {value.baseBranch}</li>] : []
              })}
            </ul>}
          </section>
        </Glass>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>
}

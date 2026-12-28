import { GitHubRepositoryPicker, type GitHubRepository } from '../../components/ProjectCredentials'
import { GlassSelect } from '../../components/GlassSelect'
import { useRef, useState } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import * as Dialog from '@radix-ui/react-dialog'
import { Bot, FileUp, FolderOpen, FolderUp, Github } from 'lucide-react'
import { executionLabels, executionMode, type ReviewMode } from '@studio/shared'
import type { BotChoice, Project, ProjectOptions } from '@studio/shared'
import { animalImage } from '../bots/Avatar'
import { api, ApiError } from '../../api'
import s from './repositories.module.scss'

const modes = { clone: 'GitHub', upload: '本地上传', directory: '本机目录' } as const
const errors: Record<string, string> = {
  GITHUB_DEVICE_FAILED: 'GitHub 授权已失效，请重新授权后导入。',
  GITHUB_APP_ACCESS_DENIED: 'GitHub App 或账号没有此仓库的访问权限。',
  GITHUB_REPOSITORY_MISMATCH: '请选择 GitHub 仓库后重试。',
  BOT_UNAVAILABLE: '此 Bot 无法用于新项目，请重新选择。',
  INVALID_BRANCH: '基线分支名称无效，请填写短分支名，例如 main 或 release/v1。',
  GIT_INIT_FAILED: 'Git 初始化失败，请检查目录权限和 Git 安装。',
  GIT_TOO_LARGE: '文件超出可安全检查的大小，请启用大文件保护或手动处理。',
  INVALID_PROJECT_PATH: '请填写服务器上可访问的目录绝对路径。',
  PROJECT_EXISTS: '目录已添加，请返回选择已有项目。',
  INVALID_GITHUB_URL: '请检查 GitHub 仓库地址，不能包含凭据、分支或查询参数。',
  PREVIEW_CLONE_DISABLED: '离线演示不连接 GitHub。可试用本地上传。',
  IMPORT_BUSY: '正在处理其他导入，请稍后再试。',
  IMPORT_TIMEOUT: '导入超时，请稍后再试。',
  GITHUB_CLONE_FAILED: '克隆失败，请确认仓库公开、基线分支存在、网络可用且服务器已安装 Git。',
  UPLOAD_LIMIT: '最多 1000 个文件，合计不超过 50 MiB。',
  INVALID_UPLOAD: '请移除重复或不安全的文件后重试。',
  SENSITIVE_FILE: '检测到可能含有凭据的文件，已停止上传。请移除后重新选择。'
}
const blocked = /^(?:\..*|node_modules|dist|coverage|config(?:\..*)?\.json|id_(?:rsa|ecdsa|ed25519|dsa).*|credentials?.*|secrets?(?:\..*)?|.*\.(?:pem|key|p12|pfx|jks|keystore|env|db|sqlite\d?)(?:-.*)?)$/i
const credential = /-----BEGIN [\w ]*PRIVATE KEY-----|gh[pousr]_[a-z0-9]{30,}|github_pat_[a-z0-9_]{30,}|sk-[a-z0-9_-]{30,}|(?:api[_-]?key|client[_-]?secret|password|access[_-]?token)["']?\s*[:=]\s*["'][^\s"'<]{8,}["']/i

interface Entry { file: File; path: string }

function selectionEntries(entries: Entry[], trusted = false) {
  const items: Entry[] = []
  let size = 0
  for (const entry of entries) {
    const file = entry.file
    const segments = (file.webkitRelativePath || file.name).split('/')
    if (!trusted && segments.some(part => blocked.test(part))) continue
    const path = entry.path
    size += file.size
    if (!trusted && (items.length >= 1000 || size > 50 * 1024 ** 2)) {
      return { items: [], skipped: 0, error: errors.UPLOAD_LIMIT }
    }
    items.push({ file, path })
  }
  return { items, skipped: entries.length - items.length, error: items.length ? '' : '没有可上传的文件。' }
}

function selection(files: FileList, trusted = false) {
  const entries = Array.from(files, file => {
    const segments = (file.webkitRelativePath || file.name).split('/')
    return { file, path: (file.webkitRelativePath ? segments.slice(1) : segments).join('/') }
  })
  return selectionEntries(entries, trusted)
}

interface Props {
  admin: boolean
  preview: boolean
  onCreated(project: Project): void
  onCancel?(): void
}

export function ProjectImport({ admin, preview, onCreated, onCancel }: Props) {
  const [permission, setPermission] = useState<ReviewMode>('auto')
  const [mode, setMode] = useState<keyof typeof modes>('upload')
  const [botId, setBotId] = useState('')
  const [initialize, setInitialize] = useState(false)
  const [protect, setProtect] = useState(true)
  const [trusted, setTrusted] = useState(false)
  const [trustOpen, setTrustOpen] = useState(false)
  const [branch, setBranch] = useState('')
  const bots = useQuery({ queryKey: ['bots', 'assignable'],
    queryFn: ({ signal }) => api<BotChoice[]>('/api/bots/assignable', { signal }) })
  const bot = bots.data?.find(item => item.id === botId)
  const [name, setName] = useState('')
  const [repo, setRepo] = useState<GitHubRepository | null>(null)
  const [url, setUrl] = useState('')
  const [path, setPath] = useState('')
  const [files, setFiles] = useState<ReturnType<typeof selection>>({ items: [], error: '', skipped: 0 })
  const [selectedEntries, setSelectedEntries] = useState<Entry[]>([])
  const folder = useRef<HTMLInputElement>(null)
  const multiple = useRef<HTMLInputElement>(null)
  const create = useMutation({
    retry: false,
    mutationFn: async () => {
      const title = name.trim()
      const options: ProjectOptions = {
        ...(admin && !preview && { executionMode: permission }),
        defaultBotId: botId || null, initializeGit: mode !== 'clone' && initialize,
        baselineBranch: branch.trim() || null, protectLargeFiles: protect, trusted
      }
      if (mode === 'directory') return api<Project>('/api/projects', {
        method: 'POST', body: { ...options, name: title, path: path.trim() }
      })
      if (mode === 'clone' && admin) {
        if (!repo) throw new ApiError('GITHUB_REPOSITORY_MISMATCH', 400)
        return api<Project>('/api/projects/github-import', {
          method: 'POST', body: { ...options, name: title, repository: repo.name, installationId: repo.installationId }
        })
      }
      if (mode === 'clone') return api<Project>('/api/projects/clone', {
        method: 'POST', body: { ...options, name: title, url: url.trim() }
      })
      const form = new FormData()
      form.append('name', title)
      form.append('options', JSON.stringify(options))
      for (const entry of files.items) {
        if (!trusted && credential.test(await entry.file.text())) throw new ApiError('SENSITIVE_FILE', 400)
        form.append('files', entry.file, encodeURIComponent(entry.path))
      }
      return api<Project>('/api/projects/upload', { method: 'POST', body: form })
    }
  })
  function pick(input: HTMLInputElement) {
    if (!input.files?.length) return
    create.reset()
    const chosen = selection(input.files, true)
    setSelectedEntries(chosen.items)
    setFiles(trusted ? chosen : selectionEntries(chosen.items, false))
    if (!trusted) setTrustOpen(true)
    if (!name.trim() && chosen.items.length) {
      const first = chosen.items[0].file
      setName((first.webkitRelativePath.split('/')[0] || first.name).slice(0, 120))
    }
    input.value = ''
  }

  const canSubmit = name.trim() && (!botId || bot) && (mode === 'clone' ? !preview && (admin ? repo : url.trim())
    : mode === 'upload' ? !!files.items.length : admin && path.trim())
  const code = create.error instanceof ApiError ? create.error.code : ''

  return <form className={s.importForm} onSubmit={e => {
    e.preventDefault()
    if (canSubmit && !create.isPending) create.mutate(undefined, { onSuccess: onCreated })
  }}>
    <div className={s.tabs} role="group" aria-label="项目来源">
      {(Object.keys(modes) as (keyof typeof modes)[]).map(key =>
        (admin || key !== 'directory') && <button type="button" key={key} aria-pressed={key === mode}
          disabled={create.isPending} onClick={() => { setMode(key); create.reset() }}>{modes[key]}</button>)}
    </div>
    <label>项目名称<input required maxLength={120} value={name} placeholder="输入名称"
      disabled={create.isPending} onChange={e => setName(e.target.value)} /></label>
    {mode === 'clone' && admin && <GitHubRepositoryPicker repository={repo} disabled={create.isPending}
      onSelect={item => {
        setRepo(item)
        if (item) {
          setName(item.name.split('/').at(-1) ?? item.name)
          setBranch(item.defaultBranch)
        }
      }} />}
    {mode === 'clone' && !admin && <>
      <label>公开仓库地址<input value={url} placeholder="https://github.com/owner/repo"
        required maxLength={256} disabled={preview || create.isPending} onChange={e => setUrl(e.target.value.trim())} /></label>
      <p>{preview ? errors.PREVIEW_CLONE_DISABLED : '克隆公开仓库并保留提交记录。请勿填写令牌或密码。'}</p>
    </>}
    {mode === 'directory' && <>
      <label>本机目录<input required value={path} maxLength={4096} placeholder="服务器上的绝对路径"
        disabled={create.isPending} onChange={e => setPath(e.target.value)} /></label>
      <p>关联已有目录。项目成员可以查看此仓库的 Git 提交记录。</p>
    </>}
    {mode === 'upload' && <>
      <div className={s.files}>
        <input hidden type="file" multiple ref={folder} aria-label="上传文件夹"
          {...{ webkitdirectory: '' }} onChange={e => pick(e.currentTarget)} />
        <input hidden type="file" multiple ref={multiple} aria-label="上传多个文件" onChange={e => pick(e.currentTarget)} />
        <button type="button" disabled={create.isPending} onClick={() => folder.current?.click()}>
          <FolderUp size={18} />选择文件夹</button>
        <button type="button" disabled={create.isPending} onClick={() => multiple.current?.click()}>
          <FileUp size={18} />选择文件</button>
      </div>
      <p>{trusted ? '信任项目模式：保留完整目录结构，包括隐藏文件、密钥、Token、SSH 和配置文件。内容会保存到本机项目目录。' : '安全模式会排除隐藏文件、Git 历史、依赖目录和常见凭据文件。'}</p>
      {!trusted && <p>{errors.UPLOAD_LIMIT}</p>}
      {preview && <p>演示上传仅临时保存，退出服务后清理。</p>}
      {files.error && <p role="alert">{files.error}</p>}
      {!!files.items.length && <details>
        <summary><FolderOpen size={15} />已选 {files.items.length} 个文件{files.skipped > 0 && '，已排除 ' + files.skipped + ' 个'}</summary>
        <ul>{files.items.map((entry, i) => <li key={i}>{entry.path}</li>)}</ul>
      </details>}
    </>}
    <div className={s.settings}>
      {admin && !preview && <label className={s.fullWidth}>开发权限
        <GlassSelect<ReviewMode> label="开发权限" value={permission} onChange={setPermission} disabled={create.isPending}
          options={executionMode.options.map(value => ({ value, label: executionLabels[value] }))} />
        <small>{permission === 'auto' ? '允许模型和 Bot 在项目内自动改删文件并运行命令，仅用于可信项目。' :
          permission === 'manual' ? '写入和执行命令前逐次确认。' : '仅查看和搜索项目。'}</small>
      </label>}
      <label>默认 Bot
        <GlassSelect label="默认 Bot" value={botId} disabled={create.isPending} onChange={setBotId}
          options={[{ value: '', label: '不使用 Bot · 默认模型', icon: <Bot size={16} /> },
            ...(bots.data ?? []).map(item => ({
              value: item.id, label: item.name, hint: item.title,
              icon: <img src={animalImage(item.avatar)} alt="" width="24" height="24" />
            }))]} />
      </label>
      <label>基线分支<input value={branch} maxLength={200} disabled={create.isPending}
        placeholder={mode === 'clone' ? '仓库默认分支' : initialize ? 'main' : '可选，例如 main'}
        onChange={e => setBranch(e.target.value)} /></label>
    </div>
    {bots.isError && <p role="alert">Bot 列表读取失败，仍可使用默认模型。<button type="button" onClick={() => bots.refetch()}>重试</button></p>}
    {bot && <p>将授权此 Bot 参与新项目，项目记忆从空白开始。</p>}
    <fieldset className={s.gitOptions} disabled={create.isPending}>
      <label><input type="checkbox" disabled={mode === 'clone'} checked={mode !== 'clone' && initialize}
        onChange={e => setInitialize(e.target.checked)} />
        <span>初始化本地 Git<small>{mode === 'clone' ? '沿用克隆的 Git 仓库，基线留空时使用远端默认分支。'
          : '仅在目录还没有仓库时创建，并首次提交可纳入的文件。已有仓库不切换分支。'}</small></span>
      </label>
      <label><input type="checkbox" checked={protect} onChange={e => setProtect(e.target.checked)} />
        <span>大文件保护<small>提交时自动忽略并移出超过 10 MiB 的暂存文件，保留本地文件。</small></span>
      </label>
    </fieldset>
    {create.isError && <p role="alert">{errors[code] ?? '导入失败，请检查输入与服务连接。'}</p>}
    <footer>
      {onCancel && <button type="button" disabled={create.isPending} onClick={onCancel}>返回项目</button>}
      <button className={s.submit} disabled={!canSubmit || create.isPending}>
        {create.isPending ? '导入中…' : mode === 'clone' ? '克隆并创建' : mode === 'upload' ? '上传并创建' : '关联并创建'}
      </button>
    </footer>
    <Dialog.Root open={trustOpen} onOpenChange={value => {
      setTrustOpen(value)
      if (!value && !trusted && selectedEntries.length) setFiles(selectionEntries(selectedEntries, false))
    }}>
      <Dialog.Portal>
        <Dialog.Overlay className={s.overlay} />
        <Dialog.Content className={s.trustDialog} aria-describedby={undefined}>
          <Dialog.Title>信任这个项目并上传完整文件？</Dialog.Title>
          <Dialog.Description>信任模式会允许上传和后续 AI 工具读取项目中的密钥、Token、SSH、隐藏文件和配置文件。仅对你完全信任的项目使用。</Dialog.Description>
          <label><input type="checkbox" checked={trusted} onChange={event => {
            const value = event.target.checked
            setTrusted(value)
            if (selectedEntries.length) setFiles(selectionEntries(selectedEntries, value))
          }} />我确认这是可信项目</label>
          <div><Dialog.Close>取消</Dialog.Close><button type="button" disabled={!trusted} onClick={() => {
            setTrustOpen(false)
          }}>继续上传</button></div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  </form>
}

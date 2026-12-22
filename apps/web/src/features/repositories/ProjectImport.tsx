import { useRef, useState } from 'react'
import { useMutation } from '@tanstack/react-query'
import { FileUp, FolderOpen, FolderUp, Github } from 'lucide-react'
import type { Project } from '@studio/shared'
import { api, ApiError } from '../../api'
import s from './repositories.module.scss'

const modes = { clone: 'GitHub 克隆', upload: '本地上传', directory: '本机目录' } as const
const errors: Record<string, string> = {
  INVALID_PROJECT_PATH: '请填写服务器上可访问的目录绝对路径。',
  PROJECT_EXISTS: '目录已添加，请返回选择已有项目。',
  INVALID_GITHUB_URL: '请检查 GitHub 仓库地址，不能包含凭据、分支或查询参数。',
  PREVIEW_CLONE_DISABLED: '离线演示不连接 GitHub。可试用本地上传。',
  IMPORT_BUSY: '正在处理其他导入，请稍后再试。',
  IMPORT_TIMEOUT: '导入超时，请稍后再试。',
  GITHUB_CLONE_FAILED: '克隆失败，请确认仓库公开、网络可用且服务器已安装 Git。',
  UPLOAD_LIMIT: '最多 1000 个文件，单个文件不超过 10 MB，合计不超过 50 MB。',
  INVALID_UPLOAD: '请移除重复或不安全的文件后重试。',
  SENSITIVE_FILE: '检测到可能含有凭据的文件，已停止上传。请移除后重新选择。'
}
const blocked = /^(?:\..*|node_modules|dist|coverage|config(?:\..*)?\.json|id_(?:rsa|ecdsa|ed25519|dsa).*|credentials?.*|secrets?(?:\..*)?|.*\.(?:pem|key|p12|pfx|jks|keystore|env|db|sqlite\d?)(?:-.*)?)$/i
const credential = /-----BEGIN [\w ]*PRIVATE KEY-----|gh[pousr]_[a-z0-9]{30,}|github_pat_[a-z0-9_]{30,}|sk-[a-z0-9_-]{30,}|(?:api[_-]?key|client[_-]?secret|password|access[_-]?token)["']?\s*[:=]\s*["'][^\s"'<]{8,}["']/i

interface Entry { file: File; path: string }

function selection(files: FileList) {
  const items: Entry[] = []
  let size = 0
  for (const file of files) {
    const segments = (file.webkitRelativePath || file.name).split('/')
    if (segments.some(part => blocked.test(part))) continue
    const path = (file.webkitRelativePath ? segments.slice(1) : segments).join('/')
    size += file.size
    if (items.length >= 1000 || file.size > 10 * 1024 ** 2 || size > 50 * 1024 ** 2) {
      return { items: [], skipped: 0, error: errors.UPLOAD_LIMIT }
    }
    items.push({ file, path })
  }
  return { items, skipped: files.length - items.length, error: items.length ? '' : '没有可上传的文件。' }
}

interface Props {
  admin: boolean
  preview: boolean
  onCreated(project: Project): void
  onCancel?(): void
}

export function ProjectImport({ admin, preview, onCreated, onCancel }: Props) {
  const [mode, setMode] = useState<keyof typeof modes>(preview ? 'upload' : 'clone')
  const [name, setName] = useState('')
  const [url, setUrl] = useState('')
  const [path, setPath] = useState('')
  const [files, setFiles] = useState<ReturnType<typeof selection>>({ items: [], error: '', skipped: 0 })
  const folder = useRef<HTMLInputElement>(null)
  const multiple = useRef<HTMLInputElement>(null)
  const create = useMutation({
    retry: false,
    mutationFn: async () => {
      const title = name.trim()
      if (mode === 'directory') return api<Project>('/api/projects', {
        method: 'POST', body: { name: title, path: path.trim() }
      })
      if (mode === 'clone') return api<Project>('/api/projects/clone', {
        method: 'POST', body: { name: title, url: url.trim() }
      })
      const form = new FormData()
      form.append('name', title)
      for (const entry of files.items) {
        if (credential.test(await entry.file.text())) throw new ApiError('SENSITIVE_FILE', 400)
        form.append('files', entry.file, encodeURIComponent(entry.path))
      }
      return api<Project>('/api/projects/upload', { method: 'POST', body: form })
    }
  })
  function pick(input: HTMLInputElement) {
    if (!input.files?.length) return
    create.reset()
    const chosen = selection(input.files)
    setFiles(chosen)
    if (!name.trim() && chosen.items.length) {
      const first = chosen.items[0].file
      setName((first.webkitRelativePath.split('/')[0] || first.name).slice(0, 120))
    }
    input.value = ''
  }

  const canSubmit = name.trim() && (mode === 'clone' ? !preview && url.trim()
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
    {mode === 'clone' && <>
      <label>公开仓库地址<input value={url} placeholder="https://github.com/owner/repo"
        required maxLength={256} disabled={preview || create.isPending} onChange={e => setUrl(e.target.value.trim())} /></label>
      <p>{preview ? errors.PREVIEW_CLONE_DISABLED : '克隆公开仓库的默认分支并保留提交记录。请勿填写令牌或密码。'}</p>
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
      <p>保留文件夹结构，排除隐藏文件、Git 历史、依赖目录和常见凭据文件。上传前请自行检查敏感信息。</p>
      <p>{errors.UPLOAD_LIMIT}</p>
      {preview && <p>演示上传仅临时保存，退出服务后清理。</p>}
      {files.error && <p role="alert">{files.error}</p>}
      {!!files.items.length && <details>
        <summary><FolderOpen size={15} />已选 {files.items.length} 个文件{files.skipped > 0 && '，已排除 ' + files.skipped + ' 个'}</summary>
        <ul>{files.items.map((entry, i) => <li key={i}>{entry.path}</li>)}</ul>
      </details>}
    </>}
    {create.isError && <p role="alert">{errors[code] ?? '导入失败，请检查输入与服务连接。'}</p>}
    <footer>
      {onCancel && <button type="button" disabled={create.isPending} onClick={onCancel}>返回项目</button>}
      <button className={s.submit} disabled={!canSubmit || create.isPending}>
        {create.isPending ? '导入中…' : mode === 'clone' ? '克隆并创建' : mode === 'upload' ? '上传并创建' : '关联并创建'}
      </button>
    </footer>
  </form>
}

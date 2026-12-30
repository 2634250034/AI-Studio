import { GlassSelect } from '../../components/GlassSelect'
import { useContext, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Copy, ExternalLink, Monitor, Play, RefreshCw, Smartphone, Square, TabletSmartphone } from 'lucide-react'
import { Glass } from 'open-glass-ui'
import { z } from 'zod'
import { Account } from '../../account'
import { api, ApiError } from '../../api'
import { LoadingState } from '../../components/LoadingState'
import s from './preview.module.scss'

export const previewSchema = z.object({
  commands: z.array(z.string()), name: z.string().nullable(), local: z.boolean(),
  state: z.enum(['idle', 'starting', 'running', 'stopping', 'error']), error: z.string().nullable(),
  startedAt: z.number().nullable(), expiresAt: z.number().nullable(),
  url: z.string().regex(/^(?:http:\/\/[a-f0-9]{40}\.localhost:\d{1,5}\/|\/preview-view\/[A-Za-z0-9_-]{16,128}\/)$/).nullable()
})
type Status = z.infer<typeof previewSchema>

const states = { idle: '未启动', starting: '启动中', running: '运行中', stopping: '停止中', error: '已停止' }
const descriptions: Record<string, string> = {
  START_FAILED: '启动失败，请管理员检查预览命令、项目依赖与入口文件。',
  EXITED: '预览进程已退出，可以重新启动。',
  START_TIMEOUT: '启动超时，请确认入口监听指定的本机端口，且首页可以访问。',
  PUBLIC_LISTENER: '检测到服务未限制在本机，已停止。',
  RUNTIME_LIMIT: '本次预览已到运行时限，可以重新启动。',
  REVOKED: '权限已变更，请重新打开项目。',
  PREVIEW_BUSY: '项目正在切换运行状态，请稍后重试。',
  PREVIEW_LIMIT: '本机并行预览已达上限，请先停止不用的预览。',
  PREVIEW_UNSAFE: '预览命令或访问地址不符合本机运行要求。',
  PREVIEW_NOT_CONFIGURED: '预览入口未获授权，请刷新页面。',
  NOT_FOUND: '无法访问该项目，请重新选择项目。'
}

const modes = [
  ['web', 'Web', Monitor], ['h5', 'H5', TabletSmartphone], ['mobile', '移动端', Smartphone]
] as const
type Mode = typeof modes[number][0]

function explain(error: unknown) {
  return (error instanceof ApiError && descriptions[error.code]) || '无法连接预览服务，请重试。'
}

function Empty({ projectId, local }: { projectId: string; local: boolean }) {
  const admin = useContext(Account)?.user.admin
  const [copied, setCopied] = useState(false)
  return <div className={s.empty}>
    <Monitor size={28} />
    <h2>{local ? '尚未配置预览' : '请从本机打开预览'}</h2>
    <p>{!local ? '预览服务只在运行工作台的电脑上开放，请从该电脑的本地入口（http://127.0.0.1:8787）访问。'
      : admin ? '未检测到 package.json 的 dev/preview/start 脚本、server.js 或 index.html。也可在服务端 config.json 的 previewCommands 手动绑定。'
        : '请联系管理员为此项目授权预览命令。'}</p>
    {admin && local && <>
      <code>{projectId}</code>
      <button onClick={async () => {
        try { await navigator.clipboard.writeText(projectId); setCopied(true) }
        catch { setCopied(false) }
      }}><Copy size={15} />{copied ? '已复制' : '复制项目 ID'}</button>
    </>}
  </div>
}

function Preview({ projectId }: { projectId: string }) {
  const [choice, setChoice] = useState('')
  const [mode, setMode] = useState<Mode>('web')
  const [revision, reload] = useState(0)
  const client = useQueryClient()
  const path = '/api/projects/' + encodeURIComponent(projectId) + '/preview'
  const key = ['preview', projectId]
  const query = useQuery({
    queryKey: key,
    queryFn: async ({ signal }) => previewSchema.parse(await api(path, { signal })),
    refetchInterval: ({ state }) => {
      if (state.error || !state.data?.commands.length) return false
      if (state.data.state === 'starting' || state.data.state === 'stopping') return 800
      return state.data.state === 'running' ? 4000 : 15000
    },
    refetchOnWindowFocus: true, retry: false, staleTime: 0, gcTime: 5 * 60_000
  })
  const control = useMutation({
    mutationFn: async (action: { start: string } | { stop: true }) => {
      const result = 'start' in action
        ? await api(path + '/start', { method: 'POST', body: { name: action.start } })
        : await api(path + '/stop', { method: 'POST', body: {} })
      return previewSchema.parse(result)
    },
    retry: false,
    onMutate: () => client.cancelQueries({ queryKey: key }),
    onSuccess: (data: Status) => client.setQueryData(key, data),
    onError: () => client.invalidateQueries({ queryKey: key })
  })
  const status = query.data
  if (query.isError || !status) return query.isError
    ? <div className={s.empty} role="status"><p>{explain(query.error)}</p><button onClick={() => query.refetch()}>重试</button></div>
    : <LoadingState variant="page" label="读取项目预览" />
  if (!status.commands.length) return <Empty projectId={projectId} local={true} />

  const active = status.state === 'running' || status.state === 'starting'
  const running = status.state === 'running' && status.url
  const locked = control.isPending || status.state === 'stopping'
  const stopping = status.state === 'stopping'
  const showStop = active || stopping
  const selected = (active && status.name) || (status.commands.includes(choice) ? choice : status.commands[0])
  const failure = status.error && (descriptions[status.error] ?? '预览已停止。')
  return <div className={s.page}>
    <div className={s.toolbar}>
      <div className={s.row}>
        {status.commands.length > 1 ? <GlassSelect label="预览入口" variant="pill" className={s.command}
          value={selected} disabled={active || locked} icon={<Monitor size={15} />} onChange={setChoice}
          options={status.commands.map(name => ({ value: name, label: name }))} /> : <strong title={selected}>{selected}</strong>}
        <span role="status" className={s.status} data-state={status.state}>{states[status.state]}</span>
      </div>
      <Glass material="regular" className={s.modes} role="group" aria-label="预览尺寸">
        {modes.map(([id, name, Icon]) => <button aria-pressed={mode === id} key={id} onClick={() => setMode(id)}>
          <Icon size={15} />{name}
        </button>)}
      </Glass>
      <div className={s.row}>
        {running && <>
          <button aria-label="刷新预览" title="刷新预览" onClick={() => reload(n => n + 1)}><RefreshCw size={16} /></button>
          <a href={status.url!} aria-label="在新标签页打开预览" title="在新标签页打开预览" target="_blank" rel="noopener noreferrer"><ExternalLink size={16} /></a>
        </>}
        <button className={s.run} data-action={showStop ? 'stop' : 'start'} disabled={locked} onClick={() => control.mutate(active ? { stop: true } : { start: selected })}>
          {showStop ? <><Square size={12} fill="currentColor" />{stopping ? '停止中…' : '停止预览'}</> : <><Play size={13} fill="currentColor" />启动预览</>}
        </button>
      </div>
    </div>
    {control.isError && <p role="alert">{explain(control.error)}</p>}
    <div className={s.canvas} data-mode={mode}>
      {running ? <div className={s.device}>
        <iframe key={revision}
          sandbox={status.url!.startsWith('/preview-view/') ? 'allow-scripts allow-forms' : 'allow-scripts allow-same-origin'}
          referrerPolicy="no-referrer"
          title="项目页面预览" src={status.url!} />
      </div> : <div className={s.empty}>
        <Monitor size={28} />
        <h2>{active ? '正在启动项目…' : locked ? '正在切换服务状态…' : '项目预览'}</h2>
        <p>{failure || (active ? '等待本地页面就绪。' : '点击启动预览，在本机运行管理员授权的入口。')}</p>
      </div>}
    </div>
    <p className={s.hint}>项目成员共享服务。{status.expiresAt && active
      ? '预计 ' + new Date(status.expiresAt).toLocaleString('zh-CN') + ' 自动停止。' : ''}
      {mode !== 'web' && '当前为浏览器尺寸预览。'}</p>
  </div>
}

export function PreviewPage({ projectId }: { projectId: string }) {
  return <Preview key={projectId} projectId={projectId} />
}

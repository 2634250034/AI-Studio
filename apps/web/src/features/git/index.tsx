import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { CheckCircle2, Download, GitBranch, GitCommitHorizontal, Minus, Plus, RefreshCw } from 'lucide-react'
import { Glass } from 'open-glass-ui'
import { LoadingState } from '../../components/LoadingState'
import type { Project } from '@studio/shared'
import { api } from '../../api'
import { CommitHistory } from '../repositories'
import { DiffView } from './DiffView'
import { explain, selectChange, type Repository, type Selection, type Side, type Snapshot } from './state'
import s from './git.module.scss'

const names: Record<string, string> = { '?': '新增', A: '新增', M: '修改', D: '删除', U: '冲突', T: '类型' }
type Action = { type: 'stage' | 'unstage'; file: string } | { type: 'commit' | 'pull' }
type Confirmation = { type: 'commit' | 'pull'; revision: string }

export function GitPage({ projectId }: {projectId: string}) {
  return <RepositoryPage key={projectId} id={projectId} />
}

function RepositoryPage({ id }: {id: string}) {
  const base = '/api/projects/' + encodeURIComponent(id) + '/git/'
  const client = useQueryClient()
  const project = client.getQueryData<Project[]>(['projects'])?.find(item => item.id === id)
  const [history, setHistory] = useState(false)
  const query = useQuery({
    queryKey: ['git', id], queryFn: ({ signal }) => api<Snapshot>(base + 'status', { signal }),
    refetchOnWindowFocus: true
  })
  const [selected, setSelected] = useState<Selection>()
  const [confirm, setConfirm] = useState<Confirmation>()
  const [message, setMessage] = useState('')
  const [feedback, setFeedback] = useState('')

  async function refresh() {
    setConfirm(undefined)
    await Promise.all([
      query.refetch(),
      client.invalidateQueries({ queryKey: ['git-diff', base] }),
      client.invalidateQueries({ queryKey: ['commits', id] })
    ])
  }
  const change = useMutation({
    mutationFn: async ({ action, revision }: { action: Action; revision: string }) => {
      const body = 'file' in action ? { revision, file: action.file }
        : { revision, confirmed: true, message: action.type === 'commit' ? message.trim() : undefined }
      return api<{ skipped?: string[]; committed?: boolean }>(base + action.type, { method: 'POST', body })
    },
    onSuccess(result, { action }) {
      if (action.type === 'commit' && result.committed !== false) setMessage('')
      if (result.skipped?.length) {
        const reason = action.type === 'stage' ? '未暂存' : result.committed ? '已提交其余文件' : '没有可提交的文件'
        setFeedback(reason + ' · 已跳过 ' + result.skipped.length + ' 个超过 10 MiB 的文件，工作区内容保留。')
        return
      }
      setFeedback(({ commit: '已提交到本地分支', pull: '已与上游核对，当前分支无需进一步快进',
        stage: '已暂存', unstage: '已取消暂存，工作区内容保留' })[action.type])
    },
    onError(error) { setFeedback(explain(error)) },
    onSettled: refresh
  })

  const repo = query.data?.repository && !query.isError ? query.data : undefined
  const blocked = change.isPending || query.isFetching
  const editable = repo?.writable && !blocked && !repo.conflict
  const selection = repo && selectChange(repo.entries, selected)
  const staged = repo?.entries.filter(item => item.staged) ?? []
  const confirmation = confirm?.revision === repo?.revision ? confirm : undefined
  function run(action: Action) {
    if (!repo || !editable) return
    setFeedback('')
    change.mutate({ action, revision: repo.revision })
  }

  function group(data: Repository, side: Side) {
    const files = data.entries.filter(item => item[side])
    const isIndex = side === 'staged'
    const label = isIndex ? '取消暂存' : '暂存'
    return <section>
      <h3>{isIndex ? '已暂存' : '未暂存'}<span>{files.length}</span></h3>
      {!files.length && <p className={s.hint}>暂无文件</p>}
      {files.map(({file, conflict, [side]: code}) =>
        <div className={s.file} key={file} data-selected={file === selection?.file && side === selection.side}>
          <button className={s.pick} title={file} onClick={() => setSelected({file, side})}>
            <b data-status={code}>{conflict ? '冲突' : names[code] ?? code}</b><span>{file}</span>
          </button>
          {data.writable && <button className={s.toggle} title={label} aria-label={label + ' ' + file}
            disabled={!editable || !!confirmation} onClick={() => run({ type: isIndex ? 'unstage' : 'stage', file })}>
            {isIndex ? <Minus size={16} /> : <Plus size={16} />}
          </button>}
        </div>)}
    </section>
  }

  return <div className={s.scroll}>
    <div className={s.page}>
      <header>
        <div><h2>Git</h2><span className={s.hint}>{project?.name}</span></div>
        <button disabled={blocked} onClick={() => { setFeedback(''); void refresh() }}><RefreshCw size={15} />刷新</button>
      </header>
      {query.isPending ? <LoadingState variant="section" rows={3} label="正在读取工作区" />
        : query.isError ? <p role="alert">{explain(query.error)}</p>
        : !repo ? <p className={s.hint}>当前目录没有 Git 仓库。请在本地项目中选择包含 Git 历史的项目。</p>
        : <>
          <Glass material="regular" className={s.branch}>
            <div><GitBranch size={17} /><strong>{repo.branch || '分离的 HEAD'}</strong>
              <code>{repo.head.slice(0, 8) || '首次提交前'}</code></div>
            <span>{repo.upstream ? repo.upstream + ' · 领先 ' + repo.ahead + ' / 落后 ' + repo.behind : '未关联上游'}</span>
            {repo.writable && <button disabled={!editable || !repo.upstream || !!repo.entries.length || !!repo.hidden}
              onClick={() => setConfirm({type: 'pull', revision: repo.revision})}>
              <Download size={15} />拉取
            </button>}
          </Glass>
          <p className={s.hint}>基线分支 · {repo.baselineBranch ?? '未指定'}　 大文件保护 · {repo.protectLargeFiles === false ? '关闭' : '10 MiB'}</p>
          <nav>
            <button aria-pressed={!history} onClick={() => setHistory(false)}>文件更改 · {repo.entries.length}</button>
            <button aria-pressed={history} onClick={() => setHistory(true)}>提交记录</button>
          </nav>
          {!repo.writable && <p className={s.hint}>当前仓库仅供查看。</p>}
          {!!repo.hidden && <p className={s.hint}>已隐藏 {repo.hidden} 个受保护的更改。{repo.blockedIndex && '暂存区含受保护内容，无法在线提交。'}</p>}
          {repo.conflict && <p role="alert">存在冲突或未结束的 Git 操作，请在本机处理。</p>}
          {feedback && <p role="status">{feedback}</p>}
          {confirmation && <Glass className={s.confirm} material="frosted">
            <strong>{confirmation.type === 'commit' ? '确认本地提交' : '确认快进拉取'} · {project?.name} / {repo.branch}</strong>
            {confirmation.type === 'commit' ? <>
              <p>{message.trim()}</p>
              <ul>{staged.map(entry => <li key={entry.file}>{entry.file}
                {repo.large?.includes(entry.file) && ' · 超过 10 MiB，将取消暂存'}</li>)}</ul>
              <p className={s.hint}>提交符合条件的暂存文件，包括其他成员暂存的内容。不会推送到远端。</p>
            </> : <p>从 {repo.upstream} 拉取并更新共享工作区，仅允许快进。</p>}
            <div>
              <button disabled={blocked} onClick={() => setConfirm(undefined)}>取消</button>
              <button className={s.primary} disabled={!editable} onClick={() => run({ type: confirmation.type })}>
                {confirmation.type === 'commit' ? '确认提交' : '确认拉取'}
              </button>
            </div>
          </Glass>}
          {history ? <CommitHistory projectId={id} />
            : <div className={s.work}>
              <div className={s.files}>
                {group(repo, 'worktree')}
                {group(repo, 'staged')}
                {repo.writable && <div className={s.commit}>
                  <textarea value={message} aria-label="提交说明" placeholder="填写提交说明…" rows={3} maxLength={1000}
                    disabled={blocked || !!confirmation} onChange={e => setMessage(e.target.value)} />
                  <button className={s.primary} disabled={!editable || !message.trim() || !staged.length ||
                    repo.blockedIndex || !repo.branch || !!confirmation}
                    onClick={() => setConfirm({ type: 'commit', revision: repo.revision })}>
                    <GitCommitHorizontal size={16} />提交已暂存文件
                  </button>
                </div>}
              </div>
              {selection ? <DiffView base={base} selection={selection} revision={repo.revision} />
                : <div className={s.empty}><CheckCircle2 size={24} /><span>没有可显示的更改</span></div>}
            </div>}
        </>}
    </div>
  </div>
}

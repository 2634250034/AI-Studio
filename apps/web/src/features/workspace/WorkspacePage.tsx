import { GlassSelect } from '../../components/GlassSelect'
import { lazy } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { FolderOpen, MessagesSquare, Plus } from 'lucide-react'
import type { useChat } from '../chat/useChat'
import { Activity } from './Activity'
import type { Page } from './routes'
import s from './pages.module.scss'

const Files = lazy(() => import('../files').then(m => ({ default: m.FilesPage })))
const Git = lazy(() => import('../git').then(m => ({ default: m.GitPage })))
const Preview = lazy(() => import('../preview').then(m => ({ default: m.PreviewPage })))
const Debug = lazy(() => import('../debug').then(m => ({ default: m.DebugPanel })))

type Chat = ReturnType<typeof useChat>

function Inspection({ page, chat }: { page: 'activity' | 'model'; chat: Chat }) {
  const [params, setParams] = useSearchParams()
  const turns = chat.live ? [...chat.turns, chat.live] : chat.turns
  const options = turns.flatMap((turn, index) => turn.traceId
    ? [{ id: turn.traceId, label: '第 ' + (index + 1) + ' 轮 · ' + turn.question.slice(0, 44) }] : [])
  const selected = options.find(item => item.id === params.get('trace')) ?? options.at(-1)
  if (!selected) return <div className={s.empty}>
    <MessagesSquare size={24} /><h2>暂无本轮记录</h2><p>发送一条消息，或从侧栏打开已有对话。</p>
  </div>
  return <section className={s.inspect}>
    <header>
      <h2>{page === 'model' ? '模型调试' : 'AI 行为'}</h2>
      <GlassSelect label="对话轮次" variant="pill" className={s.turnPicker} value={selected.id}
        icon={<MessagesSquare size={15} />} options={options.map(item => ({ value: item.id, label: item.label }))}
        onChange={id => {
          const next = new URLSearchParams(params)
          next.set('trace', id)
          setParams(next, { replace: true })
        }} />
    </header>
    {page === 'activity'
      ? <Activity id={selected.id} execution={chat.live?.traceId === selected.id ? chat.live.execution : undefined} />
      : <div className={s.model}><Debug traceId={selected.id} /></div>}
  </section>
}

export function WorkspacePage({ page, chat }: { page: Page; chat: Chat }) {
  if (page === 'model' || page === 'activity') return <Inspection page={page} chat={chat} />
  const { project, mode, failure } = chat.settings
  const navigate = useNavigate()
  if (!project || mode !== 'project' || failure) return <div className={s.empty}>
    <FolderOpen size={26} />
    <h2>{mode === 'workflow' ? 'Workflow 未绑定项目' : '请选择本地项目'}</h2>
    <p>{failure ? '项目列表读取失败，请检查本地连接。' : '文件、Git 和预览只在已授权的项目中可用。'}</p>
    <Link to="/projects">打开本地项目</Link>
  </div>
  return <>
    <div className={s.context}><FolderOpen size={15} /><strong>{project.name}</strong>
      <button className={s.newChat} type="button" aria-label={'在项目「' + project.name + '」中新建会话'}
        title="在此项目中新建会话"
        onClick={() => navigate('/workspace/chat?project=' + encodeURIComponent(project.id), { state: { reset: true } })}>
        <Plus size={16} />
      </button>
      <Link to="/projects">切换项目</Link>
    </div>
    {page === 'files' && <Files key={project.id} projectId={project.id} />}
    {page === 'git' && <Git key={project.id} projectId={project.id} />}
    {page === 'preview' && <Preview key={project.id} projectId={project.id} />}
  </>
}

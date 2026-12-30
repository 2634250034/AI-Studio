import { useEffect } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom'
import { Glass } from 'open-glass-ui'
import { LoadingState } from '../../components/LoadingState'
import { ArrowUpRight, ChevronLeft, Folder, FolderPlus } from 'lucide-react'
import type { ProjectProgress } from '@studio/shared'
import { api } from '../../api'
import { useWorkspace } from '../../workspace'
import { ProjectDetail } from './ProjectDetail'
import { activity, statusNames, summarize } from './status'
import s from './cockpit.module.scss'

function Overview({ projects }: { projects: ProjectProgress[] }) {
  const { active, blocked, done, total, percent } = summarize(projects)
  return <>
    <header className={s.heading}>
      <span>共 {projects.length} 个项目</span>
    </header>
    <Glass material="frosted" className={s.glass}>
      <section className={s.summary} aria-label="全部项目概览">
        <div className={s.completion}>
          <svg viewBox="0 0 80 80" aria-hidden="true">
            <circle cx="40" cy="40" r="35" />
            <circle cx="40" cy="40" r="35" pathLength="100" strokeDasharray={(total ? done / total * 100 : 0) + ' 100'} />
          </svg>
          <strong>{percent == null ? '—' : percent + '%'}</strong>
          <div>任务完成率<span>{total ? '已完成 ' + done + ' / ' + total : '暂无任务'}</span></div>
        </div>
        <dl>
          <div><dt>进行中项目</dt><dd>{active}</dd></div>
          <div><dt>受阻项目</dt><dd data-warn={blocked > 0}>{blocked}</dd></div>
          <div><dt>待办任务</dt><dd>{total - done}</dd></div>
        </dl>
      </section>
    </Glass>
    <section className={s.projects} aria-label="各项目进度">
      <div className={s.legend}><span>项目名称</span><span>状态</span><span>任务进度</span><span>最近活动</span></div>
      <ul>{projects.map(p =>
        <li key={p.id}>
          <Link className={s.project} to={'/cockpit/' + p.id}>
            <div className={s.name}>
              <Folder size={18} />
              <div><strong title={p.name}>{p.name}</strong><span title={p.path}>{p.path || "团队项目"}</span></div>
            </div>
            <span className={s.status} data-state={p.status}>{statusNames[p.status]}</span>
            <div className={s.percent}>
              {p.total ? <>
                <div>{p.done} / {p.total}<strong>{p.percent}%</strong></div>
                <progress value={p.done} max={p.total} aria-label={p.name + '任务进度'} />
              </> : '暂无任务'}
            </div>
            <time dateTime={new Date(p.lastActivityAt).toISOString()} title={new Date(p.lastActivityAt).toLocaleString('zh-CN')}>
              {activity(p.lastActivityAt)}
            </time>
            <ArrowUpRight className={s.arrow} size={16} />
          </Link>
        </li>
      )}</ul>
    </section>
  </>
}

export function Cockpit() {
  const { id } = useParams()
  const { key } = useLocation()
  const navigate = useNavigate()
  const { setTitle, setTrace } = useWorkspace()
  const query = useQuery({
    queryKey: ['projects', 'overview'], refetchOnWindowFocus: true, refetchInterval: 30_000,
    queryFn: ({ signal }) => api<ProjectProgress[]>('/api/projects/overview', { signal })
  })
  const project = query.data?.find(p => p.id === id)
  useEffect(() => { setTitle(project?.name ?? (id ? '项目详情' : '驾驶舱')) }, [id, project?.name, setTitle])
  useEffect(() => { setTrace(null) }, [key, setTrace])
  return <div className={s.scroll} key={id}>
    <div className={s.page}>
      {id && <Link className={s.back} to="/cockpit"><ChevronLeft size={15} />全部项目</Link>}
      {query.isPending ? <LoadingState variant="section" rows={4} label="正在读取项目" />
        : query.isError ? <div role="alert" className={s.notice}>项目读取失败
          <button onClick={() => query.refetch()}>重试</button></div>
        : project ? <ProjectDetail project={project} />
        : id ? <p role="alert" className={s.notice}>未找到该项目，请返回全部项目。</p>
        : query.data.length ? <Overview projects={query.data} />
        : <div className={s.empty}>
          <FolderPlus size={32} />
          <h2>暂无项目</h2>
          <p>添加本地项目，记录任务和项目状态。</p>
          <button className={s.primary} onClick={() => navigate('/projects')}>添加本地项目</button>
        </div>}
    </div>
  </div>
}

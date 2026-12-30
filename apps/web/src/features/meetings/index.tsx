import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { CalendarDays, ChevronLeft, ChevronRight, Plus } from 'lucide-react'
import { Link, useLocation, useNavigationType, useParams, useSearchParams } from 'react-router-dom'
import type { Meeting, MeetingListItem } from '@studio/shared'
import { api } from '../../api'
import { LoadingState } from '../../components/LoadingState'
import { useWorkspace } from '../../workspace'
import { dateTime, errorText, meetingKey } from './data'
import { Editor } from './Editor'
import { Detail } from './Detail'
import s from './meetings.module.scss'

const limit = 12
type Page = { items: MeetingListItem[]; nextOffset: number | null }

function MeetingList() {
  const [params, setParams] = useSearchParams()
  const raw = Number(params.get('offset'))
  const offset = Number.isSafeInteger(raw) && raw > 0 ? raw : 0
  const list = useQuery({
    queryKey: ['meetings', offset],
    queryFn: ({ signal }) => api<Page>(`/api/meetings?offset=${offset}&limit=${limit}`, { signal }),
  })
  const next = list.data?.nextOffset
  return <>
    <header className={s.row}>
      <span className={s.meta}>{list.data && `${offset || next != null ? '本页' : '共'} ${list.data.items.length} 条会议记录`}</span>
      <Link to="/meetings/new" className={s.primary}><Plus size={17} />录入会议</Link>
    </header>
    {list.isPending ? <LoadingState variant="section" rows={4} label="正在读取会议" />
      : list.isError ? <div className={s.notice} role="alert">{errorText(list.error)}
        <button onClick={() => list.refetch()}>重新加载</button></div>
      : list.data.items.length ? <ul className={s.list}>
        {list.data.items.map(item => <li key={item.id}>
          <Link to={'/meetings/' + item.id} state={{ project: true }}>
            <span className={s.icon}><CalendarDays size={18} /></span>
            <span className={s.name}>{item.title}
              <span className={s.meta}>{dateTime(item.createdAt)}{!item.factsReady && ' · 待提取事实'}</span>
            </span>
            <ChevronRight size={16} />
          </Link>
        </li>)}
      </ul>
      : <div className={s.empty}>
        <span className={s.icon}><CalendarDays size={25} /></span>
        <h2>{offset ? '本页暂无会议' : '还没有会议'}</h2>
        {!offset && <p>粘贴会议原文，分别查看前端、设计和后端的待办与依赖。</p>}
      </div>}
    {(offset > 0 || next != null) && <nav className={s.row} aria-label="会议分页">
      <button disabled={!offset} onClick={() => setParams({ offset: String(Math.max(0, offset - limit)) })}>
        <ChevronLeft size={16} />上一页
      </button>
      <button disabled={next == null} onClick={() => setParams({ offset: String(next) })}>
        下一页<ChevronRight size={16} />
      </button>
    </nav>}
  </>
}

function MeetingPage({ id }: { id: string }) {
  const [editing, setEditing] = useState(false)
  const setTitle = useWorkspace(state => state.setTitle)
  const location = useLocation()
  const navigation = useNavigationType()
  const query = useQuery({
    queryKey: meetingKey(id),
    queryFn: ({ signal }) => api<Meeting>('/api/meetings/' + encodeURIComponent(id), { signal }),
    refetchOnWindowFocus: false, refetchOnReconnect: false, refetchOnMount: 'always',
  })
  useEffect(() => {
    setTitle(editing ? '编辑会议' : query.data?.title || '会议详情')
  }, [editing, query.data?.title, setTitle])
  if (query.isPending) return <LoadingState variant="page" label="正在读取会议" />
  if (query.isError) return <div role="alert" className={s.notice}>{errorText(query.error)}
    <button onClick={() => query.refetch()}>重新加载</button></div>
  if (editing) return <Editor meeting={query.data} cancel={() => setEditing(false)} reload={() => {
    setEditing(false)
    void query.refetch()
  }} />
  return <Detail meeting={query.data} onEdit={() => setEditing(true)} reload={() => query.refetch()}
    generate={navigation !== 'POP' && location.state?.project === true}
    extractionTrace={location.state?.traceId} extractionError={location.state?.failure} />
}

export function Meetings() {
  const { id } = useParams()
  const location = useLocation()
  const create = location.pathname.replace(/\/$/, '') === '/meetings/new'
  const setTitle = useWorkspace(state => state.setTitle)
  const setTrace = useWorkspace(state => state.setTrace)

  useEffect(() => {
    if (!id) setTitle(create ? '录入会议' : '会议')
    setTrace(null)
  }, [location.key, id, create, setTitle, setTrace])

  return <div className={s.scroll} key={location.key}>
    <div className={s.page}>
      {(id || create) && <Link className={s.back} to="/meetings"><ChevronLeft size={16} />会议列表</Link>}
      {create ? <Editor /> : id ? <MeetingPage id={id} /> : <MeetingList />}
    </div>
  </div>
}

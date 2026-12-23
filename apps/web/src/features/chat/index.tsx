import { lazy, memo, Suspense, useLayoutEffect, useRef } from 'react'
import { Activity, CalendarDays, ChevronRight, ListChecks } from 'lucide-react'
import { Link, useParams, useNavigate, Navigate } from 'react-router-dom'
import type { Bot } from '@studio/shared'
import { Avatar } from '../bots/Avatar'
import { pages, workspaceUrl, type Page } from '../workspace/routes'
import { WorkspacePage } from '../workspace/WorkspacePage'
import { ExecutionSteps } from './ExecutionSteps'
import type { Execution } from './execution'
import { Composer } from './Composer'
import type { Turn } from './history'
import { useChat } from './useChat'
import styles from './chat.module.scss'

const Answer = lazy(() => import('./MarkdownAnswer'))

const Exchange = memo(function Exchange({ turn, execution, bot }: { turn: Turn; execution?: Execution; bot?: Bot }) {
  const navigate = useNavigate()
  const { id } = useParams()
  const { traceId, status, answer } = turn
  return (
    <article className={styles.turn}>
      <div className={styles.question}>{turn.question}</div>
      <div className={styles.assistant}>
        {bot ? <Avatar kind={bot.avatar} /> : <img src="/orb.svg" alt="" width="26" height="26" />}
        {bot?.name ?? 'AI Studio'}
      </div>
      <ExecutionSteps traceId={traceId} live={execution} />
      <div className={styles.answer}>
        {answer && <Suspense fallback={<p className={styles.plain}>{answer}</p>}>
          <Answer text={answer} />
        </Suspense>}
        {status === 'running' && !execution?.review && (
          <p className={styles.progress} role="status">
            {answer ? '正在生成' : '正在处理'}
          </p>
        )}
        {status === 'failed' && <p className={styles.note}>本轮未完成</p>}
        {status === 'cancelled' && <p className={styles.note}>已停止生成</p>}
      </div>
      {traceId && <button className={styles.debug} onClick={() => navigate(workspaceUrl('model', id, null, traceId))}>
        <Activity size={15} />本轮详情<ChevronRight size={14} />
      </button>}
    </article>
  )
})

export function Chat() {
  const chat = useChat()
  const { tab = 'chat' } = useParams()
  const { id, turns, live, history, loading } = chat
  const home = !id && !live
  const scroll = useRef<HTMLDivElement>(null)
  const field = useRef<HTMLTextAreaElement>(null)
  const following = useRef(true)
  useLayoutEffect(() => { following.current = true }, [id, live?.question])
  useLayoutEffect(() => {
    const list = scroll.current
    if (list && following.current) list.scrollTop = list.scrollHeight
  }, [turns.length, live, chat.notice, tab])

  if (loading) return <p className={styles.info} role="status">正在读取对话…</p>
  if (id && history.isError && !history.data && !live) {
    return <div className={styles.info} role="alert">无法读取该对话
      <button className={styles.debug} onClick={() => void history.refetch()}>重新加载</button>
      <Link to="/">新对话</Link>
    </div>
  }

  if (!pages.includes(tab as Page)) return <Navigate replace to="/" />
  if (tab !== 'chat') return <Suspense fallback={<p className={styles.info}>正在加载页面…</p>}>
    <WorkspacePage page={tab as Page} chat={chat} />
  </Suspense>

  return (
    <div className={home ? styles.welcome : styles.thread}>
      {home ? <>
        {chat.settings.bot ? <div className={styles.hero}><Avatar kind={chat.settings.bot.avatar} /></div>
          : <img src="/orb.svg" alt="" width={104} height={104} className={styles.hero} />}
        <h2>{chat.settings.bot ? chat.settings.bot.name + ' · ' + chat.settings.bot.title : '今天想聊点什么？'}</h2>
      </> : (
        <div className={styles.list} ref={scroll} onScroll={event => {
          const { scrollHeight, scrollTop, clientHeight } = event.currentTarget
          following.current = scrollHeight - clientHeight - scrollTop < 72
        }}>
          {turns.map((turn, i) => <Exchange key={turn.traceId ?? i} turn={turn} bot={chat.settings.bot} />)}
          {live && <Exchange turn={live} bot={chat.settings.bot} execution={live.execution} />}
        </div>
      )}
      {chat.notice && <div className={styles.notice} role="status">{chat.notice}</div>}
      <Composer chat={chat} home={home} field={field} />
      {home && <div className={styles.shortcuts}>
        <Link to="/meetings"><CalendarDays size={15} />查看会议</Link>
        <button onClick={() => {
          const prompt = '请帮我梳理以下内容中的待办和依赖。'
          if (!chat.draft.startsWith(prompt)) chat.setDraft(prompt + '\n' + chat.draft)
          field.current?.focus()
        }}><ListChecks size={15} />梳理我的待办</button>
      </div>}
    </div>
  )
}

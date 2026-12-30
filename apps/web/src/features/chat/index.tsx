import { lazy, memo, Suspense, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Activity, ArrowDown, CalendarDays, Check, ChevronRight, Copy, FileText, ListChecks, RefreshCw, StepForward, X } from 'lucide-react'
import { Link, useParams, useNavigate, Navigate } from 'react-router-dom'
import type { Attachment, Bot } from '@studio/shared'
import { formatBytes } from './attachments'
import { Avatar } from '../bots/Avatar'
import { LoadingState } from '../../components/LoadingState'
import { pages, workspaceUrl, type Page } from '../workspace/routes'
import { WorkspacePage } from '../workspace/WorkspacePage'
import { InspectorLayout } from '../inspector/InspectorLayout'
import { ChangedFiles } from './ChangedFiles'
import { ExecutionSteps } from './ExecutionSteps'
import type { Execution } from './execution'
import { Composer } from './Composer'
import type { Turn } from './history'
import { useChat } from './useChat'
import styles from './chat.module.scss'

const Answer = lazy(() => import('./MarkdownAnswer'))

type FollowUp = (action: 'regenerate' | 'continue') => Promise<void>

function CopyAnswer({ answer }: { answer: string }) {
  const [status, setStatus] = useState('复制')
  return <button onClick={async () => {
    try {
      await navigator.clipboard.writeText(answer)
      setStatus('已复制')
    } catch { setStatus('请手动复制') }
  }} onBlur={() => setStatus('复制')}>
    {status === '已复制' ? <Check size={14} /> : <Copy size={14} />}<span aria-live="polite">{status}</span>
  </button>
}

function MessageAttachments({ items }: { items: Attachment[] }) {
  const [preview, setPreview] = useState<Attachment | null>(null)
  return (
    <>
      <div className={styles.turnAttachments}>
        {items.map(item => item.kind === 'image' ? (
          <button key={item.id} type="button" className={styles.turnImageBtn} onClick={() => setPreview(item)} aria-label={'预览图片 ' + item.name}>
            <img src={item.url} alt={item.name} loading="lazy" />
          </button>
        ) : (
          <a key={item.id} href={item.url} download={item.name} className={styles.turnFileChip}>
            <FileText size={14} />
            <span className={styles.turnFileName}>{item.name}</span>
            <span className={styles.turnFileSize}>{formatBytes(item.size)}</span>
          </a>
        ))}
      </div>
      {preview && (
        <div className={styles.lightbox} role="dialog" aria-modal="true" aria-label={preview.name} onClick={() => setPreview(null)}
          onKeyDown={e => { if (e.key === 'Escape') setPreview(null) }}>
          <button type="button" className={styles.lightboxClose} aria-label="关闭预览" onClick={() => setPreview(null)} autoFocus><X size={20} /></button>
          <img src={preview.url} alt={preview.name} onClick={e => e.stopPropagation()} />
        </div>
      )}
    </>
  )
}

const Exchange = memo(function Exchange({ turn, execution, bot, latest, followUp, busy }: {
  turn: Turn; busy?: boolean; execution?: Execution; bot?: Bot; latest?: boolean; followUp?: FollowUp
}) {
  const { id } = useParams()
  const navigate = useNavigate()
  const { traceId, status, answer } = turn
  return (
    <article className={styles.turn}>
      <div className={styles.questionWrap}>
        {turn.attachments?.length ? <MessageAttachments items={turn.attachments} /> : null}
        <div className={styles.question}>{turn.question}</div>
      </div>
      <div className={styles.assistant}>
        {bot ? <Avatar kind={bot.avatar} /> : <img src="/orb.svg" alt="" width="26" height="26" />}
        {bot?.name ?? 'AI Studio'}
      </div>
      <ExecutionSteps traceId={traceId} live={execution} latest={latest} length={answer.length - (turn.replyOffset ?? 0)} />
      <div className={styles.answer}>
        {answer && <Suspense fallback={<p className={styles.plain}>{answer}</p>}>
          <Answer text={answer} streaming={!!execution} />
        </Suspense>}
        {status === 'running' && !execution && <p className={styles.progress} role="status">正在同步进度…</p>}
        {execution && answer && !execution.review && <span className={styles.cursor} aria-hidden="true" />}
        {status === 'failed' && <p className={styles.note}>本轮未完成</p>}
        {status === 'cancelled' && <p className={styles.note}>已停止生成</p>}
      </div>
      {turn.changes?.length ? <ChangedFiles traceId={traceId} changes={turn.changes} busy={busy || status === 'running'} /> : null}
      <div className={styles.actions}>
        {answer && status !== 'running' && <CopyAnswer answer={answer} />}
        {followUp && traceId && status !== 'running' && <>
          <button onClick={() => void followUp('regenerate')} title="用当前模型重新回答，保留原记录">
            <RefreshCw size={14} />重新生成
          </button>
          {(answer || status === 'failed' || status === 'cancelled') && (
            <button onClick={() => void followUp('continue')}><StepForward size={14} />{status === 'failed' || status === 'cancelled' ? '继续执行' : '继续回答'}</button>
          )}
        </>}
        {traceId && <button className={styles.debug} onClick={() => navigate(workspaceUrl('model', id, null, traceId))}>
          <Activity size={15} />本轮详情<ChevronRight size={14} />
        </button>}
      </div>
    </article>
  )
})

export function Chat() {
  const chat = useChat()
  const navigate = useNavigate()
  const { tab = 'chat' } = useParams()
  const { id, turns, live, history, loading } = chat
  const home = !id && !live
  const scroll = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const field = useRef<HTMLTextAreaElement>(null)
  const following = useRef(true)
  const lastScrollTop = useRef(0)
  const [showJumpBottom, setShowJumpBottom] = useState(false)

  const pinToBottom = (behavior: ScrollBehavior = 'auto') => {
    const list = scroll.current
    if (!list) return
    if (behavior === 'smooth') {
      list.scrollTo({ top: list.scrollHeight, behavior: 'smooth' })
    } else {
      list.scrollTop = list.scrollHeight
      lastScrollTop.current = list.scrollTop
    }
  }

  useLayoutEffect(() => {
    following.current = true
    setShowJumpBottom(false)
  }, [id, live?.question])

  useLayoutEffect(() => {
    if (following.current) pinToBottom()
  }, [turns.length, live, chat.notice, tab])

  useEffect(() => {
    const node = content.current
    if (!node || home || tab !== 'chat' || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      if (following.current) pinToBottom()
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [home, id, tab])

  if (loading) return <LoadingState variant="page" label="正在读取对话" />
  if (id && history.isError && !history.data && !live) {
    return <div className={styles.info} role="alert">无法读取该对话
      <button className={styles.debug} onClick={() => void history.refetch()}>重新加载</button>
      <Link to="/">新对话</Link>
    </div>
  }

  if (!pages.includes(tab as Page)) return <Navigate replace to="/" />
  if (tab !== 'chat') return <Suspense fallback={<LoadingState variant="page" label="加载工作区" />}>
    <WorkspacePage page={tab as Page} chat={chat} />
  </Suspense>

  return (
    <InspectorLayout key={id} projectId={chat.settings.project?.id}>
    <div className={home ? styles.welcome : styles.thread}>
      {home ? <>
        {chat.settings.bot ? <div className={styles.hero}><Avatar kind={chat.settings.bot.avatar} /></div>
          : <img src="/orb.svg" alt="" width={104} height={104} className={styles.hero} />}
        <h2>{chat.settings.bot ? chat.settings.bot.name + ' · ' + chat.settings.bot.title : '今天想聊点什么？'}</h2>
      </> : (
        <div className={styles.listWrap}>
          <div className={styles.list} ref={scroll} onScroll={event => {
            const list = event.currentTarget
            const distance = list.scrollHeight - list.clientHeight - list.scrollTop
            const scrolledUp = list.scrollTop + 4 < lastScrollTop.current
            lastScrollTop.current = list.scrollTop
            if (distance < 48) {
              following.current = true
              setShowJumpBottom(false)
            } else if (scrolledUp) {
              following.current = false
              setShowJumpBottom(true)
            }
          }}>
            <div ref={content}>
              {turns.map((turn, i) => {
                if (live?.traceId && live.traceId === turn.traceId) return null
                const latest = !live && i === turns.length - 1
                return <Exchange key={turn.traceId ?? i} turn={turn} bot={chat.settings.bot} latest={latest} busy={!!live}
                  followUp={latest && chat.settings.ready && !chat.binding ? chat.send : undefined} />
              })}
              {live && <Exchange key={live.traceId ?? 'live'} turn={live} bot={chat.settings.bot} execution={live.execution} />}
            </div>
          </div>
          {showJumpBottom && (
            <button
              type="button"
              className={styles.jumpBottom}
              aria-label="回到底部"
              onClick={() => {
                following.current = true
                setShowJumpBottom(false)
                pinToBottom('smooth')
              }}
            >
              <ArrowDown size={15} />回到底部
            </button>
          )}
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
    </InspectorLayout>
  )
}

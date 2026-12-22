import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useLocation, useNavigate, useParams } from 'react-router-dom'
import type { Role } from '@studio/shared'
import { api } from '../../api'
import { useWorkspace } from '../../workspace'
import { loadHistory, type Turn } from './history'

export const roleNames: Record<Role, string> = { frontend: '前端', ui: '设计', backend: '后端' }
const messages: Record<string, string> = {
  SKILL_FORBIDDEN: '当前角色无法使用该技能，请选择自动匹配。',
  AGENT_TIMEOUT: '本次生成超时。',
  CONTEXT_OVERFLOW: '内容超出模型窗口，请缩短消息或开启新对话。',
  MAX_STEPS: '达到本轮最大执行步数。',
  CONVERSATION_BUSY: '上一轮尚未结束，请稍后再试。',
  PROVIDER_HTTP_ERROR: '模型请求失败，请检查服务端模型配置。',
  PROVIDER_NETWORK_ERROR: '暂时无法连接模型服务。',
  PROVIDER_TRUNCATED: '回答达到输出上限，内容可能不完整。'
}

interface LiveTurn extends Turn {
  id?: string
  tool?: string
}
interface Job {
  id?: string
  controller: AbortController
}

export function useChat() {
  const { id } = useParams()
  const location = useLocation()
  const navigate = useNavigate()
  const client = useQueryClient()
  const setTrace = useWorkspace(s => s.setTrace)
  const setTitle = useWorkspace(s => s.setTitle)
  const [draft, setDraft] = useState('')
  const [newRole, setNewRole] = useState<Role>('frontend')
  const [notes, setNotes] = useState(false)
  const [live, setLive] = useState<LiveTurn | null>(null)
  const [notice, setNotice] = useState('')
  const job = useRef<Job | null>(null)
  const current = !id || live?.id === id ? live : null
  const history = useQuery({
    queryKey: ['chat', id],
    queryFn: ({ signal }) => loadHistory(id!, signal),
    enabled: !!id && !current,
    retry: false, staleTime: 500,
    refetchInterval: q => q.state.data?.turns.at(-1)?.status === 'running' ? 1200 : false
  })
  const turns = history.data?.turns ?? []
  const role = history.data?.role ?? newRole
  const traceId = (current ?? turns.at(-1))?.traceId ?? null
  const title = (turns[0]?.question ?? '').replace(/\s+/g, ' ').slice(0, 36)

  useEffect(() => { setTitle(title || '新对话') }, [id, title, setTitle])
  useEffect(() => { setTrace(traceId) }, [id, traceId, setTrace])
  useLayoutEffect(() => () => {
    job.current?.controller.abort()
    job.current = null
  }, [])

  useLayoutEffect(() => {
    const state = location.state as { role?: Role; draft?: string; reset?: boolean; meeting?: boolean } | null
    // A freshly created conversation moves from / to /chat/:id during its own stream.
    if (job.current && id && job.current.id === id) return
    job.current?.controller.abort()
    job.current = null
    setLive(null)
    setNotice('')
    if (!id && state?.draft !== undefined) {
      setDraft(state.draft)
      setNewRole(state.role ?? 'frontend')
      setNotes(state.meeting === true)
      navigate('/', { replace: true, state: null })
    } else if (id || state?.reset) {
      setDraft('')
      setNotes(false)
      if (state?.reset) setNewRole('frontend')
    }
  }, [id, location.state, navigate])

  function changeRole(next: Role) {
    if (role === next) return
    if (id || job.current) navigate('/', { state: { role: next, draft } })
    else setNewRole(next)
  }

  async function send() {
    const text = draft.trim()
    if (!text || job.current || turns.at(-1)?.status === 'running' || (id && !history.data)) return
    const active: Job = { id, controller: new AbortController() }
    const { signal } = active.controller
    job.current = active
    setLive({ id, question: text, answer: '', status: 'running' })
    setNotice('')
    setDraft('')
    let started = false
    let failure = ''
    try {
      let conversationId = id
      if (!conversationId) {
        const created = await api<{ conversationId: string }>('/api/conversations', {
          method: 'POST', body: { role }, signal
        })
        signal.throwIfAborted()
        conversationId = created.conversationId
        active.id = conversationId
        setLive(old => old && { ...old, id: conversationId })
        navigate('/chat/' + conversationId)
      } else {
        await client.cancelQueries({ queryKey: ['chat', conversationId] })
        signal.throwIfAborted()
      }
      const response = await fetch('/api/chat', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
        body: JSON.stringify({ conversationId, text, skill: notes ? 'meeting-notes' : undefined }), signal
      })
      if (!response.ok || !response.body || !response.headers.get('content-type')?.includes('text/event-stream')) {
        const info = await response.json().catch(() => null)
        failure = messages[info?.code] ?? '请求未能开始，请检查本地服务。'
        return
      }
      const { readChatStream } = await import('./stream')
      await readChatStream(response.body, event => {
        if (job.current !== active || signal.aborted) return
        if (event.type === 'trace.start') {
          started = true
          void client.invalidateQueries({ queryKey: ['conversations'] })
          setLive(old => old && { ...old, traceId: event.traceId })
        } else if (event.type === 'message.delta') {
          setLive(old => old && { ...old, answer: old.answer + event.text })
        } else if (event.type === 'tool.start' || event.type === 'tool.end') {
          setLive(old => old && { ...old, tool: event.type === 'tool.start' ? event.name : undefined })
        } else if (event.type === 'error') {
          failure = messages[event.code] ?? '生成失败，请查看本轮详情。'
        }
      })
    } catch {
      failure = signal.aborted ? '已停止生成。' : '连接中断，请核对历史记录后再试。'
    } finally {
      const conversationId = active.id
      void client.invalidateQueries({ queryKey: ['conversations'] })
      if (job.current === active && conversationId) {
        try {
          const result = await client.fetchQuery({
            queryKey: ['chat', conversationId],
            queryFn: ({ signal }) => loadHistory(conversationId, signal),
            staleTime: 0, retry: false
          })
          const last = result.turns.at(-1)
          if (last?.traceId) void client.invalidateQueries({ queryKey: ['trace', last.traceId] })
          if (started && last?.status === 'cancelled') failure = ''
        } catch {
          failure = '读取最新记录失败，请重新加载。'
        }
      }
      if (job.current === active) {
        job.current = null
        setLive(null)
        setNotice(failure)
        if (!started && failure) setDraft(previous => previous || text)
      }
    }
  }

  return {
    id, turns, live: current, draft, setDraft, role, changeRole, notes, setNotes,
    send, notice, stop: () => job.current?.controller.abort(),
    loading: !!id && history.isPending && !current, history
  }
}

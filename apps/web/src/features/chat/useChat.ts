import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useLocation, useNavigate, useParams } from 'react-router-dom'
import { DEFAULT_ATTACHMENT_PROMPT, type Attachment, type GenerationTaskRecord, type GenerationTaskSummary, type Role } from '@studio/shared'
import { api, ApiError } from '../../api'
import { uploadAttachment, validateClientFile, type PendingAttachment } from './attachments'
import { useWorkspace } from '../../workspace'
import { workspaceUrl } from '../workspace/routes'
import { useSettings, writeSavedModel } from './useSettings'
import { createTextQueue, readChatStream } from './stream'
import { advance, type Execution } from './execution'
import { loadHistory, type Turn } from './history'

const messages: Record<string, string> = {
  VERSION_CONFLICT: '会话已更新，请在最新一轮继续操作。',
  AGENT_CANCELLED: '已停止生成。',
  PROVIDER_STREAM_INCOMPLETE: '模型输出中断，请检查已收到的内容后继续回答。',
  PROVIDER_INVALID_RESPONSE: '模型返回的内容格式有误，请重新生成或切换模型。',
  ACCOUNT_EXPIRED: '个人授权已失效，请在授权中心重新登录。',
  ACCOUNT_FORBIDDEN: '账号或项目无权访问此模型资源，请检查权限或切换模型。登录已保留。',
  ACCOUNT_UNAUTHORIZED: '续期后请求仍被拒绝，请检查账号授权。登录已保留。',
  ACCOUNT_REFRESH_FAILED: '暂时无法续期，请稍后重试。登录已保留。',
  GEMINI_ZERO_QUOTA: 'Google Cloud 项目对该模型的可用配额为 0。请切换模型，或在 Google AI Studio 检查项目配额和结算设置。',
  GEMINI_UNAVAILABLE: '该 Gemini 模型对当前项目不可用，可能已停用。请刷新列表并切换模型。',
  ACCOUNT_LIMIT: '当前账号额度或速率达到限制，请检查用量后重试。',
  LOGIN_NOT_CONFIGURED: '该授权方式尚未配置，请检查授权中心。',
  BOT_UNAVAILABLE: 'Bot 已停用、授权已变化或不可用，请刷新后重试。',
  INVALID_MODEL: '该模型已不可用，请刷新后重新选择。',
  INVALID_EFFORT: '模型不支持当前思考深度，请选择默认。',
  PROJECT_REQUIRED: '请先选择本地项目，或使用 Workflow 模式。',
  SKILL_FORBIDDEN: '当前角色无法使用该技能，请选择自动匹配。',
  AGENT_TIMEOUT: '本次生成超时。',
  CONTEXT_OVERFLOW: '内容超出模型窗口，请缩短消息或开启新对话。',
  BOT_PLAN_INVALID: '主脑未按要求分派任务，请重试。',
  BOT_REVIEW_INVALID: '主脑未给出有效的验收结论，请重试。',
  BOT_REJECTED: '返工后仍未通过验收，请在本轮详情查看原因。',
  MAX_STEPS: '达到本轮最大执行步数。',
  CONVERSATION_BUSY: '上一轮尚未结束，请稍后再试。',
  INVALID_ATTACHMENT: '附件无效或不支持，请重新上传。',
  UPLOAD_LIMIT: '附件超出大小或数量限制。',
  FILE_SENSITIVE: '为保护安全，禁止上传敏感配置或含密钥的文件。',
  PROVIDER_HTTP_ERROR: '模型请求失败，请检查服务端模型配置。',
  PROVIDER_NETWORK_ERROR: '暂时无法连接模型服务。',
  PROVIDER_TRUNCATED: '回答达到输出上限，内容可能不完整。'
}

interface LiveTurn extends Turn {
  botId?: string
  id?: string
  execution: Execution
  taskId?: string
}
interface Job {
  id?: string
  controller: AbortController
  taskId?: string
}

export function useChat() {
  const { id } = useParams()
  const location = useLocation()
  const navigate = useNavigate()
  const client = useQueryClient()
  const setTrace = useWorkspace(s => s.setTrace)
  const setTitle = useWorkspace(s => s.setTitle)
  const [draft, setDraft] = useState('')
  const [attachments, setAttachments] = useState<PendingAttachment[]>([])
  const attachmentsRef = useRef<PendingAttachment[]>([])
  attachmentsRef.current = attachments
  const [newRole, setNewRole] = useState<Role>('frontend')
  const [binding, setBinding] = useState(false)
  const [live, setLive] = useState<LiveTurn | null>(null)
  const [notice, setNotice] = useState('')
  const job = useRef<Job | null>(null)
  const previousId = useRef(id)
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
  const requestedBot = id ? current?.botId ?? 'none' : new URLSearchParams(location.search).get('bot') ?? undefined
  const lastTaskModel = history.data?.tasks?.find(t => t.model && t.model !== 'default')?.model
  const settings = useSettings(role, history.data, requestedBot, id, lastTaskModel)
  const { setSkill, selectScope } = settings
  const traceId = (current ?? turns.at(-1))?.traceId ?? null
  const title = (turns[0]?.question ?? '').replace(/\s+/g, ' ').slice(0, 36)

  useEffect(() => { setTitle(title || '新对话') }, [id, title, setTitle])
  useEffect(() => { setTrace(traceId) }, [id, traceId, setTrace])
  useLayoutEffect(() => () => {
    job.current?.controller.abort()
    job.current = null
  }, [])

  useLayoutEffect(() => {
    if (id) return
    const query = new URLSearchParams(location.search)
    if (query.has('project')) selectScope('project', query.get('project'))
    else if (query.get('mode') === 'workflow') selectScope('workflow', null)
  }, [id, location.search, selectScope])

  useLayoutEffect(() => {
    const changed = previousId.current !== id
    previousId.current = id
    const state = location.state as { role?: Role; draft?: string; reset?: boolean; meeting?: boolean } | null
    // A page change within a conversation must not cancel the stream or replace the draft.
    if (!changed && !state?.reset && state?.draft === undefined) return
    // A freshly created conversation moves from / to /chat/:id during its own stream.
    if (job.current && id && job.current.id === id) return
    job.current?.controller.abort()
    job.current = null
    setBinding(false)
    setLive(null)
    setNotice('')
    if (!id && state?.draft !== undefined) {
      setDraft(state.draft)
      setNewRole(state.role ?? 'frontend')
      if (state.meeting) setSkill('meeting-notes')
      navigate(location.pathname + location.search, { replace: true, state: null })
    } else if (id || state?.reset) {
      setDraft('')
      setAttachments(old => {
        for (const item of old) if (item.previewUrl) URL.revokeObjectURL(item.previewUrl)
        return []
      })
      setSkill(null)
      if (state?.reset) {
        setNewRole('frontend')
        useWorkspace.getState().setModel('')
        navigate(location.pathname + location.search, { replace: true, state: null })
      }
    }
  }, [id, location.state, navigate, setSkill])

  async function resumeTask(task: GenerationTaskSummary) {
    if (!id || job.current || (task.status !== 'running' && task.status !== 'queued')) return
    const record = await api<GenerationTaskRecord>('/api/tasks/' + encodeURIComponent(task.taskId)).catch(() => null)
    const active: Job = { id, taskId: task.taskId, controller: new AbortController() }
    job.current = active
    const { signal } = active.controller
    setLive({ id, question: task.text, answer: record?.answer ?? task.answer, status: 'running', taskId: task.taskId, execution: { steps: [], startedAt: Date.now() } })
    let after = record?.events.length ?? 0
    let traceId = task.traceId ?? undefined
    let retries = 0
    try {
      for (;;) {
        signal.throwIfAborted()
        try {
          const query = after ? '?after=' + after : ''
          const response = await fetch('/api/tasks/' + encodeURIComponent(task.taskId) + '/events' + query, { headers: { Accept: 'text/event-stream' }, signal })
          if (!response.ok || !response.body) throw new Error('TASK_STREAM_FAILED')
          await readChatStream(response.body, event => {
            after = Math.max(after, event.seq)
            if (event.type === 'trace.start') traceId = event.traceId
            if (job.current !== active || signal.aborted) return
            if (event.type === 'message.delta') setLive(old => old && { ...old, answer: old.answer + event.text })
            else if (event.type === 'trace.start') setLive(old => old && { ...old, traceId: event.traceId })
            else if (event.type === 'file.changed') setLive(old => old && { ...old, changes: [...(old.changes ?? []), event.change] })
            else if (event.type === 'error') setNotice(messages[event.code] ?? '生成失败，请查看本轮详情。')
            else setLive(old => old && { ...old, execution: advance(old.execution, event) })
          }, { startSeq: after, traceId })
          break
        } catch {
          const state = await api<GenerationTaskSummary>('/api/tasks/' + encodeURIComponent(task.taskId), { signal }).catch(() => null)
          if (!state || (state.status !== 'running' && state.status !== 'queued') || retries >= 5) {
            if (!signal.aborted) setNotice('连接中断，后台任务状态已保留。')
            break
          }
          await new Promise(resolve => setTimeout(resolve, Math.min(5000, 250 * 2 ** retries++)))
        }
      }
      await client.invalidateQueries({ queryKey: ['chat', id] })
    } catch {
      if (!signal.aborted) setNotice('连接中断，后台任务仍在继续。')
    } finally {
      if (job.current === active) { job.current = null; setLive(null) }
    }
  }

  useEffect(() => {
    const task = history.data?.tasks.find(item => item.status === 'running' || item.status === 'queued')
    if (task) void resumeTask(task)
  }, [history.data?.tasks.map(item => item.taskId + item.status).join('|'), id])

  function changeBot(botId: string) {
    if (!settings.project || (settings.botId ?? '') === botId) return
    setSkill(null)
    useWorkspace.getState().setModel('')
    navigate(workspaceUrl('chat', undefined, settings.project.id, undefined, false, botId || 'none'), {
      replace: !id, state: { draft, role }
    })
  }

  function changeScope(mode: 'workflow' | 'project', projectId: string | null) {
    if (mode === settings.mode && projectId === (settings.project?.id ?? null)) return
    if (settings.botId) setSkill(null)
    selectScope(mode, projectId)
    const query = mode === 'workflow' ? 'mode=workflow' : projectId ? 'project=' + projectId : ''
    navigate('/workspace/chat' + (query ? '?' + query : ''), {
      replace: !id, state: { draft, role }
    })
  }

  async function bindLegacy(projectId: string) {
    if (!id || binding || settings.mode !== 'legacy') return
    setBinding(true)
    setNotice('')
    try {
      await api('/api/conversations/' + encodeURIComponent(id) + '/project', {
        method: 'PUT', body: { projectId }
      })
      await Promise.all(['chat', 'conversations', 'projects'].map(key =>
        client.invalidateQueries({ queryKey: key === 'chat' ? [key, id] : [key] })))
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        await client.invalidateQueries({ queryKey: ['chat', id] })
        setNotice('会话已在别处绑定，已刷新。')
      } else setNotice('项目绑定未完成，请重新选择。')
    } finally { setBinding(false) }
  }

  function addFiles(input: FileList | File[]) {
    const files = Array.from(input)
    if (!files.length) return
    setNotice('')
    let count = attachmentsRef.current.filter(item => item.status !== 'error').length
    let bytes = attachmentsRef.current.filter(item => item.status !== 'error').reduce((sum, item) => sum + item.size, 0)
    for (const file of files) {
      const error = validateClientFile(file, count, bytes)
      const localId = crypto.randomUUID()
      const isImage = file.type.startsWith('image/') && file.type !== 'image/svg+xml'
      const previewUrl = isImage ? URL.createObjectURL(file) : undefined
      if (error) {
        setAttachments(old => [...old, { localId, name: file.name || 'attachment', kind: isImage ? 'image' : 'file', size: file.size, previewUrl, status: 'error', error }])
        continue
      }
      count++
      bytes += file.size
      setAttachments(old => [...old, { localId, name: file.name || 'attachment', kind: isImage ? 'image' : 'file', size: file.size, previewUrl, status: 'uploading' }])
      void uploadAttachment(file).then(saved => {
        setAttachments(old => old.map(item => item.localId === localId
          ? { ...item, name: saved.name, kind: saved.kind, size: saved.size, status: 'ready', data: saved }
          : item))
      }).catch(err => {
        const message = err instanceof Error ? err.message : '上传失败，请重试'
        setAttachments(old => old.map(item => item.localId === localId
          ? { ...item, status: 'error', error: message }
          : item))
      })
    }
  }

  function removeAttachment(localId: string) {
    setAttachments(old => {
      const target = old.find(item => item.localId === localId)
      if (target?.previewUrl) URL.revokeObjectURL(target.previewUrl)
      return old.filter(item => item.localId !== localId)
    })
  }

  async function send(action?: 'regenerate' | 'continue') {
    const last = turns.at(-1)
    const followUp = action && last?.traceId ? { action, traceId: last.traceId } : undefined
    if (action && !followUp) return
    const uploading = !action && attachments.some(item => item.status === 'uploading')
    if (uploading) return
    const readyItems = !action ? attachments.filter((item): item is PendingAttachment & { data: Attachment } => item.status === 'ready' && !!item.data) : []
    const readyAttachments = readyItems.map(item => item.data)
    const attachmentIds = readyAttachments.map(item => item.id)
    const rawText = draft.trim()
    const text = action === 'regenerate' ? last!.question
      : action === 'continue' ? '请基于已完成的操作继续推进未完成的任务，不要重复已完成的工作。'
      : rawText || (attachmentIds.length ? DEFAULT_ATTACHMENT_PROMPT : '')
    if (!settings.ready || !settings.model || !text || job.current || turns.at(-1)?.status === 'running' || (id && !history.data)) return
    const active: Job = { id, controller: new AbortController() }
    const { signal } = active.controller
    job.current = active
    const queue = createTextQueue(chunk => {
      if (job.current !== active) return
      setLive(old => {
        if (!old) return old
        const separate = old.answer && old.replyOffset === old.answer.length
        return {
          ...old, answer: old.answer + (separate ? '\n\n' : '') + chunk,
          replyOffset: separate ? old.answer.length + 2 : old.replyOffset
        }
      })
    }, matchMedia('(prefers-reduced-motion: reduce)').matches)
    setLive({
      id, botId: settings.botId, question: text, answer: '', status: 'running',
      ...(readyAttachments.length && { attachments: readyAttachments }),
      execution: { steps: [], startedAt: Date.now() }
    })
    setNotice('')
    const previousPending = !action ? attachments : []
    if (!action) {
      setDraft('')
      setAttachments([])
    }
    let started = false
    let received = false
    let failure = ''
    try {
      let conversationId = id
      if (!conversationId) {
        const created = await api<{ conversationId: string }>('/api/conversations', {
          method: 'POST', body: { role, mode: settings.mode, projectId: settings.project?.id ?? null,
            ...(settings.mode === 'project' && { botId: settings.botId ?? null }) }, signal
        })
        signal.throwIfAborted()
        conversationId = created.conversationId
        writeSavedModel(conversationId, settings.model.name)
        active.id = conversationId
        setLive(old => old && { ...old, id: conversationId })
        navigate('/chat/' + conversationId)
      } else {
        await client.cancelQueries({ queryKey: ['chat', conversationId] })
        signal.throwIfAborted()
      }
      const response = await fetch('/api/chat', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
        body: JSON.stringify({
          conversationId, text: action ? text : rawText, followUp, skill: settings.skill ?? undefined, model: settings.model.name,
          effort: settings.effort, review: settings.review,
          ...(attachmentIds.length && { attachmentIds })
        }), signal
      })
      active.taskId = response.headers.get('X-Task-Id') ?? undefined
      setLive(old => old && { ...old, taskId: active.taskId })
      if (response.status === 401) window.dispatchEvent(new Event('studio:unauthorized'))
      if (!response.ok || !response.body || !response.headers.get('content-type')?.includes('text/event-stream')) {
        const info = await response.json().catch(() => null)
        if (info?.code === 'BOT_UNAVAILABLE' || info?.code === 'INVALID_MODEL') void client.invalidateQueries({ queryKey: ['bots'] })
        if (info?.code === 'INVALID_MODEL') void client.invalidateQueries({ queryKey: ['workspace'] })
        failure = messages[info?.code] ?? '请求未能开始，请检查本地服务。'
        return
      }
      await readChatStream(response.body, event => {
        if (job.current !== active || signal.aborted) return
        if (event.type === 'trace.start') {
          started = true
          void client.invalidateQueries({ queryKey: ['conversations'] })
          setLive(old => old && { ...old, traceId: event.traceId })
        } else if (event.type === 'message.delta') {
          queue.push(event.text)
          if (!received) {
            received = true
            setLive(old => old && { ...old, execution: advance(old.execution, event) })
          }
        } else if (event.type === 'context.updated') {
          queue.flush()
          received = false
          setLive(old => old && { ...old, replyOffset: old.answer.length, execution: advance(old.execution, event) })
        } else if (event.type === 'file.changed') {
          setLive(old => old && { ...old, changes: [...(old.changes ?? []), event.change] })
          for (const key of ['files', 'git']) {
            void client.invalidateQueries({ queryKey: [key, settings.project?.id] })
          }
          void client.invalidateQueries({ queryKey: ['git-diff'] })
        } else if (event.type === 'error') {
          failure = messages[event.code] ?? '生成失败，请查看本轮详情。'
        } else {
          if (event.type === 'review.requested' || event.type === 'tool.start') queue.flush()
          setLive(old => old && { ...old, execution: advance(old.execution, event) })
        }
      })
      await queue.finish(signal)
    } catch {
      if (!signal.aborted && active.taskId) {
        const task = await api<GenerationTaskSummary>('/api/tasks/' + encodeURIComponent(active.taskId), { signal }).catch(() => null)
        if (task && (task.status === 'running' || task.status === 'queued')) {
          job.current = null
          await resumeTask(task)
          return
        }
      }
      failure = signal.aborted ? '已停止生成。' : '连接中断，请核对历史记录后再试。'
    } finally {
      queue.flush()
      const conversationId = active.id
      void client.invalidateQueries({ queryKey: ['quota'] })
      void client.invalidateQueries({ queryKey: ['projects'] })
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
        if (!action && !started && failure) {
          setDraft(previous => previous || rawText)
          if (previousPending.length) setAttachments(previousPending)
        } else if (previousPending.length) {
          for (const item of previousPending) if (item.previewUrl) URL.revokeObjectURL(item.previewUrl)
        }
      }
    }
  }

  return {
    id, turns, live: current, draft, setDraft, attachments, addFiles, removeAttachment,
    uploading: attachments.some(item => item.status === 'uploading'),
    role, settings, changeBot, changeScope, bindLegacy, binding,
    send, notice, stop: () => {
      const activeTaskId = job.current?.taskId ?? history.data?.tasks.find(item => item.status === 'running' || item.status === 'queued')?.taskId
      if (activeTaskId) {
        void api('/api/tasks/' + encodeURIComponent(activeTaskId) + '/cancel', { method: 'POST', body: {} }).catch(() => {})
      }
      job.current?.controller.abort()
    },
    loading: !!id && history.isPending && !current, history
  }
}

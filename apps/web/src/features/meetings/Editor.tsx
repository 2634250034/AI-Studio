import { useState, type FormEvent } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate } from 'react-router-dom'
import { MeetingInput, type Meeting } from '@studio/shared'
import { api, ApiError } from '../../api'
import { errorText, meetingKey } from './data'
import s from './meetings.module.scss'

interface Props {
  meeting?: Meeting
  cancel?: () => void
  reload?: () => void
}
type Saved = { meeting: Meeting; traceId: string }

export function Editor({ meeting, cancel, reload }: Props) {
  const navigate = useNavigate()
  const cache = useQueryClient()
  const preview = cache.getQueryData<{ preview: boolean }>(['health'])?.preview
  const [title, setTitle] = useState(meeting?.title ?? '')
  const [rawMinutes, setMinutes] = useState(meeting?.rawMinutes ?? '')
  const input = MeetingInput.safeParse({ title, rawMinutes })
  const save = useMutation({
    mutationFn: (body: { title: string; rawMinutes: string }) => meeting
      ? api<Saved>('/api/meetings/' + meeting.id, { method: 'PUT', body: { ...body, revision: meeting.revision } })
      : api<Saved>('/api/meetings', { method: 'POST', body }),
    retry: false,
    onSettled(result) {
      if (result) cache.setQueryData(meetingKey(result.meeting.id), result.meeting)
      void cache.invalidateQueries({ queryKey: ['meetings'] })
      void cache.invalidateQueries({ queryKey: ['quota'] })
    },
  })
  const conflict = save.error instanceof ApiError && save.error.code === 'VERSION_CONFLICT'

  function submit(event: FormEvent) {
    event.preventDefault()
    if (!input.success || save.isPending || conflict) return
    save.mutate(input.data, {
      onSuccess(result) {
        navigate('/meetings/' + result.meeting.id, { replace: true, state: { project: true, traceId: result.traceId } })
      },
      onError(error) {
        if (error instanceof ApiError && error.meetingId && error.code !== 'VERSION_CONFLICT') {
          navigate('/meetings/' + error.meetingId, {
            replace: true, state: { failure: errorText(error), traceId: error.traceId },
          })
        }
      },
    })
  }

  return <form className={s.editor} onSubmit={submit}>
    <h1>{meeting ? '编辑会议' : '录入会议'}</h1>
    <label>会议标题
      <input value={title} onChange={e => setTitle(e.target.value)} placeholder="例如，项目上线周会"
        required maxLength={256} disabled={save.isPending} />
    </label>
    <label>会议原文
      <textarea value={rawMinutes} onChange={e => setMinutes(e.target.value)} placeholder="粘贴纪要或转写文本…"
        required maxLength={100000} disabled={save.isPending} />
    </label>
    <p className={s.meta}>{preview
      ? '离线演示将按关键词识别角色。仅保存在内存中，重启后清空。'
      : '保存后会将原文发送给配置的模型，提取事实并生成前端视角总结。请先移除敏感信息。'}</p>
    {save.isError && <div role="alert" className={s.notice}>
      {errorText(save.error)}
      {conflict && <><span>请先复制要保留的修改，加载后将丢弃当前草稿。</span>
        <button type="button" onClick={reload}>加载最新版本</button></>}
    </div>}
    <div className={s.actions}>
      {cancel ? <button type="button" onClick={cancel} disabled={save.isPending}>取消</button>
        : !save.isPending && <Link to="/meetings">取消</Link>}
      <button className={s.primary} type="submit" disabled={!input.success || save.isPending || conflict}>
        {save.isPending ? '正在提取事实…' : '保存并提取'}
      </button>
    </div>
  </form>
}

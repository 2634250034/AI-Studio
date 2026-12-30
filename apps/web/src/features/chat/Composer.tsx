import { Link } from 'react-router-dom'
import { Glass } from 'open-glass-ui'
import { useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { ArrowUp, Bot, Brain, FileText, Folder, LoaderCircle, Plus, ShieldCheck, Sparkles, Square, Workflow, X } from 'lucide-react'
import { ModelIcon } from '../../components/ModelIcon'
import { ACCEPT_FILES, formatBytes } from './attachments'
import { ContextMeter } from './ContextMeter'
import { Picker } from './Picker'
import { effortNames } from './execution'
import { useTraceSteps } from './ExecutionSteps'
import type { Effort, ReviewMode } from '@studio/shared'
import { animalImage } from '../bots/Avatar'
import type { useChat } from './useChat'
import { SkillBar } from './SkillBar'
import styles from './chat.module.scss'

interface Props {
  chat: ReturnType<typeof useChat>
  home: boolean
  field: RefObject<HTMLTextAreaElement | null>
}

export function Composer({ chat, home, field }: Props) {
  const composing = useRef(false)
  const initialTop = useRef<number | null>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const dragDepth = useRef(0)
  const [dragging, setDragging] = useState(false)
  const { draft, live, id, turns, settings, attachments, uploading } = chat
  const { model, mode, project } = settings
  const locked = !!live || turns.at(-1)?.status === 'running' || chat.binding
  const readyCount = attachments.filter(item => item.status === 'ready').length
  const hasPayload = !!draft.trim() || readyCount > 0
  const disabled = !hasPayload || uploading || !settings.ready || locked
  const [chosen, choose] = useState<string>('')
  const legacy = mode === 'legacy'
  const target = legacy && settings.projects.find(p => p.id === chosen)
  const completed = turns.findLast(turn => turn.status === 'succeeded')
  const previous = useTraceSteps(completed?.traceId)
  const context = live?.execution.context ?? previous.data?.context
  const turn = live?.execution.context ? live : completed
  const reply = turn?.answer.slice(turn.replyOffset ?? 0) ?? ''
  const needsProject = mode !== 'workflow' && !project
  const placeholder = needsProject
    ? '先选择项目，或切换到 Workflow…'
    : home ? '描述你要完成的任务…' : '继续提问…'
  useLayoutEffect(() => choose(''), [id])
  useLayoutEffect(() => {
    const element = field.current!
    element.style.height = 'auto'
    element.style.height = element.scrollHeight + 'px'
  }, [draft, id, field])

  useLayoutEffect(() => {
    const form = field.current?.form?.parentElement
    if (!form || initialTop.current === null || home) return
    const offset = initialTop.current - form.getBoundingClientRect().top
    initialTop.current = null
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return
    const slide = form.animate([{ transform: 'translateY(' + offset + 'px)' }, { transform: 'none' }],
      { duration: 260, easing: 'cubic-bezier(.22,.75,.35,1)' })
    return () => slide.cancel()
  }, [home, field])

  return (
    <>
    <SkillBar chat={chat} />
    <Glass
      className={dragging ? `${styles.composer} ${styles.dragging}` : styles.composer}
      material="regular"
      onDragEnter={event => {
        if (locked || !event.dataTransfer.types.includes('Files')) return
        event.preventDefault()
        dragDepth.current++
        setDragging(true)
      }}
      onDragOver={event => {
        if (locked || !event.dataTransfer.types.includes('Files')) return
        event.preventDefault()
        event.dataTransfer.dropEffect = 'copy'
      }}
      onDragLeave={event => {
        if (!event.dataTransfer.types.includes('Files')) return
        dragDepth.current = Math.max(0, dragDepth.current - 1)
        if (dragDepth.current === 0) setDragging(false)
      }}
      onDrop={event => {
        if (!event.dataTransfer.types.includes('Files')) return
        event.preventDefault()
        dragDepth.current = 0
        setDragging(false)
        if (!locked && event.dataTransfer.files?.length) chat.addFiles(event.dataTransfer.files)
      }}
    >
      {dragging && <div className={styles.dropOverlay} aria-hidden="true">松开以上传文件或图片</div>}
      <form onSubmit={event => {
        event.preventDefault()
        if (live || disabled || composing.current) return
        if (home) initialTop.current = event.currentTarget.parentElement?.getBoundingClientRect().top ?? null
        void chat.send()
      }}>
        <input
          ref={fileInput}
          type="file"
          multiple
          accept={ACCEPT_FILES}
          className={styles.fileInput}
          aria-hidden="true"
          tabIndex={-1}
          onChange={event => {
            if (event.target.files?.length) chat.addFiles(event.target.files)
            event.target.value = ''
          }}
        />
        {attachments.length > 0 && (
          <div className={styles.attachmentsBar} role="list" aria-label="待发送附件">
            {attachments.map(item => (
              <div
                key={item.localId}
                role="listitem"
                className={item.status === 'error' ? `${styles.attachmentChip} ${styles.attachmentError}` : styles.attachmentChip}
                title={item.error ?? item.name}
              >
                {item.kind === 'image' && (item.previewUrl || item.data?.url) ? (
                  <img src={item.previewUrl ?? item.data?.url} alt={item.name} className={styles.attachmentThumb} />
                ) : (
                  <span className={styles.attachmentIcon}><FileText size={16} /></span>
                )}
                <div className={styles.attachmentMeta}>
                  <span className={styles.attachmentName}>{item.name}</span>
                  <span className={styles.attachmentSub}>
                    {item.status === 'uploading' && <><LoaderCircle size={11} className={styles.spin} />上传中…</>}
                    {item.status === 'ready' && formatBytes(item.size)}
                    {item.status === 'error' && (item.error ?? '上传失败')}
                  </span>
                </div>
                <button
                  type="button"
                  className={styles.attachmentRemove}
                  aria-label={'移除附件 ' + item.name}
                  onClick={() => chat.removeAttachment(item.localId)}
                >
                  <X size={13} />
                </button>
              </div>
            ))}
          </div>
        )}
        <textarea ref={field} value={draft} maxLength={100000} rows={1} aria-label="消息"
          placeholder={placeholder}
          onChange={e => chat.setDraft(e.target.value)}
          onPaste={e => {
            if (locked) return
            const files = Array.from(e.clipboardData.files ?? [])
            if (files.length) {
              e.preventDefault()
              chat.addFiles(files)
            }
          }}
          onCompositionStart={() => { composing.current = true }}
          onCompositionEnd={() => { composing.current = false }}
          onKeyDown={e => {
            if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing || composing.current || e.keyCode === 229) return
            e.preventDefault()
            e.currentTarget.form?.requestSubmit()
          }}
        />
        <div className={styles.controls}>
          <button
            type="button"
            className={styles.attachBtn}
            disabled={locked}
            aria-label="上传文件或图片"
            title="上传文件或图片（也支持拖拽或粘贴截图）"
            onClick={() => fileInput.current?.click()}
          >
            <Plus size={18} strokeWidth={2.2} />
          </button>
          <Picker name="Bot" value={settings.botId ?? ''} className={styles.bot}
            icon={settings.bot ? <img src={animalImage(settings.bot.avatar)} alt="" width="23" height="23" /> : <Bot size={17} />}
            fallback={settings.fetchingBots ? '加载中' : '不可用'} disabled={locked || !project || mode !== 'project'}
            hint={mode !== 'project' ? '普通对话' : !project ? '先选择项目' : id ? '切换 Bot 将新开会话' : '选择项目助手'}
            choices={[{ value: '', label: '普通对话', hint: '直接使用模型' }, ...settings.bots.map(item => ({
              value: item.id, label: item.name, hint: item.title, icon: <img src={animalImage(item.avatar)} width="26" height="26" alt="" />
            }))]} onChange={chat.changeBot} />
          <Picker name="Skill" value={settings.skill ?? ''} icon={<Sparkles size={16} />} disabled={locked}
            choices={[{ value: '', label: '自动匹配' }, ...settings.skills.map(item => ({
              value: item.name, label: item.name === 'meeting-notes' ? '会议整理' : item.name, hint: item.when
            }))]} className={styles.skill} onChange={name => settings.setSkill(name || null)} />
          <Picker name="模型" value={model?.name ?? ''} icon={<ModelIcon brand={model?.brand} />}
            disabled={locked || !!settings.bot?.collaboration || !settings.models.length} hint={settings.bot?.collaboration ? '协作模式使用 Bot 指定的主脑' : undefined} fallback="选择模型"
            choices={settings.models.map(item => ({
              value: item.name, icon: <ModelIcon brand={item.brand} />, label: item.label ?? item.displayName ?? item.name, hint: item.windowTokens.toLocaleString() + ' tokens'
            }))} className={styles.model} onChange={settings.setModel} />
          <Picker<Effort> name="思考深度" value={settings.effort} icon={<Brain size={16} />}
            disabled={locked || !model || model.efforts.length < 2}
            hint={model?.efforts.length === 1 ? '当前模型不支持调整思考深度' : undefined}
            choices={model?.efforts.map(value => ({ value, label: effortNames[value] })) ?? []}
            className={styles.depth} onChange={settings.setDepth} />
          {live ? (
            <button type="button" key="stop" className={styles.go} onClick={chat.stop} aria-label="停止生成">
              <Square size={14} fill="currentColor" />
            </button>
          ) : (
            <button type="submit" key="send" className={styles.go} disabled={disabled} aria-label="发送消息">
              <ArrowUp size={19} strokeWidth={2.2} />
            </button>
          )}
        </div>
        <div className={styles.scope}>
          {mode !== 'workflow' && <Picker name={legacy ? '绑定历史会话' : '当前项目'}
            value={project?.id ?? (legacy ? chosen : '')} icon={<Folder size={15} />}
            choices={settings.projects.map(p => ({ value: p.id, label: p.name, hint: p.path }))}
            disabled={locked} fallback={legacy ? '绑定项目' : '选择项目'} className={styles.project}
            hint={legacy ? '旧会话仅能绑定一次' : id ? '切换项目会新开对话' : undefined}
            onChange={next => legacy ? choose(next) : chat.changeScope('project', next)}
            addProject={settings.showProjects} />}
          <Picker name="运行模式" value={mode === 'workflow' ? 'workflow' : 'project'}
            icon={<Workflow size={15} />} disabled={locked} className={styles.mode}
            choices={[{ value: 'project', label: '项目模式', hint: '对话绑定至本地项目' },
              { value: 'workflow', label: 'Workflow', hint: '无需项目，直接对话' }]}
            onChange={next => next !== mode && chat.changeScope(next, null)} />
          <Picker<ReviewMode> name="工具审核" value={settings.review} icon={<ShieldCheck size={15} />} disabled={locked}
            choices={[
              { value: 'readonly', label: '只读', hint: '仅开放项目读取和搜索，关闭写入、检查及外部工具' },
              ...(settings.project?.executionMode === 'readonly' ? [] : [
                { value: 'manual' as const, label: '人工审核', hint: '读取无需确认，写入、检查及外部调用逐次确认' }]),
              ...(!settings.project?.executionMode || settings.project.executionMode === 'auto' ? [
                { value: 'auto' as const, label: settings.project?.executionMode ? '项目内完全访问' : '自动审核',
                  hint: '允许直接修改、删除项目文件并执行已授权工具' }] : [])
            ]}
            className={styles.review} onChange={settings.setReview} />
          <ContextMeter model={model} context={context} reply={context ? reply : ''}
            draft={live && !live.execution.context ? live.question : draft} />
        </div>
        {model?.source && <div className={styles.warning}>
          {model.source === 'chatgpt' ? <>使用 ChatGPT 套餐<a href="https://chatgpt.com/settings/usage" target="_blank" rel="noreferrer">管理用量</a></> : '使用 Google Cloud 项目额度'}
          <Link to="/connections">管理授权</Link>
        </div>}
        {target && <div className={styles.warning}>
          <span>确认将此会话绑定至「{target.name}」？绑定后无法更换。</span>
          <button type="button" disabled={locked} onClick={() => choose('')}>取消</button>
          <button type="button" disabled={locked} onClick={() => void chat.bindLegacy(target.id)}>确认绑定</button>
        </div>}
        {settings.blockedSkill && <div className={styles.warning} role="alert">
          当前角色无法使用此技能<button type="button" onClick={() => settings.setSkill(null)}>改为自动匹配</button>
        </div>}
        {needsProject && draft.trim() && !target && !settings.failure && <div className={styles.warning} role="status">
          {legacy ? '绑定项目后可继续此会话。' : '请选择本地项目，或切换到 Workflow 后发送。'}
        </div>}
        {settings.unavailable && !settings.fetchingBots && <div className={styles.warning} role="alert">
          Bot 已停用或无权访问，请切换 Bot 或新开普通对话。
        </div>}
        {settings.loaded && !settings.unavailable && !model && <div className={styles.warning} role="status">
          {settings.models.length ? '请先选择要使用的模型。' : '暂无可用模型。'}<Link to="/connections">授权中心</Link><button type="button" onClick={settings.retry}>刷新</button>
        </div>}
        {settings.failure && <div className={styles.warning} role="alert">
          配置读取失败<button type="button" onClick={settings.retry}>重试</button>
        </div>}
      </form>
    </Glass>
    </>
  )
}

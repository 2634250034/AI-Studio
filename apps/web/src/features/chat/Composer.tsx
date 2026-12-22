import { useLayoutEffect, useRef, type RefObject } from 'react'
import * as Menu from '@radix-ui/react-dropdown-menu'
import { ArrowUp, Check, ChevronDown, Sparkles, Square, UserRound } from 'lucide-react'
import type { Role } from '@studio/shared'
import { roleNames, type useChat } from './useChat'
import styles from './chat.module.scss'

interface Props {
  chat: ReturnType<typeof useChat>
  home: boolean
  field: RefObject<HTMLTextAreaElement | null>
}

export function Composer({ chat, home, field }: Props) {
  const composing = useRef(false)
  const initialTop = useRef<number | null>(null)
  const { draft, live, id, turns, role, notes } = chat
  const disabled = !draft.trim() || turns.at(-1)?.status === 'running'
  useLayoutEffect(() => {
    const element = field.current!
    element.style.height = 'auto'
    element.style.height = element.scrollHeight + 'px'
  }, [draft, id, field])

  useLayoutEffect(() => {
    const form = field.current?.form
    if (!form || initialTop.current === null || home) return
    const offset = initialTop.current - form.getBoundingClientRect().top
    initialTop.current = null
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return
    const slide = form.animate([{ transform: 'translateY(' + offset + 'px)' }, { transform: 'none' }],
      { duration: 260, easing: 'cubic-bezier(.22,.75,.35,1)' })
    return () => slide.cancel()
  }, [home, field])

  return (
    <form className={styles.composer} onSubmit={event => {
      event.preventDefault()
      if (live || disabled || composing.current) return
      if (home) initialTop.current = event.currentTarget.getBoundingClientRect().top
      void chat.send()
    }}>
      <textarea ref={field} value={draft} maxLength={100000} rows={1} aria-label="消息"
        placeholder={home ? '给 AI Studio 发送消息…' : '继续提问…'}
        onChange={e => chat.setDraft(e.target.value)}
        onCompositionStart={() => { composing.current = true }}
        onCompositionEnd={() => { composing.current = false }}
        onKeyDown={e => {
          if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing || composing.current || e.keyCode === 229) return
          e.preventDefault()
          e.currentTarget.form?.requestSubmit()
        }}
      />
      <div className={styles.controls}>
        <Menu.Root>
          <Menu.Trigger type="button" className={styles.option} aria-label={'角色 · ' + roleNames[role]}>
            <UserRound size={17} />{roleNames[role]}<ChevronDown size={15} />
          </Menu.Trigger>
          <Menu.Portal>
            <Menu.Content side="top" align="start" sideOffset={8} className={styles.roles}>
              {id && <Menu.Label>切换角色将开启新对话</Menu.Label>}
              <Menu.RadioGroup value={role} onValueChange={next => chat.changeRole(next as Role)}>
                {Object.entries(roleNames).map(([value, label]) => (
                  <Menu.RadioItem key={value} value={value}>
                    {label}<Menu.ItemIndicator><Check size={15} /></Menu.ItemIndicator>
                  </Menu.RadioItem>
                ))}
              </Menu.RadioGroup>
            </Menu.Content>
          </Menu.Portal>
        </Menu.Root>
        <button type="button" aria-pressed={notes} className={styles.option} onClick={() => chat.setNotes(!notes)}>
          <Sparkles size={17} />{notes ? '会议整理' : '自动匹配'}
        </button>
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
    </form>
  )
}

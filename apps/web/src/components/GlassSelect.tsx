import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import * as Popover from '@radix-ui/react-popover'
import { Check, ChevronDown, Search } from 'lucide-react'
import { Glass } from 'open-glass-ui'
import { matchesProject as matchesOption } from './projectSearch'
import s from './glassSelect.module.scss'

export interface SelectOption<T extends string> {
  value: T
  label: string
  hint?: string
  icon?: ReactNode
}

interface Props<T extends string> {
  label: string
  value: T
  options: readonly SelectOption<T>[]
  onChange(value: T): void
  placeholder?: string
  hint?: string
  disabled?: boolean
  icon?: ReactNode
  className?: string
  variant?: 'field' | 'pill' | 'inline'
  side?: 'top' | 'bottom'
  searchPlaceholder?: string
  action?: { label: string; icon: ReactNode; run(): void }
}

export function GlassSelect<T extends string>({
  label, value, options, onChange, placeholder = '请选择', hint, disabled, icon,
  className = '', variant = 'field', side = 'bottom', searchPlaceholder, action
}: Props<T>) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [index, setIndex] = useState(0)
  const listId = useId()
  const input = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const active = useRef<HTMLButtonElement>(null)
  const typeahead = useRef({ prefix: '', time: 0 })
  const selected = options.find(item => item.value === value)
  const longList = options.length >= 8
  const searchable = !!searchPlaceholder || longList
  const searchLabel = searchPlaceholder || '搜索' + label
  const results = query ? options.filter(item => matchesOption(query, item.label, item.hint ?? '')) : options
  const highlighted = Math.min(index, results.length - 1)
  const activeId = highlighted >= 0 ? listId + '-' + highlighted : undefined
  const blocked = disabled || (!options.length && !action)

  function toggle(next: boolean) {
    if (next) {
      typeahead.current.prefix = ''
      setQuery('')
      setIndex(Math.max(0, options.findIndex(item => item.value === value)))
    }
    setOpen(next)
  }
  function choose(item: SelectOption<T>) {
    setOpen(false)
    if (!blocked && item.value !== value) onChange(item.value)
  }

  useEffect(() => {
    if (blocked) setOpen(false)
    else if (open) active.current?.scrollIntoView({ block: 'nearest' })
  }, [open, highlighted, query, blocked])

  function navigate(event: KeyboardEvent) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    const key = event.key
    if (key === 'Enter' || (!searchable && key === ' ')) {
      event.preventDefault()
      if (results[highlighted]) choose(results[highlighted])
    } else if (key === 'ArrowDown' || key === 'ArrowUp') {
      event.preventDefault()
      const step = key === 'ArrowDown' ? 1 : -1
      if (results.length) setIndex((highlighted + step + results.length) % results.length)
    } else if (!searchable && (key === 'Home' || key === 'End')) {
      event.preventDefault()
      setIndex(key === 'Home' ? 0 : Math.max(0, results.length - 1))
    } else if (!searchable && key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const previous = typeahead.current
      const prefix = (event.timeStamp - previous.time < 700 ? previous.prefix : '') + key.toLowerCase()
      typeahead.current = { prefix, time: event.timeStamp }
      const match = results.findIndex(item => item.label.toLowerCase().startsWith(prefix))
      if (match !== -1) setIndex(match)
    }
  }

  return <Popover.Root open={open && !blocked} onOpenChange={toggle}>
    <Popover.Trigger type="button" disabled={blocked} data-variant={variant}
      className={s.trigger + ' ' + className} data-placeholder={!selected}
      aria-label={label + ' · ' + (selected?.label ?? placeholder)} title={hint || selected?.label || label}
      onKeyDown={event => {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault()
          toggle(true)
        }
      }}>
      {icon ?? selected?.icon}<span className={s.value}>{selected?.label ?? placeholder}</span>
      <ChevronDown size={14} className={s.chevron} aria-hidden />
    </Popover.Trigger>
    <Popover.Portal>
      <Popover.Content asChild side={side} align="start" sideOffset={7} collisionPadding={10}
        aria-label={label} hideWhenDetached onOpenAutoFocus={event => {
          event.preventDefault()
          const target = input.current ?? list.current
          target?.focus({ preventScroll: true })
          active.current?.scrollIntoView({ block: 'nearest' })
        }}>
        <Glass material="frosted" className={s.panel} data-searchable={searchable} data-long={longList}>
          <div className={s.heading}>{label}{hint && <small>{hint}</small>}</div>
          {searchable && <div className={s.search}>
            <Search size={15} aria-hidden />
            <input ref={input} role="combobox" aria-controls={listId} aria-expanded aria-autocomplete="list"
              aria-activedescendant={activeId} aria-label={searchLabel}
              placeholder={searchLabel} autoComplete="off" value={query}
              onKeyDown={navigate} onChange={e => { setQuery(e.target.value); setIndex(0) }} />
          </div>}
          <div role="listbox" ref={list} className={s.list} id={listId} aria-label={label}
            aria-activedescendant={searchable ? undefined : activeId}
            tabIndex={searchable ? -1 : 0} onKeyDown={navigate}>
            {results.map((item, i) => <button type="button" role="option" key={item.value}
              ref={i === highlighted ? active : null} id={listId + '-' + i} tabIndex={-1}
              aria-selected={value === item.value} data-active={highlighted === i}
              onPointerMove={e => { if (e.pointerType === 'mouse') setIndex(i) }}
              onMouseDown={e => e.preventDefault()} onClick={() => choose(item)}>
              {item.icon}
              <span>{item.label}{item.hint && <small title={item.hint}>{item.hint}</small>}</span>
              {item.value === value && <Check size={16} className={s.check} aria-hidden />}
            </button>)}
          </div>
          {!results.length && <p role="status" className={s.empty}>{options.length ? '未找到匹配项' : '暂无可选项'}</p>}
          {action && <button className={s.action} type="button" onClick={() => { setOpen(false); action.run() }}>
            {action.icon}{action.label}
          </button>}
        </Glass>
      </Popover.Content>
    </Popover.Portal>
  </Popover.Root>
}

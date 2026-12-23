import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import * as Menu from '@radix-ui/react-dropdown-menu'
import * as Popover from '@radix-ui/react-popover'
import { Check, ChevronDown, FolderPlus, Search } from 'lucide-react'
import { Glass } from 'open-glass-ui'
import { matchesProject } from '../../components/projectSearch'
import styles from './chat.module.scss'
import s from './projectPicker.module.scss'

interface Choice<T extends string> {
  value: T
  label: string
  hint?: string
  image?: string
  icon?: ReactNode
}

interface Props<T extends string> {
  name: string
  icon: ReactNode
  value: T
  choices: Choice<T>[]
  onChange(value: T): void
  fallback?: string
  hint?: string
  disabled?: boolean
  className?: string
  addProject?: () => void
}

function ProjectPicker<T extends string>({
  trigger, choices, name, hint, value, onChange, addProject
}: Omit<Props<T>, 'icon'> & { trigger: ReactNode; addProject: () => void }) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [index, setIndex] = useState(0)
  const listId = useId()
  const search = useRef<HTMLInputElement>(null)
  const active = useRef<HTMLButtonElement>(null)
  const results = choices.filter(item => matchesProject(query, item.label, item.hint ?? ''))
  const highlighted = Math.min(index, results.length - 1)

  useEffect(() => {
    if (open) active.current?.scrollIntoView({ block: 'nearest' })
  }, [open, highlighted, query])

  function select(item: Choice<T>) {
    setOpen(false)
    onChange(item.value)
  }

  return <Popover.Root open={open} onOpenChange={next => {
    if (next) {
      setQuery('')
      setIndex(Math.max(0, choices.findIndex(item => item.value === value)))
    }
    setOpen(next)
  }}>
    <Popover.Trigger asChild>{trigger}</Popover.Trigger>
    <Popover.Portal>
      <Popover.Content side="top" align="start" sideOffset={9} collisionPadding={10} aria-label={name}
        onOpenAutoFocus={event => { event.preventDefault(); search.current?.focus() }}
        asChild>
        <Glass material="frosted" className={s.popover}>
          <label className={s.search}>
            <Search size={16} aria-hidden />
            <input ref={search} role="combobox" aria-expanded aria-autocomplete="list" aria-controls={listId}
              aria-activedescendant={highlighted >= 0 ? listId + '-' + highlighted : undefined}
              placeholder="搜索项目名称或路径" aria-label="搜索项目名称或路径" autoComplete="off" value={query}
              onChange={event => { setQuery(event.target.value); setIndex(0) }}
              onKeyDown={event => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return
                if (event.key === 'Enter') {
                  event.preventDefault()
                  if (results[highlighted]) select(results[highlighted])
                } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                  event.preventDefault()
                  const step = event.key === 'ArrowDown' ? 1 : -1
                  if (results.length) setIndex((highlighted + step + results.length) % results.length)
                }
              }} />
          </label>
          {hint && <p>{hint}</p>}
          <div id={listId} role="listbox" aria-label="本地项目" className={s.results}>
            {results.map((choice, i) => <button ref={i === highlighted ? active : null}
              type="button" role="option" key={choice.value} id={listId + '-' + i} tabIndex={-1}
              aria-selected={value === choice.value} data-active={highlighted === i}
              onPointerMove={event => { if (event.pointerType === 'mouse') setIndex(i) }}
              onClick={() => select(choice)}>
              <span>{choice.label}<small title={choice.hint}>{choice.hint}</small></span>
              {value === choice.value && <Check size={16} aria-hidden />}
            </button>)}
          </div>
          {!results.length && <p role="status">{choices.length ? '未找到匹配的项目' : '还没有本地项目'}</p>}
          <button type="button" className={s.manage} onClick={() => { setOpen(false); addProject() }}>
            <FolderPlus size={16} />管理本地项目
          </button>
        </Glass>
      </Popover.Content>
    </Popover.Portal>
  </Popover.Root>
}

export function Picker<T extends string>({
  name, icon, value, choices, onChange, fallback = '未选择', hint, disabled, className = '', addProject
}: Props<T>) {
  const label = choices.find(choice => choice.value === value)?.label ?? fallback
  const trigger = <button type="button" className={styles.option + ' ' + className}
    aria-label={name + ' · ' + label} disabled={disabled} title={hint || name + ' · ' + label}>
    {icon}<span>{label}</span><ChevronDown size={13} />
  </button>
  if (addProject) return <ProjectPicker trigger={trigger} name={name} choices={choices}
    value={value} hint={hint} onChange={onChange} addProject={addProject} />
  return <Menu.Root>
    <Menu.Trigger asChild>{trigger}</Menu.Trigger>
    <Menu.Portal>
      <Menu.Content side="top" align="start" sideOffset={9} collisionPadding={10} className={styles.roles}>
        <Menu.Label className={styles.menuLabel}>{name}</Menu.Label>
        {hint && <Menu.Label className={styles.hint}>{hint}</Menu.Label>}
        <Menu.RadioGroup value={value} onValueChange={next => onChange(next as T)}>
          {choices.map(choice => <Menu.RadioItem key={choice.value} value={choice.value}>
            {choice.icon}
            {choice.image && <img src={choice.image} width="26" height="26" alt="" />}
            <div>{choice.label}{choice.hint && <small>{choice.hint}</small>}</div>
            <Menu.ItemIndicator><Check size={15} /></Menu.ItemIndicator>
          </Menu.RadioItem>)}
        </Menu.RadioGroup>
      </Menu.Content>
    </Menu.Portal>
  </Menu.Root>
}

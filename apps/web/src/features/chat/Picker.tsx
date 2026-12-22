import type { ReactNode } from 'react'
import * as Menu from '@radix-ui/react-dropdown-menu'
import { Check, ChevronDown, FolderPlus } from 'lucide-react'
import styles from './chat.module.scss'

interface Choice<T extends string> {
  value: T
  label: string
  hint?: string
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

export function Picker<T extends string>({
  name, icon, value, choices, onChange, fallback = '未选择', hint, disabled, className = '', addProject
}: Props<T>) {
  const label = choices.find(choice => choice.value === value)?.label ?? fallback
  return <Menu.Root>
    <Menu.Trigger type="button" className={styles.option + ' ' + className}
      aria-label={name + ' · ' + label} disabled={disabled} title={hint || name + ' · ' + label}>
      {icon}<span>{label}</span><ChevronDown size={13} />
    </Menu.Trigger>
    <Menu.Portal>
      <Menu.Content side="top" align="start" sideOffset={9} collisionPadding={10} className={styles.roles}>
        <Menu.Label className={styles.menuLabel}>{name}</Menu.Label>
        {hint && <Menu.Label className={styles.hint}>{hint}</Menu.Label>}
        <Menu.RadioGroup value={value} onValueChange={next => onChange(next as T)}>
          {choices.map(choice => <Menu.RadioItem key={choice.value} value={choice.value}>
            <div>{choice.label}{choice.hint && <small>{choice.hint}</small>}</div>
            <Menu.ItemIndicator><Check size={15} /></Menu.ItemIndicator>
          </Menu.RadioItem>)}
        </Menu.RadioGroup>
        {addProject && <Menu.Item onSelect={addProject}><FolderPlus size={16} />管理本地项目</Menu.Item>}
      </Menu.Content>
    </Menu.Portal>
  </Menu.Root>
}

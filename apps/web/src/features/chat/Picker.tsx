import type { ReactNode } from 'react'
import { FolderPlus } from 'lucide-react'
import { GlassSelect, type SelectOption } from '../../components/GlassSelect'
import styles from './chat.module.scss'

interface Props<T extends string> {
  name: string
  icon: ReactNode
  value: T
  choices: SelectOption<T>[]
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
  return <GlassSelect label={name} icon={icon} value={value} options={choices} onChange={onChange}
    placeholder={fallback} hint={hint} disabled={disabled} side="top" variant="inline"
    className={styles.option + ' ' + className}
    searchPlaceholder={addProject ? '搜索项目名称或路径' : undefined}
    action={addProject && { label: '管理本地项目', icon: <FolderPlus size={16} />, run: addProject }} />
}

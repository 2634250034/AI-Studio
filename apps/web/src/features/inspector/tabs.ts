import { createContext } from 'react'
import type { FileChange } from '@studio/shared'

export type View = 'diff' | 'before' | 'after' | 'current'
export interface Tab {
  traceId: string
  change: FileChange
  view: View
  hunk: number
}

export interface Tabs {
  items: Tab[]
  selected?: string
}

export const OpenChanges = createContext<((traceId: string, changes: FileChange[]) => void) | null>(null)

export function openTabs(state: Tabs, traceId: string, changes: FileChange[]): Tabs {
  const ids = new Set(state.items.map(item => item.change.id))
  const additions = changes.filter(change => !ids.has(change.id))
    .map(change => ({ traceId, change, view: 'diff' as const, hunk: 0 }))
  return { items: [...state.items, ...additions], selected: changes[0]?.id ?? state.selected }
}

export function closeTab(state: Tabs, id: string): Tabs {
  const index = state.items.findIndex(item => item.change.id === id)
  const items = state.items.filter(item => item.change.id !== id)
  return { items, selected: state.selected === id ? (items[index] ?? items.at(-1))?.change.id : state.selected }
}

export function lineFor(view: View, hunk: number, lines: {before: number; after: number}[]) {
  if (view === 'current') return 1
  return lines[hunk]?.[view === 'before' ? 'before' : 'after'] ?? 1
}

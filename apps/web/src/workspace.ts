import { create } from 'zustand'
import type { Effort, ReviewMode } from '@studio/shared'

interface Workspace {
  mode: 'project' | 'workflow'
  projectId: string | null
  selectScope(mode: 'project' | 'workflow', projectId: string | null): void
  skill: string | null
  setSkill(skill: string | null): void
  library: 'skills' | 'quota' | 'credentials' | null
  setLibrary(panel: Workspace['library']): void
  modelName: string
  depth: Effort
  reviewMode?: ReviewMode
  setModel(name: string): void
  setDepth(depth: Effort): void
  setReview(review: ReviewMode): void
  title: string
  traceId: string | null
  debugOpen: boolean
  setTitle(text: string): void
  setTrace(id: string | null): void
  openDebug(id: string): void
  toggleDebug(): void
  closeDebug(): void
}

export const useWorkspace = create<Workspace>(set => ({
  mode: 'project', projectId: null, skill: null, library: null,
  selectScope: (mode, projectId) => set(state => ({
    mode, projectId: mode === 'project' ? projectId : null,
    ...(state.projectId !== projectId || state.mode !== mode ? { modelName: '', depth: 'default' as const, reviewMode: undefined } : {})
  })),
  setSkill: skill => set({ skill }),
  setLibrary: library => set({ library }),
  modelName: '', depth: 'default',
  setModel: modelName => set({ modelName, depth: 'default' }),
  setDepth: depth => set({ depth }),
  setReview: reviewMode => set({ reviewMode }),
  title: '新对话', traceId: null, debugOpen: false,
  setTitle: title => set({ title }),
  setTrace: traceId => set({ traceId }),
  openDebug: traceId => set({ traceId, debugOpen: true }),
  toggleDebug: () => set(state => ({ debugOpen: !state.debugOpen })),
  closeDebug: () => set({ debugOpen: false })
}))

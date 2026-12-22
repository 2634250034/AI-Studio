import { create } from 'zustand'

interface Workspace {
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
  title: '新对话', traceId: null, debugOpen: false,
  setTitle: title => set({ title }),
  setTrace: traceId => set({ traceId }),
  openDebug: traceId => set({ traceId, debugOpen: true }),
  toggleDebug: () => set(state => ({ debugOpen: !state.debugOpen })),
  closeDebug: () => set({ debugOpen: false })
}))

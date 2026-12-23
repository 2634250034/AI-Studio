import { useNavigate } from 'react-router-dom'
import { useLayoutEffect } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { Binding, Effort, Project, ReviewMode, Role, WorkspaceInfo } from '@studio/shared'
import { api } from '../../api'
import { useWorkspace } from '../../workspace'

interface SettingsInput extends Binding {
  role: Role
  binding?: Binding
  info?: WorkspaceInfo
  projects: Project[]
  modelName: string
  depth: Effort
  skill: string | null
  reviewMode?: ReviewMode
}

export function resolveSettings(input: SettingsInput) {
  const { role, binding, info, projects, modelName, depth, skill, reviewMode } = input
  const { mode, projectId } = binding ?? input
  const project = projects.find(p => p.id === projectId)
  const models = info?.modelOptions ?? []
  const model = models.find(m => m.name === modelName) ?? models.find(m => m.name === info?.main)
  const effort = model?.efforts.includes(depth) ? depth : 'default'
  const review = reviewMode ?? info?.reviewDefault ?? 'manual'
  const skills = info?.skills.filter(s => s.roles.includes(role)) ?? []
  const blockedSkill = !!(info && skill && !skills.some(item => item.name === skill))
  return {
    mode, project, projects, models, model, effort, review, skills, skill, blockedSkill,
    ready: !blockedSkill && !!model && (mode === 'workflow' || (mode === 'project' && !!project))
  }
}

export function useSettings(role: Role, binding?: Binding) {
  const navigate = useNavigate()
  const { mode, projectId, skill, setSkill, selectScope,
    modelName, depth, reviewMode, setModel, setDepth, setReview } = useWorkspace()
  const info = useQuery({
    queryKey: ['workspace'], refetchInterval: 30_000, queryFn: ({ signal }) => api<WorkspaceInfo>('/api/workspace', { signal })
  })
  const projects = useQuery({
    queryKey: ['projects'], refetchInterval: 30_000, refetchOnWindowFocus: true, queryFn: ({ signal }) => api<Project[]>('/api/projects', { signal })
  })

  useLayoutEffect(() => {
    if (binding) selectScope(binding.mode === 'workflow' ? 'workflow' : 'project', binding.projectId)
  }, [binding?.mode, binding?.projectId, selectScope])

  const settings = resolveSettings({
    role, mode, projectId, binding, info: info.data, projects: projects.data ?? [], modelName, depth, skill, reviewMode
  })
  return {
    ...settings, showProjects: () => navigate('/projects'), selectScope, setDepth, setReview, setSkill,
    setModel,
    loaded: info.isSuccess, failure: info.isError || (projects.isError && settings.mode !== 'workflow'),
    retry: () => { void info.refetch(); void projects.refetch() }
  }
}

import { useNavigate } from 'react-router-dom'
import { useLayoutEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { Binding, Bot, BotDirectory, Effort, Project, ReviewMode, Role, WorkspaceInfo } from '@studio/shared'
import { api } from '../../api'
import { useWorkspace } from '../../workspace'

interface SettingsInput extends Binding {
  role: Role
  bots?: readonly Bot[]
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
  const botId = binding ? binding.botId : input.botId === 'none' ? undefined : input.botId ?? project?.defaultBotId ?? undefined
  const bots = input.bots?.filter(b => b.enabled && b.projects.some(p => p.projectId === projectId)) ?? []
  const bot = bots.find(b => b.id === botId)
  const unavailable = !!botId && !bot
  const models = info?.modelOptions.filter(m => !botId || (bot?.collaboration ? m.name === bot.defaultModel && bot.models.length > 1 : bot?.models.includes(m.name))) ?? []
  const selection = models.find(m => m.name === modelName)
  const model = selection ?? (modelName.startsWith('personal/') ? undefined
    : models.find(m => m.name === (bot ? bot.defaultModel : info?.main)) ?? (bot ? models[0] : undefined))
  const effort = model?.efforts.includes(depth) ? depth : 'default'
  const permission = mode === 'project' ? project?.executionMode : undefined
  const review = permission === 'readonly' || (permission === 'manual' && reviewMode !== 'readonly')
    ? permission : reviewMode ?? permission ?? (mode === 'project' ? info?.projectReviewDefault : undefined) ?? info?.reviewDefault ?? 'manual'
  const skills = info?.skills.filter(s => s.roles.includes(role) && (!botId || bot?.skills.includes(s.name))) ?? []
  const blockedSkill = !!(info && skill && !skills.some(item => item.name === skill))
  return {
    mode, project, projects, bot, botId, bots, unavailable, models, model, effort, review, skills, skill, blockedSkill,
    ready: !blockedSkill && !!model && (mode === 'workflow' || (mode === 'project' && !!project))
  }
}

export function useSettings(role: Role, binding?: Binding, requestedBot?: string) {
  const [choice, setChoice] = useState({ id: '', model: '' })
  const directory = useQuery({
    queryKey: ['bots'], refetchInterval: 30_000, queryFn: ({ signal }) => api<BotDirectory>('/api/bots', { signal })
  })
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

  const preferred = projects.data?.find(p => p.id === projectId)?.defaultBotId
  const botId = binding ? binding.botId : requestedBot ?? preferred ?? undefined
  const useBot = !!botId && botId !== 'none'
  const settings = resolveSettings({
    role, mode, projectId, binding, botId, bots: directory.data?.bots,
    info: info.data, projects: projects.data ?? [], depth, skill, reviewMode,
    modelName: useBot ? (choice.id === botId ? choice.model : '') : modelName
  })
  return {
    ...settings, showProjects: () => navigate('/projects'), selectScope, setDepth, setReview, setSkill,
    setModel: (name: string) => {
      if (!botId || !useBot) return setModel(name)
      setChoice({ id: botId, model: name })
      setDepth('default')
    },
    fetchingBots: directory.isPending,
    loaded: info.isSuccess, failure: info.isError || (useBot && directory.isError) || (projects.isError && settings.mode !== 'workflow'),
    retry: () => { void info.refetch(); void projects.refetch(); void directory.refetch() }
  }
}

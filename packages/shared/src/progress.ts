import { z } from 'zod'
import type { Project } from './index'

export const ProjectStatusSchema = z.enum(['planned', 'active', 'paused', 'blocked', 'completed'])
export type ProjectStatus = z.infer<typeof ProjectStatusSchema>

export interface ProjectProgress extends Project {
  status: ProjectStatus
  total: number
  done: number
  lastActivityAt: number
  percent: number | null
}

export interface ProjectTask {
  id: string
  projectId: string
  title: string
  done: boolean
  createdAt: number
  updatedAt: number
}

export const TaskInput = z.strictObject({ title: z.string().trim().min(1).max(256).refine(title => !title.includes('\0')) })
export const TaskChanges = TaskInput.partial().extend({ done: z.boolean().optional() })
  .refine(input => input.title !== undefined || input.done !== undefined)

export interface ProgressRepository {
  overview(): ProjectProgress[]
  setStatus(projectId: string, status: ProjectStatus): ProjectProgress
  listTasks(projectId: string): ProjectTask[]
  addTask(projectId: string, title: string): ProjectTask
  updateTask(projectId: string, taskId: string, changes: z.infer<typeof TaskChanges>): ProjectTask
  deleteTask(projectId: string, taskId: string): void
}

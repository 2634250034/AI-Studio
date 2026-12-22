import type { ProjectProgress, ProjectStatus } from '@studio/shared'

export const statusNames: Record<ProjectStatus, string> = {
  planned: '未开始', active: '进行中', paused: '已暂停', blocked: '受阻', completed: '已完成'
}

export function summarize(projects: ProjectProgress[]) {
  const done = projects.reduce((sum, project) => sum + project.done, 0)
  const total = projects.reduce((sum, project) => sum + project.total, 0)
  return {
    active: projects.filter(project => project.status === 'active').length,
    blocked: projects.filter(project => project.status === 'blocked').length,
    done, total, percent: total ? Math.round(100 * done / total) : null
  }
}

export function activity(time: number, now = new Date()) {
  const date = new Date(time)
  const today = now.toDateString() === date.toDateString()
  const format: Intl.DateTimeFormatOptions = today
    ? { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }
    : { month: 'short', day: 'numeric', year: date.getFullYear() === now.getFullYear() ? undefined : 'numeric' }
  return (today ? '今天 ' : '') + new Intl.DateTimeFormat('zh-CN', format).format(date)
}

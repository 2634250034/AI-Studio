export interface User {
  id: string
  name: string
  admin: boolean
  provider: 'admin' | 'wecom' | 'dingtalk' | 'feishu'
}

export const stageNames = ['原型设计', 'UI设计', '测试', '验收', '上线/打包'] as const

export interface ProjectStage {
  index: number
  name: string
  start: string
  end: string
  completedAt: number | null
  completedBy: string | null
}

export interface ProjectAccess {
  ownerId: string
  canManage: boolean
  members: User[]
  stages: ProjectStage[]
}

export interface CollaborationRepository {
  upsertUser(user: User): User
  users(): User[]
  access(projectId: string): ProjectAccess
  setMember(projectId: string, userId: string, enabled: boolean): void
  schedule(projectId: string, index: number, start: string, end: string): void
  complete(projectId: string, index: number): void
  canReadTrace(traceId: string): boolean
}

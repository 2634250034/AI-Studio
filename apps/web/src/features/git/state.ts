import { ApiError } from '../../api'

export type Side = 'staged' | 'worktree'
export type Selection = { side: Side; file: string }
export interface Change { file: string; staged: string; worktree: string; conflict: boolean }
export interface Repository {
  repository: true
  writable: boolean
  branch: string
  large?: string[]
  baselineBranch?: string | null
  protectLargeFiles?: boolean
  head: string
  upstream: string
  ahead: number
  behind: number
  entries: Change[]
  hidden: number
  blockedIndex: boolean
  conflict: boolean
  revision: string
}
export type Snapshot = Repository | { repository: false }

export function selectChange(entries: Change[], current?: Selection): Selection | undefined {
  if (current && entries.some(item => item.file === current.file && item[current.side])) return current
  const item = entries.find(change => change.worktree) ?? entries[0]
  if (item) return { file: item.file, side: item.worktree ? 'worktree' : 'staged' }
}

const errors: Record<string, string> = {
  GIT_STALE: '仓库已变化。请刷新并重新核对文件。',
  GIT_BUSY: '仓库正在执行其他操作，请稍后再试。',
  GIT_READ_ONLY: '当前项目仅允许查看 Git 记录。',
  GIT_DIRTY: '工作区还有改动，请先在本地处理。',
  GIT_PROTECTED: '涉及受保护的路径、内容或暂存项，请在本机处理。',
  GIT_CONFLICT: '仓库存在冲突或未结束的操作，请先在本地处理。',
  GIT_UNSAFE_REPO: '仓库含外部驱动、非常规元数据或不支持的本地配置。请使用本机 Git。',
  GIT_TOO_LARGE: '改动超出安全展示范围，请在本地 Git 查看。',
  GIT_NO_UPSTREAM: '仅支持已关联 origin 的公开 GitHub 分支。',
  GIT_DIVERGED: '本地分支与上游已分叉，无法快进，请在本机处理。',
  GIT_FETCH_FAILED: '拉取失败，请检查上游分支、公开访问权限与网络。',
  NOT_FOUND: '项目不存在或当前账号无权访问。'
}

export function explain(error: unknown) {
  return (error instanceof ApiError && errors[error.code]) || 'Git 操作未完成，请刷新后重试或在本机检查仓库。'
}

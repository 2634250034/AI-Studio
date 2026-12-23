import { z } from 'zod'

export const FileChange = z.strictObject({
  id: z.uuid(),
  path: z.string().min(1).max(4096),
  kind: z.enum(['create', 'modify', 'delete']),
  added: z.int().nonnegative(),
  removed: z.int().nonnegative(),
  beforeVersion: z.string().nullable(),
  afterVersion: z.string().nullable(),
  revertedAt: z.int().nonnegative().nullable().optional(),
  createdAt: z.int().nonnegative()
})
export type FileChange = z.infer<typeof FileChange>

export const ChangeDetail = FileChange.extend({
  before: z.string().nullable(),
  after: z.string().nullable(),
  lines: z.array(z.strictObject({ before: z.int().positive(), after: z.int().positive() }))
})
export type ChangeDetail = z.infer<typeof ChangeDetail>

export interface FileSnapshot extends FileChange {
  beforeMode?: number | null
  afterMode?: number | null
  projectId: string
  conversationId: string
  traceId: string
  spanId: string
  before: string | null
  after: string | null
}

export interface FileJournal {
  prepare(snapshot: FileSnapshot): (applied: boolean) => void
  list(traceId: string): FileChange[]
  revert(traceId: string, ids: string[], apply: () => void): number
  snapshot(traceId: string, id: string): FileSnapshot
}

const fileErrors = new Map([
  ['FILE_SENSITIVE', '内容命中敏感信息保护，无法通过项目授权解除。请勿要求提供密钥。'],
  ['FILE_FORBIDDEN', '路径或链接受保护，请使用项目内允许访问的相对路径。'],
  ['FILE_ACCESS_DENIED', '系统拒绝访问，请检查本机文件或目录权限。'],
  ['FILE_NOT_FOUND', '文件或父目录不存在，请核对项目相对路径。'],
  ['FILE_EXISTS', '目标已存在，请先读取文件并使用精确替换。'],
  ['FILE_TOO_LARGE', '文件超过 512 KiB 限制。'],
  ['FILE_BINARY', '仅支持 UTF-8 文本文件。'],
  ['VERSION_CONFLICT', '文件已变化，请重新读取后再修改。'],
  ['PATCH_NOT_UNIQUE', '原文未匹配或有多处匹配，请重新读取并选取唯一片段。'],
  ['PATCH_UNCHANGED', '替换前后内容相同，未写入文件。']
])

export function fileErrorMessage(code?: string) {
  return code ? fileErrors.get(code) : undefined
}

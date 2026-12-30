import {
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_IMAGE_BYTES,
  MAX_TEXT_FILE_BYTES,
  MAX_TOTAL_ATTACHMENT_BYTES,
  type Attachment
} from '@studio/shared'

export const ACCEPT_FILES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  '.txt', '.md', '.markdown', '.json', '.csv', '.tsv', '.yaml', '.yml', '.xml',
  '.html', '.htm', '.css', '.scss', '.less', '.js', '.jsx', '.mjs', '.cjs',
  '.ts', '.tsx', '.py', '.go', '.rs', '.java', '.kt', '.sql', '.sh', '.zsh',
  '.toml', '.ini', '.log', '.svg'
].join(',')

const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

const uploadMessages: Record<string, string> = {
  INVALID_ATTACHMENT: '不支持的文件类型或文件内容为空',
  UPLOAD_LIMIT: '文件超过大小限制（图片 ≤ 5MB，文本 ≤ 2MB，合计 ≤ 20MB）',
  FILE_SENSITIVE: '为保护安全，禁止上传敏感配置或含密钥的文件',
  UNAUTHORIZED: '登录已失效，请重新登录'
}

export interface PendingAttachment {
  localId: string
  name: string
  kind: 'image' | 'file'
  size: number
  previewUrl?: string
  status: 'uploading' | 'ready' | 'error'
  error?: string
  data?: Attachment
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return bytes + ' B'
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0) + ' KB'
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB'
}

export function validateClientFile(file: File, existingCount: number, existingBytes: number): string | null {
  if (existingCount >= MAX_ATTACHMENTS_PER_MESSAGE) {
    return `单条消息最多上传 ${MAX_ATTACHMENTS_PER_MESSAGE} 个附件`
  }
  const isImage = IMAGE_TYPES.has(file.type)
  const limit = isImage ? MAX_IMAGE_BYTES : MAX_TEXT_FILE_BYTES
  if (file.size === 0) return '文件内容为空'
  if (file.size > limit) return isImage ? '单张图片不能超过 5MB' : '单个文本文件不能超过 2MB'
  if (existingBytes + file.size > MAX_TOTAL_ATTACHMENT_BYTES) return '附件总大小不能超过 20MB'
  return null
}

export async function uploadAttachment(file: File, signal?: AbortSignal): Promise<Attachment> {
  const form = new FormData()
  form.append('file', file, file.name || 'attachment')
  const response = await fetch('/api/attachments', {
    method: 'POST',
    body: form,
    signal
  })
  if (response.status === 401) window.dispatchEvent(new Event('studio:unauthorized'))
  if (!response.ok) {
    const info = await response.json().catch(() => null)
    throw new Error(uploadMessages[info?.code] ?? '上传失败，请重试')
  }
  return response.json() as Promise<Attachment>
}

import { z } from 'zod'

export const MAX_ATTACHMENTS_PER_MESSAGE = 6
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024
export const MAX_TEXT_FILE_BYTES = 2 * 1024 * 1024
export const MAX_TOTAL_ATTACHMENT_BYTES = 20 * 1024 * 1024
export const DEFAULT_ATTACHMENT_PROMPT = '请查看并分析附件'
export const ALLOWED_IMAGE_MIMES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const
export type AllowedImageMime = (typeof ALLOWED_IMAGE_MIMES)[number]

export const AttachmentSchema = z.strictObject({
  id: z.uuid(),
  kind: z.enum(['image', 'file']),
  name: z.string().min(1).max(255),
  mime: z.string().min(1).max(128),
  size: z.int().positive(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  url: z.string().min(1).max(256)
})

export type Attachment = z.infer<typeof AttachmentSchema>

export type ResolvedAttachment =
  | { kind: 'image'; name: string; mime: AllowedImageMime; data: string }
  | { kind: 'file'; name: string; mime: string; text: string; truncated?: boolean }

export type AttachmentResolver = (attachment: Attachment) => Promise<ResolvedAttachment | null>

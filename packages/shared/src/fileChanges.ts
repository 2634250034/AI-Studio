import { z } from 'zod'

export const FileChange = z.strictObject({
  id: z.uuid(),
  path: z.string().min(1).max(4096),
  kind: z.enum(['create', 'modify', 'delete']),
  added: z.int().nonnegative(),
  removed: z.int().nonnegative(),
  beforeVersion: z.string().nullable(),
  afterVersion: z.string().nullable(),
  createdAt: z.int().nonnegative()
})
export type FileChange = z.infer<typeof FileChange>

export interface FileSnapshot extends FileChange {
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
  snapshot(traceId: string, id: string): FileSnapshot
}

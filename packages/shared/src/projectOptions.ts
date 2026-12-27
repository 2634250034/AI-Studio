import { z } from 'zod'

export const largeFileLimit = 10 * 1024 * 1024
export const executionMode = z.enum(['readonly', 'manual', 'auto'])
export const executionLabels = { readonly: '只读', manual: '逐次审核', auto: '项目内完全访问' }
export const projectOptions = z.strictObject({
  defaultBotId: z.uuid().nullable().default(null),
  initializeGit: z.boolean().default(false),
  protectLargeFiles: z.boolean().default(true),
  executionMode: executionMode.optional(),
  trusted: z.boolean().default(false),
  baselineBranch: z.string().trim().min(1).max(200).nullable().default(null)
})
export type ProjectOptions = z.infer<typeof projectOptions>

import { z } from 'zod'

export const largeFileLimit = 10 * 1024 * 1024
export const projectOptions = z.strictObject({
  defaultBotId: z.uuid().nullable().default(null),
  initializeGit: z.boolean().default(false),
  protectLargeFiles: z.boolean().default(true),
  trusted: z.boolean().default(false),
  baselineBranch: z.string().trim().min(1).max(200).nullable().default(null)
})
export type ProjectOptions = z.infer<typeof projectOptions>

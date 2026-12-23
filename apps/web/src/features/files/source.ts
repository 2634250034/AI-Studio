import { z } from 'zod'

export const content = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('text'), text: z.string(), size: z.int().nonnegative() }),
  z.object({ kind: z.enum(['large', 'binary']), size: z.int().nonnegative() }),
  z.object({ kind: z.literal('protected') })
])

export function fileUrl(projectId: string, path: string, offset?: number) {
  const endpoint = '/api/projects/' + encodeURIComponent(projectId) + '/files'
  const query = new URLSearchParams({ path })
  if (offset === undefined) return endpoint + '/content?' + query
  query.set('offset', String(offset))
  return endpoint + '?' + query
}

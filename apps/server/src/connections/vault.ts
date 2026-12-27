import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { StudioError } from '@studio/shared'
import { z } from 'zod'

const text = z.string().min(1)
export const personalEffort = z.enum(['low', 'medium', 'high'])
const grant = z.object({
  access: text, refresh: text, idToken: text, expires: z.number(), scopes: z.array(text)
})
const registration = z.object({
  id: z.uuid(), owner: text, service: z.enum(['chatgpt', 'google']), client: text, subject: text,
  email: z.string(), grant: grant.nullable(), expired: z.boolean(),
  // Older versions marked any model 403 as expired. Only a rejected grant is final.
  invalidGrant: z.boolean().optional(),
  models: z.array(z.object({
    slug: text.max(128), label: text.max(160), efforts: z.array(personalEffort).optional(),
    windowTokens: z.int().positive().optional()
  }))
})
const schema = z.object({
  host: z.string().regex(/^urn:uuid:/), accounts: z.array(registration), selected: z.record(z.string(), text)
})
export type Registration = z.infer<typeof registration>
export type Grant = z.infer<typeof grant>
type Records = z.infer<typeof schema>

// A single server owns the data directory. Replace the private file as one unit, including rotated tokens.
export function createVault(root?: string) {
  const dir = root && join(root, 'data')
  const path = dir && join(dir, '.model-accounts.json')
  let data: Records = { host: 'urn:uuid:' + randomUUID(), accounts: [], selected: {} }
  if (path) {
    try {
      if (dir && lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error()
      const info = lstatSync(path, { throwIfNoEntry: false })
      if (info) {
        if (!info.isFile() || info.nlink !== 1 || (info.mode & 0o077) !== 0) throw new Error()
        data = schema.parse(JSON.parse(readFileSync(path, 'utf8')))
      }
    } catch { throw new StudioError('ACCOUNT_STORE_UNSAFE') }
  }

  function update(edit: (draft: Records) => void) {
    const draft = structuredClone(data)
    edit(draft)
    const next = schema.parse(draft)
    if (dir && path) {
      const temp = path + '.' + randomUUID()
      try {
        mkdirSync(dir, { recursive: true, mode: 0o700 })
        if (lstatSync(dir).isSymbolicLink()) throw new Error()
        writeFileSync(temp, JSON.stringify(next), { flag: 'wx', mode: 0o600, flush: true })
        renameSync(temp, path)
      } catch {
        try { unlinkSync(temp) } catch { /* Temporary file was never created. */ }
        throw new StudioError('ACCOUNT_STORE_FAILED')
      }
    }
    data = next
  }

  function find(owner: string, id: string) {
    const account = data.accounts.find(a => a.owner === owner && a.id === id)
    if (!account) throw new StudioError('NOT_FOUND')
    return account
  }
  function replace(account: Registration) {
    update(draft => {
      const i = draft.accounts.findIndex(a => a.id === account.id && a.owner === account.owner)
      if (i === -1) draft.accounts.push(account)
      else draft.accounts[i] = account
    })
  }
  return { read: () => data, find, replace, update }
}

import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import type { FastifyRequest } from 'fastify'
import type { Store, Tool, User } from '@studio/shared'
import { openDatabase } from '@studio/database'
import { createRuntime, type ModelDependencies } from '@studio/ai-core'
import { createMeetingService } from './meetings/service'
import type { ModelRegistry } from './models'

type Base = ModelDependencies & { skills: NonNullable<ModelDependencies['skills']> }
export const administrator: User = { id: 'admin', name: '管理员', provider: 'admin', admin: true }

export function createScopes(base: Base, database: string, tools: Tool[], sanitize: <T>(data: T) => T, models: ModelRegistry) {
  const shutdown = new AbortController()
  const members = new Map<string, ReturnType<typeof create>>()

  function create(user: User) {
    const workspace = base.store.forUser(user)
    // The original meetings and role profiles belong to the administrator.
    const filename = createHash('sha256').update(user.id).digest('hex') + '.sqlite'
    const personalPath = database === ':memory:' ? database : join(dirname(database), 'people', filename)
    const personal = user.admin ? base.store : openDatabase(personalPath, {
      details: base.config.trace.enabled, sanitize
    })
    const chat = { ...workspace, getProfile: personal.getProfile }
    return {
      workspace, personal,
      runtime: createRuntime({ ...base, store: chat, resolve: (name, bot) => models.resolve(user, name, bot), tools: user.admin ? tools : [] }),
      meetings: createMeetingService({ ...base, store: personal }, shutdown.signal)
    }
  }

  function scope(req: FastifyRequest) {
    const user = req.user
    if (!user) throw new Error('Missing authenticated session')
    let current = members.get(user.id)
    if (!current) {
      current = create(user)
      members.set(user.id, current)
    }
    return current
  }
  return {
    scope,
    stop: () => shutdown.abort(),
    close() {
      for (const { personal } of members.values()) if (personal !== base.store) personal.close()
      members.clear()
      base.store.close()
    }
  }
}
export type Scope = ReturnType<typeof createScopes>['scope']

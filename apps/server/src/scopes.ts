import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import type { FastifyRequest } from 'fastify'
import { StudioError, type Store, type Tool, type User } from '@studio/shared'
import { openDatabase } from '@studio/database'
import { createRuntime, type ModelDependencies } from '@studio/ai-core'
import { createTerminals } from './workspace/terminal'
import { createWorkspaceTools } from './workspace'
import { createFigmaBridgeTools } from './figma-bridge/tools'
import type { FigmaBridgeHub } from './figma-bridge/hub'
import { createMeetingService } from './meetings/service'
import type { AttachmentResolver } from '@studio/shared'
import type { PreviewResolver } from './runners'
import type { ModelRegistry } from './models'

type Base = ModelDependencies & { skills: NonNullable<ModelDependencies['skills']> }
export const administrator: User = { id: 'admin', name: '管理员', provider: 'admin', admin: true }

export function createScopes(base: Base, database: string, tools: Tool[], sanitize: <T>(data: T) => T, models: ModelRegistry, enableWorkspace: boolean, githubApp = () => base.config.githubApp, figmaToken?: () => string | null, figmaHub?: FigmaBridgeHub, previewResolver?: () => PreviewResolver | null, attachmentResolver?: (ownerId: string) => AttachmentResolver) {
  const terminals = createTerminals(base.config.terminal, database)
  const shutdown = new AbortController()
  const members = new Map<string, ReturnType<typeof create>>()

  function create(user: User) {
    const store = base.store.forUser(user)
    const assignable = () => {
      const names = new Set(models.workspace(user).modelOptions.map(model => model.name))
      return store.bots.assignable().filter(bot => bot.models.some(name => names.has(name)))
    }
    const workspace: Store = {
      ...store,
      setExecutionMode(id, mode) {
        store.setExecutionMode(id, mode)
        terminals.stopProject(id)
      },
      bots: { ...store.bots, assignable },
      addProject(name, path, options) {
        if (options?.defaultBotId && !assignable().some(bot => bot.id === options.defaultBotId)) {
          throw new StudioError('BOT_UNAVAILABLE')
        }
        if (user.admin && enableWorkspace && options && !options.executionMode && base.config.auth) {
          return store.addProject(name, path, { ...options, executionMode: 'auto' })
        }
        return store.addProject(name, path, options)
      }
    }
    // The original meetings and role profiles belong to the administrator.
    const filename = createHash('sha256').update(user.id).digest('hex') + '.sqlite'
    const personalPath = database === ':memory:' ? database : join(dirname(database), 'people', filename)
    const personal = user.admin ? base.store : openDatabase(personalPath, {
      details: base.config.trace.enabled, sanitize
    })
    const chat = { ...workspace, getProfile: personal.getProfile }
    return {
      workspace, personal,
      runtime: createRuntime({
        ...base, store: chat, resolve: (name, bot) => models.resolve(user, name, bot), tools: user.admin ? tools : [],
        resolveAttachment: attachmentResolver?.(user.id),
        dynamicTools: figmaHub ? () => createFigmaBridgeTools(user.id, figmaHub, sanitize) : undefined,
        projectTools: enableWorkspace && user.admin ? (projectId, conversationId) => createWorkspaceTools({
          store: chat, projectId, conversationId, sanitize, terminals, githubApp: githubApp(), currentGitHubApp: githubApp,
          checks: base.config.checkCommands, deployTargets: base.config.deployTargets, figmaToken, preview: previewResolver?.() ?? null
        }) : undefined
      }),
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
    scope, terminals,
    stop() { terminals.close(); shutdown.abort() },
    close() {
      for (const { personal } of members.values()) if (personal !== base.store) personal.close()
      members.clear()
      base.store.close()
    }
  }
}
export type Scope = ReturnType<typeof createScopes>['scope']

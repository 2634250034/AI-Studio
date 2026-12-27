import { BotInput, IdParam, StudioError, type Bot, type BotDirectory, type Role } from '@studio/shared'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import type { Scope } from './scopes'
import type { ModelRegistry } from './models'

const edit = z.strictObject({ revision: z.int().positive(), bot: BotInput })

export function registerBots(app: FastifyInstance, scope: Scope, models: ModelRegistry,
  skills: { name: string; roles: Role[] }[], toolNames: string[], sanitize: <T>(value: T) => T) {
  function permitted(names: string[], bot: Bot) {
    const available = names.filter(name => bot.models.includes(name))
    return { ...bot, models: available,
      defaultModel: bot.collaboration && !available.includes(bot.defaultModel) ? '' : available.includes(bot.defaultModel) ? bot.defaultModel : available[0] ?? '',
      tools: [] }
  }

  app.get('/api/bots/assignable', async req => {
    return scope(req).workspace.bots.assignable()
      .map(({ id, name, title, avatar }) => ({ id, name, title, avatar }))
  })

  app.get('/api/bots', async (req): Promise<BotDirectory> => {
    const bots = scope(req).workspace.bots.list()
    const canManage = req.user.admin
    const names = models.workspace(req.user).modelOptions.map(model => model.name)
    return sanitize({ canManage, tools: canManage ? toolNames : [],
      bots: canManage ? bots : bots.map(bot => permitted(names, bot)) })
  })

  function save(req: FastifyRequest, data: BotInput, update?: { id: string; revision: number }) {
    const options = models.workspace(req.user).modelOptions
    if (data.enabled && data.models.some(name => !options.some(m => m.name === name))) throw new StudioError('INVALID_MODEL')
    if (data.enabled && data.skills.some(name => !skills.some(s => s.name === name))) throw new StudioError('SKILL_FORBIDDEN')
    if (data.enabled && data.tools.some(name => !toolNames.includes(name))) throw new StudioError('TOOL_FORBIDDEN')
    return scope(req).workspace.bots.save(data, update)
  }

  app.post('/api/bots', async (req, reply) => {
    if (!req.user.admin) throw new StudioError('FORBIDDEN')
    return reply.code(201).send(save(req, BotInput.parse(req.body)))
  })
  app.put('/api/bots/:id', async req => {
    if (!req.user.admin) throw new StudioError('FORBIDDEN')
    const { id } = IdParam.parse(req.params)
    const { revision, bot } = edit.parse(req.body)
    return save(req, bot, { id, revision })
  })
}

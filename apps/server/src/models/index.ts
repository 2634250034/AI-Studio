import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { createProvider, createRedactor } from '@studio/ai-core'
import { contextBudget, parseConfig, type RuntimeConfig } from '@studio/config'
import { AccountInfo, Catalog, modelBrand, StudioError, type Bot, type ModelCenter, type ModelEntry, type Provider, type User } from '@studio/shared'
import { createConnections, type PersonalModel } from '../connections'
import { discoverWithLimits, discovery, endpoints } from './presets'
import { modelNetwork } from './network'
import { persistCenter } from './persist'

type Center = NonNullable<RuntimeConfig['modelCenter']>
const update = Catalog.extend({
  revision: z.uuid(),
  providers: z.array(AccountInfo.extend({ API_KEY: z.string().optional(), API_URL: z.string().optional() })).max(64)
})

function initial(config: RuntimeConfig): Center {
  return config.modelCenter ?? {
    defaultModel: config.models.main || null,
    providers: [],
    models: config.modelOptions.map(({ name, efforts, windowTokens, maxInputTokens }) => ({
      providerId: 'system', name, modelId: name, enabled: true, members: null, windowTokens, maxInputTokens,
      efforts: efforts.filter(e => e !== 'default'), price: config.pricingUsdPerMillion[name]
    }))
  }
}

interface Options {
  config: RuntimeConfig
  root?: string
  preview: boolean
  provider?: Provider
}

export function createModelCenter({ config, root, preview, provider }: Options) {
  const personal = createConnections(config, preview, root)
  let center = initial(config)
  let revision = randomUUID()
  let saving = false
  let version = personal.version()
  let redactor = createRedactor(config, personal.secrets())
  function currentRedactor() {
    if (version !== personal.version()) {
      version = personal.version()
      redactor = createRedactor(config, personal.secrets())
    }
    return redactor
  }
  const active = new Set<{ scrub: typeof redactor.sanitize }>()
  const network = modelNetwork()
  // Keep old credentials masked while a stream started before a key rotation is still running.
  function sanitize<T>(value: T): T {
    let result = currentRedactor().sanitize(value)
    for (const item of active) if (item.scrub !== redactor.sanitize) result = item.scrub(result)
    return result
  }
  function stream() {
    const item = { scrub: currentRedactor().sanitize }
    active.add(item)
    return { ...redactor.stream(), close: () => active.delete(item) }
  }

  function visible(user: User): (ModelEntry | PersonalModel)[] {
    const shared = center.models.filter(m => m.enabled && (user.admin || m.members === null || m.members.includes(user.id))
      && (m.providerId === 'system' || center.providers.some(p => p.id === m.providerId && p.enabled)))
    return [...shared, ...personal.models(user.id)]
  }

  function workspace(user: User, models = visible(user)) {
    const active = personal.selected(user.id)
    const main = active ? models.find(m => m.name === active)
      : models.find(m => m.name === center.defaultModel) ?? models.find(m => !('source' in m))
    return {
      main: main?.name ?? '',
      modelOptions: models.map(m => {
        const brand = 'source' in m ? (m.source === 'chatgpt' ? 'openai' as const : 'gemini' as const)
          : center.providers.find(p => p.id === m.providerId)?.preset ?? modelBrand(m.modelId)
        return {
          ...('source' in m ? { source: m.source, displayName: m.displayName, label: m.label } : {}),
          ...(brand && { brand }),
          name: m.name, windowTokens: m.windowTokens, maxInputTokens: m.maxInputTokens,
          ...contextBudget(config.context, m), efforts: ['default' as const, ...m.efforts]
        }
      })
    }
  }

  function connect(model: ModelEntry, test = false) {
    const account = center.providers.find(p => p.id === model.providerId)
    if (!account && model.providerId !== 'system') throw new StudioError('INVALID_MODEL')
    const connection = account && !preview ? account : config
    const settings = {
      ...config, personalOnly: false, API_URL: connection.API_URL, API_KEY: connection.API_KEY, protocol: connection.protocol,
      context: test ? { ...config.context, outputReserveTokens: 64 } : config.context,
      pricingUsdPerMillion: model.price ? { [model.modelId]: model.price } : {}
    }
    return provider ?? createProvider(settings, account && !preview ? network.send : fetch)
  }

  function resolve(user: User, requested?: string, bot?: Bot) {
    const available = visible(user).filter(m => !bot || bot.models.includes(m.name))
    const { main, modelOptions } = workspace(user, available)
    const name = requested ?? (bot ? available.find(m => m.name === bot.defaultModel)?.name ?? available[0]?.name : main)
    const model = available.find(m => m.name === name)
    if (!model) throw new StudioError('INVALID_MODEL')
    if ('source' in model) {
      return { config: { ...config, modelOptions, models: { ...config.models, main: name, compressor: name } },
        provider: personal.provider(user.id, model) }
    }
    const run = connect(model)
    const account = center.providers.find(p => p.id === model.providerId)
    const selected = revision
    // Preserve the legacy system compressor. Managed connections keep all history on the selected account.
    const compressor = account || bot ? name : config.models.compressor ?? config.models.main
    const compress = provider ?? createProvider(config)
    const dispatch: Provider = input => {
      if (revision !== selected) {
        const current = visible(user).find(m => m.name === name)
        const connection = center.providers.find(p => p.id === model.providerId)
        if (!isDeepStrictEqual(model, current) || !isDeepStrictEqual(account, connection)) {
          throw new StudioError('INVALID_MODEL')
        }
      }
      return input.model === name ? run({ ...input, model: model.modelId }) : compress(input)
    }
    const runtime = { ...config, modelOptions, models: { ...config.models, main: name, compressor } }
    return { config: runtime, provider: dispatch }
  }

  function register(app: FastifyInstance, users: () => User[], isCurrent: (req: FastifyRequest) => boolean) {
    personal.register(app, isCurrent)
    app.addHook('onClose', async () => network.close())
    const admin = (req: FastifyRequest) => {
      if (!req.user.admin) throw new StudioError('FORBIDDEN')
    }
    function summary(): ModelCenter {
      return sanitize({
        revision, preview, systemDisabled: !!config.personalOnly, reserve: config.context.outputReserveTokens, systemProtocol: config.protocol,
        members: users().filter(user => !user.admin), defaultModel: center.defaultModel, models: center.models,
        providers: center.providers.map(({ id, protocol, name, enabled, preset }) => ({ id, protocol, name, enabled, preset }))
      })
    }

    app.get('/api/admin/models', async req => {
      admin(req)
      return summary()
    })
    app.post('/api/admin/models/discover', async req => {
      admin(req)
      const { preset, key, id } = discovery.parse(req.body)
      if (preview) {
        if (key) throw new StudioError('INVALID_INPUT')
        return {
          models: ['Demo Pro', 'Demo Lite'],
          limits: {
            'Demo Pro': { windowTokens: 128000, maxOutputTokens: 16384 },
            'Demo Lite': { windowTokens: 128000, maxOutputTokens: 8192 }
          }
        }
      }
      const previous = center.providers.find(p => p.id === id && p.preset === preset && p.API_URL === endpoints[preset])
      const secret = key ?? previous?.API_KEY
      if (!secret) throw new StudioError('KEY_REQUIRED')
      return sanitize(await discoverWithLimits(preset, secret, network.send))
    })

    app.put('/api/admin/models', async req => {
      admin(req)
      const body = update.parse(req.body)
      if (saving || body.revision !== revision) throw new StudioError('VERSION_CONFLICT')
      const known = new Set(users().map(user => user.id))
      if (body.models.some(m => m.members?.some(id => !known.has(id)))) throw new StudioError('INVALID_MEMBER')
      const providers = body.providers.map(p => {
        const prev = center.providers.find(item => item.id === p.id)
        if (preview) {
          if (p.API_KEY || p.API_URL) throw new StudioError('INVALID_INPUT')
          return { ...p, API_KEY: 'demo-placeholder', API_URL: 'https://demo.invalid' }
        }
        if (p.preset) {
          if (p.API_URL || (!p.API_KEY && (prev?.preset !== p.preset || prev.API_URL !== endpoints[p.preset]))) {
            throw new StudioError('KEY_REQUIRED')
          }
          return { ...p, protocol: p.preset === 'claude' ? 'anthropic' : 'openai',
            API_URL: endpoints[p.preset], API_KEY: p.API_KEY ?? prev?.API_KEY }
        }
        if (p.API_URL !== undefined && !p.API_KEY) throw new StudioError('KEY_REQUIRED')
        if (!prev && (!p.API_KEY || !p.API_URL)) throw new StudioError('KEY_REQUIRED')
        return { ...p, API_KEY: p.API_KEY ?? prev?.API_KEY, API_URL: p.API_URL ?? prev?.API_URL }
      })
      if (body.models.some(m => m.name.startsWith('personal/'))) throw new StudioError('INVALID_CATALOG')
      let next: RuntimeConfig
      try {
        next = parseConfig({ ...config, modelCenter: { providers, models: body.models, defaultModel: body.defaultModel } })
      } catch { throw new StudioError('INVALID_CATALOG') }
      const nextRedactor = createRedactor(next, personal.secrets())
      const labels = [...providers.map(p => p.name), ...body.models.flatMap(m => [m.name, m.modelId])]
      if (labels.some(s => nextRedactor.sanitize(s) !== s || sanitize(s) !== s)) throw new StudioError('INVALID_CATALOG')
      saving = true
      try {
        if (!preview) {
          if (!root) throw new StudioError('CONFIG_WRITE_FAILED')
          await persistCenter(root, config, next)
        }
        config = next
        redactor = nextRedactor
        center = initial(next)
        revision = randomUUID()
        return summary()
      } finally { saving = false }
    })

    let testing = false
    app.post('/api/admin/models/test', async req => {
      admin(req)
      const body = z.strictObject({ revision: z.uuid(), name: z.string().max(256) }).parse(req.body)
      if (body.revision !== revision) throw new StudioError('VERSION_CONFLICT')
      if (testing) throw new StudioError('TEST_BUSY')
      const model = center.models.find(m => m.name === body.name)
      if (!model) throw new StudioError('INVALID_MODEL')
      const run = connect(model, true)
      testing = true
      const started = Date.now()
      try {
        const result = await run({
          signal: AbortSignal.timeout(15000), model: model.modelId, onRequest: async () => {}, onDelta: () => {},
          layers: ['Reply only OK.', { tools: [], skills: [] }, { profile: null, skills: [] },
            { messages: [{ id: 'probe', role: 'user', text: 'OK' }], snapshot: null, roleAnchor: null }]
        })
        if (!result.text.trim() || result.calls.length) throw new StudioError('MODEL_TEST_FAILED')
        return { elapsedMs: Date.now() - started, preview }
      } catch { throw new StudioError('MODEL_TEST_FAILED') }
      finally { testing = false }
    })
  }
  return { register, resolve, workspace, sanitize, stream }
}
export type ModelRegistry = ReturnType<typeof createModelCenter>

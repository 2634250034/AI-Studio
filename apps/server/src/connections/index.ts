import { randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import type { RuntimeConfig } from '@studio/config'
import { createProvider } from '@studio/ai-core'
import { IdParam, StudioError, type Connections, type LoginService, type ModelEntry, type PersonalAccount, type Provider } from '@studio/shared'
import { begin, exchange, geminiRoot, googleChatModels, hasGoogleModelScopes, isGoogleChatModel, listPersonal, renew, resource, revoke, serviceInput, type Attempt } from './oauth'
import { createVault, type Registration } from './vault'

const callback = z.object({
  state: z.string().length(43), code: z.string().min(1).max(8192).optional(),
  error: z.string().optional(), client_id: z.string().min(1).max(512).optional()
})
const prefix = '/api/connections'
const request = z.strictObject({ service: serviceInput, id: z.uuid().optional() })
const modelName = (id: string, slug: string) => 'personal/' + id + '/' + slug
const needsConsent = (account: Registration) => account.service === 'google' &&
  !!account.grant && !hasGoogleModelScopes(account.grant.scopes)

function visibleModels(account: Registration, preview: boolean) {
  if (preview || account.service !== 'google') return account.models
  return googleChatModels.flatMap(id => account.models.filter(model => model.slug === id))
}

function summary(a: Registration, preview: boolean): PersonalAccount {
  const short = a.id.slice(0, 6)
  const label = (a.service === 'chatgpt' ? 'ChatGPT' : 'Gemini') + ' · ' + (a.email || '个人账号') + ' · ' + short
  return {
    id: a.id, service: a.service, label, expiresAt: a.grant?.expires ?? null,
    status: !a.grant ? 'signedOut' : a.invalidGrant || (!preview && needsConsent(a)) ? 'expired' : 'connected',
    models: a.grant ? visibleModels(a, preview).map(m => ({ name: modelName(a.id, m.slug), modelId: m.slug, label: m.label })) : []
  }
}

export interface PersonalModel extends ModelEntry {
  source: LoginService
  label: string
  displayName: string
}

export function createConnections(config: RuntimeConfig, preview: boolean, root?: string) {
  const vault = createVault(preview ? undefined : root)
  const refreshing = new Map<string, Promise<Registration>>()
  const attempts = new Map<string, Attempt & { owner: string; session?: string; until: number }>()
  const origin = config.auth?.publicOrigin ?? ''
  const chatgpt = !!root && /^http:\/\/127\.0\.0\.1(:\d+)?$/.test(origin)
  const google = !!root && !!config.modelAuth?.google
  const canStartLogin = (service: LoginService) => service === 'chatgpt' ? chatgpt : google
  const allowed = (service: LoginService) => preview || (service === 'chatgpt' ? !!root : google)
  const accounts = (owner: string) => vault.read().accounts.filter(a => a.owner === owner)
  function selected(owner: string) {
    const saved = vault.read().selected[owner]
    if (!saved || preview) return saved ?? null
    const [, id, slug] = saved.split('/')
    const account = accounts(owner).find(a => a.id === id)
    if (account?.service !== 'google' || isGoogleChatModel(slug)) return saved
    const replacement = visibleModels(account, preview)[0]
    return replacement ? modelName(account.id, replacement.slug) : null
  }

  function models(owner: string): PersonalModel[] {
    return accounts(owner).filter(a => a.grant && (preview || !needsConsent(a)) && allowed(a.service)).flatMap(a => visibleModels(a, preview).map(m => ({
      providerId: a.id, name: modelName(a.id, m.slug), modelId: m.slug, enabled: true, members: [owner],
      windowTokens: m.windowTokens && m.windowTokens > config.context.outputReserveTokens
        ? m.windowTokens : config.context.windowTokens,
      efforts: m.efforts ?? [], source: a.service, label: m.label,
      displayName: m.label + ' · ' + (a.service === 'chatgpt' ? 'ChatGPT' : 'Gemini') + ' ' + a.id.slice(0, 6)
    })))
  }

  function replaceIfCurrent(account: Registration, next: Registration) {
    if (!account.grant || vault.find(account.owner, account.id).grant?.access !== account.grant.access) {
      throw new StudioError('ACCOUNT_EXPIRED')
    }
    vault.replace(next)
    return next
  }

  const renewalWindow = 5 * 60_000
  async function recover(account: Registration, force: boolean) {
    // Validate a legacy flag without rotating a still-usable refresh token.
    if (!force && account.expired && account.grant!.expires > Date.now() + renewalWindow) {
      try {
        await listPersonal(config, account)
        return replaceIfCurrent(account, { ...account, expired: false })
      } catch (error) {
        if (!(error instanceof StudioError) || !['ACCOUNT_UNAUTHORIZED', 'ACCOUNT_FORBIDDEN'].includes(error.code)) throw error
      }
    }
    const grant = await renew(config, account).catch(error => {
      if (error instanceof StudioError) {
        if (error.code === 'ACCOUNT_EXPIRED') replaceIfCurrent(account, { ...account, expired: true, invalidGrant: true })
        if (error.code === 'NO_PLAN_ACCESS') throw new StudioError('ACCOUNT_FORBIDDEN')
        throw error
      }
      throw new StudioError('PROVIDER_NETWORK_ERROR', true)
    })
    return replaceIfCurrent(account, { ...account, grant, expired: false })
  }

  async function valid(owner: string, id: string, rejected?: Registration) {
    const account = vault.find(owner, id)
    if (!account.grant || account.invalidGrant || !allowed(account.service)) throw new StudioError('ACCOUNT_EXPIRED')
    if (!preview && needsConsent(account)) throw new StudioError('ACCOUNT_EXPIRED')
    if (account.service === 'google' && !preview && account.client !== config.modelAuth?.google?.clientId) {
      throw new StudioError('LOGIN_NOT_CONFIGURED')
    }
    if (preview) return account
    const pending = refreshing.get(id)
    if (pending) return pending
    // Another request may already have rotated the rejected access token.
    const force = rejected?.grant?.access === account.grant.access
    if (!force && !account.expired && account.grant.expires > Date.now() + renewalWindow) return account
    const task = recover(account, force).finally(() => refreshing.delete(id))
    refreshing.set(id, task)
    return task
  }

  async function authorized<T>(owner: string, id: string, run: (account: Registration, retry: boolean) => Promise<T>) {
    const account = await valid(owner, id)
    try {
      return await run(account, false)
    } catch (error) {
      if (!(error instanceof StudioError) || error.code !== 'ACCOUNT_UNAUTHORIZED') throw error
      return run(await valid(owner, id, account), true)
    }
  }

  async function refreshModels(owner: string, id: string) {
    return authorized(owner, id, async account => {
      if (!preview) {
        const models = await listPersonal(config, account)
        replaceIfCurrent(account, { ...account, models })
      }
    })
  }

  function provider(owner: string, model: PersonalModel): Provider {
    return input => authorized(owner, model.providerId, async (account, retry) => {
      input.signal.throwIfAborted()
      if (!visibleModels(account, preview).some(m => m.slug === model.modelId)) throw new StudioError('INVALID_MODEL')
      if (preview) return createProvider(config)({ ...input, model: model.modelId })
      const googleAccount = account.service === 'google'
      const settings: RuntimeConfig = {
        ...config, personalOnly: false, protocol: 'openai', pricingUsdPerMillion: {},
        API_KEY: account.grant!.access, API_URL: googleAccount ? geminiRoot : resource
      }
      const send: typeof fetch = async (url, init) => {
        const outgoing = new Request(url, init)
        if (vault.find(owner, account.id).grant?.access !== account.grant?.access) throw new StudioError('ACCOUNT_EXPIRED')
        if (googleAccount) outgoing.headers.set('x-goog-user-project', config.modelAuth!.google!.projectId)
        return fetch(outgoing)
      }
      const run = createProvider(settings, send, googleAccount ? 'google' : 'responses')
      // An HTTP 401 precedes any stream output. Keep the original prompt span for the identical retry.
      return run({ ...input, model: model.modelId, onRequest: retry ? async () => {} : input.onRequest })
    })
  }

  function register(app: FastifyInstance, isCurrent: (req: FastifyRequest) => boolean) {
    app.get(prefix, async (req): Promise<Connections> => ({
      chatgpt, google, preview, selected: selected(req.user.id), accounts: accounts(req.user.id).map(a => summary(a, preview))
    }))
    function maintain() {
      if (preview) return
      for (const a of vault.read().accounts) {
        if (!a.grant || a.invalidGrant || !allowed(a.service) || needsConsent(a)) continue
        if (a.expired || a.grant.expires <= Date.now() + renewalWindow) {
          void valid(a.owner, a.id).catch(() => { /* Retry transient failures on the next tick. */ })
        }
      }
    }
    app.addHook('onListen', async () => maintain())
    const cleanup = setInterval(() => {
      maintain()
      for (const [key, item] of attempts) if (item.until < Date.now()) attempts.delete(key)
    }, 60000)
    cleanup.unref()
    app.addHook('onClose', async () => {
      clearInterval(cleanup)
      attempts.clear()
      await Promise.allSettled(refreshing.values())
    })

    app.post(prefix + '/start', async req => {
      const { service, id } = request.parse(req.body)
      const owner = req.user.id
      const old = id ? vault.find(owner, id) : undefined
      if (old && old.service !== service) throw new StudioError('NOT_FOUND')
      if (preview || !canStartLogin(service)) throw new StudioError('LOGIN_NOT_CONFIGURED')
      if (accounts(owner).length >= 20 && !old) throw new StudioError('ACCOUNT_LIMIT')
      for (const [key, item] of attempts) {
        if (item.until < Date.now() || item.session === req.sessionRevision) attempts.delete(key)
      }
      // Persist the host ID before redirecting, even if the first consent attempt is interrupted.
      vault.update(() => {})
      const { url, attempt } = begin(config, service, vault.read().host, old)
      attempts.set(attempt.state, { ...attempt, owner, session: req.sessionRevision, until: Date.now() + 600000 })
      return { url }
    })

    app.get(prefix + '/:service/callback', async (req, reply) => {
      const finish = (status: string) => reply.redirect('/connections?result=' + status)
      const parsed = callback.safeParse(req.query)
      if (!parsed.success || preview) return finish('invalid')
      const { state, code, client_id, error } = parsed.data
      const attempt = attempts.get(state)
      const owner = req.user.id
      if (!attempt || attempt.owner !== owner || attempt.session !== req.sessionRevision ||
        attempt.service !== z.object({ service: z.string() }).parse(req.params).service ||
        attempt.until < Date.now()) return finish('invalid')
      attempts.delete(state)
      if (error || !code) return finish('cancelled')
      try {
        const old = attempt.existingId ? vault.find(owner, attempt.existingId) : undefined
        const result = await exchange(config, attempt, code, client_id, old)
        const match = old ?? accounts(owner).find(a => a.service === attempt.service && a.subject === result.subject && a.client === result.client)
        const account: Registration = {
          ...result, id: match?.id ?? randomUUID(), owner, service: attempt.service, expired: false, models: []
        }
        if (!isCurrent(req)) return finish('invalid')
        vault.replace(account)
        const loaded = await refreshModels(owner, account.id).then(() => true, () => false)
        if (!isCurrent(req)) return finish('invalid')
        if (!loaded) return finish('catalog')
        const catalog = vault.find(owner, account.id).models
        return finish(!match && attempt.service === 'chatgpt' ? 'welcome' : catalog.length ? 'connected' : 'empty')
      } catch (cause) {
        if (cause instanceof StudioError && cause.code === 'NO_PLAN_ACCESS') return finish('scope')
        return finish('failed')
      }
    })

    if (preview) app.post(prefix + '/simulate', async req => {
      const { service } = request.parse(req.body)
      const owner = req.user.id
      const old = accounts(owner).find(a => a.service === service)
      const id = old?.id ?? randomUUID()
      const slug = service === 'chatgpt' ? 'Demo Pro' : 'Demo Lite'
      vault.replace({
        id, owner, service, client: id, subject: id, email: '本机演示', expired: false,
        models: [{ slug, label: slug }], grant: { access: id, refresh: id, idToken: id, scopes: [], expires: Date.now() + 3600000 }
      })
      return { ok: true }
    })

    app.put(prefix + '/selection', async req => {
      const { name } = z.strictObject({ name: z.string().max(256).nullable() }).parse(req.body)
      const owner = req.user.id
      const model = models(owner).find(m => m.name === name)
      if (name !== null && !model) throw new StudioError('INVALID_MODEL')
      if (model) await valid(owner, model.providerId)
      vault.update(data => {
        if (name !== null) data.selected[owner] = name
        else delete data.selected[owner]
      })
      return { ok: true }
    })
    app.post(prefix + '/:id/refresh', async req => {
      const { id } = IdParam.parse(req.params)
      try {
        await refreshModels(req.user.id, id)
      } catch (error) {
        if (error instanceof StudioError) throw error
        throw new StudioError('MODEL_LIST_FAILED')
      }
      return { ok: true }
    })
    app.delete(prefix + '/:id', async req => {
      const { id } = IdParam.parse(req.params)
      const owner = req.user.id
      await refreshing.get(id)?.catch(() => {})
      const account = vault.find(owner, id)
      for (const [key, item] of attempts) if (item.existingId === id) attempts.delete(key)
      vault.update(data => {
        const row = data.accounts.find(a => a.id === id && a.owner === owner)!
        row.grant = null
        row.models = []
        if (data.selected[owner]?.startsWith('personal/' + id + '/')) delete data.selected[owner]
      })
      return { revoked: preview || await revoke(account) }
    })
  }
  function secrets() {
    return vault.read().accounts.flatMap(a => a.grant && !preview ? [a.grant.access, a.grant.refresh, a.grant.idToken] : [])
  }
  return { models, selected, provider, register, secrets, version: vault.read }
}

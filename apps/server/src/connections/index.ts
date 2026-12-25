import { randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import type { RuntimeConfig } from '@studio/config'
import { createProvider } from '@studio/ai-core'
import { IdParam, StudioError, type Connections, type LoginService, type ModelEntry, type PersonalAccount, type Provider } from '@studio/shared'
import { begin, exchange, geminiRoot, listPersonal, renew, resource, revoke, serviceInput, type Attempt } from './oauth'
import { createVault, type Registration } from './vault'

const callback = z.object({
  state: z.string().length(43), code: z.string().min(1).max(8192).optional(),
  error: z.string().optional(), client_id: z.string().min(1).max(512).optional()
})
const prefix = '/api/connections'
const request = z.strictObject({ service: serviceInput, id: z.uuid().optional() })
const modelName = (id: string, slug: string) => 'personal/' + id + '/' + slug

function summary(a: Registration): PersonalAccount {
  const short = a.id.slice(0, 6)
  const label = (a.service === 'chatgpt' ? 'ChatGPT' : 'Gemini') + ' · ' + (a.email || '个人账号') + ' · ' + short
  return {
    id: a.id, service: a.service, label, expiresAt: a.grant?.expires ?? null,
    status: !a.grant ? 'signedOut' : a.expired ? 'expired' : 'connected',
    models: a.grant ? a.models.map(m => ({ name: modelName(a.id, m.slug), modelId: m.slug, label: m.label })) : []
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
  const allowed = (service: LoginService) => preview || (service === 'chatgpt' ? chatgpt : google)
  const accounts = (owner: string) => vault.read().accounts.filter(a => a.owner === owner)
  const selected = (owner: string) => vault.read().selected[owner] ?? null

  function models(owner: string): PersonalModel[] {
    return accounts(owner).filter(a => a.grant && allowed(a.service)).flatMap(a => a.models.map(m => ({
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

  async function valid(owner: string, id: string) {
    const account = vault.find(owner, id)
    if (!account.grant || account.expired || !allowed(account.service)) throw new StudioError('ACCOUNT_EXPIRED')
    if (account.service === 'google' && !preview && account.client !== config.modelAuth?.google?.clientId) {
      throw new StudioError('LOGIN_NOT_CONFIGURED')
    }
    if (preview || account.grant.expires > Date.now() + 60000) return account
    let pending = refreshing.get(id)
    if (!pending) {
      pending = renew(config, account).then(grant => replaceIfCurrent(account, { ...account, grant }))
        .catch(error => {
          if (error instanceof StudioError && ['NO_PLAN_ACCESS', 'ACCOUNT_EXPIRED'].includes(error.code)) {
            replaceIfCurrent(account, { ...account, expired: true })
            throw new StudioError('ACCOUNT_EXPIRED')
          }
          throw new StudioError('PROVIDER_NETWORK_ERROR')
        }).finally(() => refreshing.delete(id))
      refreshing.set(id, pending)
    }
    return pending
  }

  function provider(owner: string, model: PersonalModel): Provider {
    return async input => {
      const account = await valid(owner, model.providerId)
      if (!account.models.some(m => m.slug === model.modelId)) throw new StudioError('INVALID_MODEL')
      if (preview) return createProvider(config)({ ...input, model: model.modelId })
      const googleAccount = account.service === 'google'
      const settings: RuntimeConfig = {
        ...config, personalOnly: false, protocol: 'openai', pricingUsdPerMillion: {},
        API_KEY: account.grant!.access, API_URL: googleAccount ? geminiRoot + '/openai' : resource
      }
      const send: typeof fetch = async (url, init) => {
        const outgoing = new Request(url, init)
        if (vault.find(owner, account.id).grant?.access !== account.grant?.access) throw new StudioError('ACCOUNT_EXPIRED')
        if (googleAccount) outgoing.headers.set('x-goog-user-project', config.modelAuth!.google!.projectId)
        return fetch(outgoing)
      }
      try {
        const run = createProvider(settings, send, googleAccount ? 'google' : 'responses')
        return await run({ ...input, model: model.modelId })
      } catch (error) {
        if (error instanceof StudioError && error.code === 'ACCOUNT_EXPIRED') replaceIfCurrent(account, { ...account, expired: true })
        throw error
      }
    }
  }

  function register(app: FastifyInstance, isCurrent: (req: FastifyRequest) => boolean) {
    app.get(prefix, async (req): Promise<Connections> => ({
      chatgpt, google, preview, selected: selected(req.user.id), accounts: accounts(req.user.id).map(summary)
    }))
    const cleanup = setInterval(() => {
      for (const [key, item] of attempts) if (item.until < Date.now()) attempts.delete(key)
    }, 60000)
    cleanup.unref()
    app.addHook('onClose', async () => { clearInterval(cleanup); attempts.clear() })

    app.post(prefix + '/start', async req => {
      const { service, id } = request.parse(req.body)
      const owner = req.user.id
      const old = id ? vault.find(owner, id) : undefined
      if (old && old.service !== service) throw new StudioError('NOT_FOUND')
      if (preview || !allowed(service)) throw new StudioError('LOGIN_NOT_CONFIGURED')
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
        const catalog = await listPersonal(config, account).catch(() => null)
        if (!isCurrent(req)) return finish('invalid')
        if (!catalog) return finish('catalog')
        replaceIfCurrent(account, { ...account, models: catalog })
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
      const account = await valid(req.user.id, id)
      if (!preview) {
        try {
          replaceIfCurrent(account, { ...account, models: await listPersonal(config, account) })
        } catch (cause) {
          if (cause instanceof StudioError && cause.code === 'ACCOUNT_EXPIRED') {
            replaceIfCurrent(account, { ...account, expired: true })
            throw cause
          }
          throw new StudioError('MODEL_LIST_FAILED')
        }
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

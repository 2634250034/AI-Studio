import { createHash, randomBytes } from 'node:crypto'
import { createRemoteJWKSet, jwtVerify } from 'jose'
import { z } from 'zod'
import type { RuntimeConfig } from '@studio/config'
import { StudioError, type LoginService } from '@studio/shared'
import { personalEffort, type Grant, type Registration } from './vault'

export const resource = 'https://api.openai.com/v1'
export const geminiRoot = 'https://generativelanguage.googleapis.com/v1beta'
export const googleChatModels = ['gemini-4-helium', 'gemini-4-hydrogen', 'gemini-4-neon'] as const
export const isGoogleChatModel = (id: string) => googleChatModels.some(model => model === id)
const cloudScope = 'https://www.googleapis.com/auth/cloud-platform'
const geminiScope = 'https://www.googleapis.com/auth/generative-language.retriever'
const googleModelScopes = [cloudScope, geminiScope]
export const hasGoogleModelScopes = (scopes: string[]) => googleModelScopes.every(scope => scopes.includes(scope))
const services = {
  chatgpt: {
    authorize: 'https://auth.openai.com/api/accounts/authorize',
    token: 'https://auth.openai.com/api/accounts/oauth/token',
    revoke: 'https://auth.openai.com/api/accounts/oauth/revoke',
    issuer: 'https://auth.openai.com', keys: createRemoteJWKSet(new URL('https://auth.openai.com/.well-known/jwks.json')),
    scope: 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct'
  },
  google: {
    authorize: 'https://accounts.google.com/o/oauth2/v2/auth', token: 'https://oauth2.googleapis.com/token',
    revoke: 'https://oauth2.googleapis.com/revoke', issuer: 'https://accounts.google.com',
    keys: createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs')),
    scope: ['openid', 'email', 'profile', ...googleModelScopes].join(' ')
  }
}
const tokenResponse = z.object({
  token_type: z.string().regex(/^bearer$/i), access_token: z.string().min(1),
  expires_in: z.number().positive(), id_token: z.string().min(1).optional(),
  scope: z.string().optional(), refresh_token: z.string().min(1).optional()
})
export const serviceInput = z.enum(['chatgpt', 'google'])
const random = () => randomBytes(32).toString('base64url')
export type Attempt = ReturnType<typeof begin>['attempt']

export function begin(config: RuntimeConfig, service: LoginService, host: string, existing?: Registration) {
  const origin = config.auth?.publicOrigin
  const google = config.modelAuth?.google
  if (!origin || (service === 'chatgpt' ? !/^http:\/\/127\.0\.0\.1(:\d+)?$/.test(origin) : !google)) {
    throw new StudioError('LOGIN_NOT_CONFIGURED')
  }
  const verifier = random()
  const state = random()
  const nonce = random()
  const redirect = origin + '/api/connections/' + service + '/callback'
  const client = service === 'chatgpt' ? existing?.client ?? 'dynamic_agent_client' : google!.clientId
  const url = new URL(services[service].authorize)
  url.search = new URLSearchParams({
    response_type: 'code', redirect_uri: redirect, client_id: client, scope: services[service].scope,
    state, nonce, code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url')
  }).toString()
  if (service === 'chatgpt') {
    url.searchParams.set('resource', resource)
    url.searchParams.set('ext_agent_host_id', host)
    if (!existing) url.searchParams.set('agent_name_hint', 'AI Studio')
  } else {
    url.searchParams.set('access_type', 'offline')
    url.searchParams.set('prompt', 'consent')
  }
  return { url: url.href, attempt: { service, state, nonce, verifier, redirect, client, existingId: existing?.id } }
}

async function tokens(config: RuntimeConfig, service: LoginService, client: string, fields: Record<string, string>) {
  const body = new URLSearchParams({ ...fields, client_id: client })
  if (service === 'chatgpt') body.set('resource', resource)
  else {
    if (client !== config.modelAuth?.google?.clientId) throw new StudioError('LOGIN_NOT_CONFIGURED')
    body.set('client_secret', config.modelAuth.google.clientSecret)
  }
  const response = await fetch(services[service].token, {
    method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(12000)
  })
  if (!response.ok) {
    if (fields.grant_type !== 'refresh_token') throw new StudioError('LOGIN_FAILED')
    const body = z.object({ error: z.string() }).safeParse(await response.json().catch(() => null))
    const code = body.data?.error
    if ([400, 401].includes(response.status) && code === 'invalid_grant') throw new StudioError('ACCOUNT_EXPIRED')
    if (code === 'invalid_client') throw new StudioError('LOGIN_NOT_CONFIGURED')
    if (response.status === 429) throw new StudioError('ACCOUNT_LIMIT')
    throw new StudioError('ACCOUNT_REFRESH_FAILED', response.status >= 500)
  }
  return tokenResponse.parse(await response.json())
}

function credentials(service: LoginService, token: z.infer<typeof tokenResponse>, old?: Grant): Grant {
  const scopes = token.scope?.split(/\s+/).filter(Boolean) ?? old?.scopes ?? []
  const refresh = token.refresh_token ?? old?.refresh
  const idToken = token.id_token ?? old?.idToken
  const allowed = service === 'chatgpt'
    ? ['resource.invoke', 'chatgpt.tokens.use.direct'].every(scope => scopes.includes(scope))
    : hasGoogleModelScopes(scopes)
  if (!idToken || !refresh || !allowed) throw new StudioError('NO_PLAN_ACCESS')
  return { access: token.access_token, refresh, idToken, scopes, expires: Date.now() + token.expires_in * 1000 }
}

async function identity(service: LoginService, client: string, token: string) {
  const issuer = services[service].issuer
  const { payload } = await jwtVerify(token, services[service].keys, {
    issuer: service === 'google' ? [issuer, 'accounts.google.com'] : issuer,
    audience: client, algorithms: ['RS256'], requiredClaims: ['sub', 'exp', 'iat']
  })
  if (!payload.sub || (payload.azp && payload.azp !== client)) throw new StudioError('LOGIN_FAILED')
  return payload
}

export async function exchange(config: RuntimeConfig, attempt: Attempt, code: string, issued?: string, old?: Registration) {
  const { service, verifier, redirect, nonce } = attempt
  const client = attempt.client === 'dynamic_agent_client' ? issued : attempt.client
  if (!client || client === 'dynamic_agent_client' || (issued && issued !== client)) throw new StudioError('LOGIN_FAILED')
  const token = await tokens(config, service, client, {
    grant_type: 'authorization_code', code, redirect_uri: redirect, code_verifier: verifier
  })
  const grant = credentials(service, token)
  const profile = await identity(service, client, grant.idToken)
  if (profile.nonce !== nonce || (old && (old.subject !== profile.sub || old.client !== client))) {
    throw new StudioError('LOGIN_FAILED')
  }
  const email = profile.email_verified !== false && typeof profile.email === 'string' ? profile.email.slice(0, 160) : ''
  return { client, subject: profile.sub!, email, grant }
}

export async function renew(config: RuntimeConfig, account: Registration) {
  const { service, client, grant } = account
  if (!grant) throw new StudioError('ACCOUNT_EXPIRED')
  const token = await tokens(config, service, client, { grant_type: 'refresh_token', refresh_token: grant.refresh })
  if (token.id_token && (await identity(service, client, token.id_token)).sub !== account.subject) throw new StudioError('ACCOUNT_REFRESH_FAILED')
  return credentials(service, token, grant)
}

export async function revoke(account: Registration) {
  if (!account.grant) return true
  const body = new URLSearchParams({ token: account.grant.refresh })
  if (account.service === 'chatgpt') {
    body.set('token_type_hint', 'refresh_token')
    body.set('client_id', account.client)
  }
  for (let i = 0; i < 2; i++) {
    const result = await fetch(services[account.service].revoke, {
      method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(5000)
    }).catch(() => null)
    if (result?.ok) return true
    if (result && result.status < 500) return false
    if (!i) await new Promise(resolve => setTimeout(resolve, 500))
  }
  return false
}

const slug = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/)
const reasoningLevel = z.object({ effort: personalEffort })
const contextWindow = z.int().positive()
export async function listPersonal(config: RuntimeConfig, account: Registration): Promise<Registration['models']> {
  const { service, grant } = account
  if (!grant) throw new StudioError('ACCOUNT_EXPIRED')
  const headers = new Headers({ Authorization: 'Bearer ' + grant.access })
  if (service === 'google') {
    const google = config.modelAuth?.google
    if (!google || google.clientId !== account.client) throw new StudioError('LOGIN_NOT_CONFIGURED')
    headers.set('x-goog-user-project', google.projectId)
  }
  const url = service === 'google' ? geminiRoot + '/models?pageSize=1000' : resource + '/models'
  const read = () => fetch(url, { headers, signal: AbortSignal.timeout(12000), redirect: 'error' })
  const response = await read().catch(() => read()).catch(() => { throw new StudioError('PROVIDER_NETWORK_ERROR') })
  if (response.status === 401) throw new StudioError('ACCOUNT_UNAUTHORIZED')
  if (response.status === 403) throw new StudioError('ACCOUNT_FORBIDDEN')
  if (response.status === 429) throw new StudioError('ACCOUNT_LIMIT')
  if (!response.ok) throw new StudioError('MODEL_LIST_FAILED')
  const { models } = z.object({ models: z.array(z.record(z.string(), z.unknown())) }).parse(await response.json())
  return models.flatMap(m => {
    const id = service === 'chatgpt' ? m.slug : String(m.name).replace(/^models\//, '')
    if (!slug.safeParse(id).success || typeof id !== 'string') return []
    if (service === 'chatgpt' ? m.visibility !== 'list' : !isGoogleChatModel(id) ||
      !Array.isArray(m.supportedGenerationMethods) || !m.supportedGenerationMethods.includes('generateContent')) return []
    const label = service === 'chatgpt' ? m.display_name : m.displayName
    const levels = service === 'chatgpt' && Array.isArray(m.supported_reasoning_levels)
      ? m.supported_reasoning_levels : []
    const efforts = [...new Set(levels.flatMap(level => {
      const parsed = reasoningLevel.safeParse(level)
      return parsed.success ? [parsed.data.effort] : []
    }))]
    const window = contextWindow.safeParse(service === 'chatgpt' ? m.context_window : m.inputTokenLimit)
    return [{
      slug: id, label: typeof label === 'string' ? label.slice(0, 160) : id, efforts,
      ...(window.success ? { windowTokens: window.data } : {})
    }]
  }).slice(0, 100)
}

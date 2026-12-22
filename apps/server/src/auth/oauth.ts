import { createHash } from 'node:crypto'
import type { RuntimeConfig } from '@studio/config'
import type { User } from '@studio/shared'
import { z } from 'zod'

export type AuthConfig = NonNullable<RuntimeConfig['auth']>
export const providers = ['wecom', 'dingtalk', 'feishu'] as const
export type Provider = typeof providers[number]

const text = z.string().trim().min(1)
const endpoints = {
  wecom: 'https://login.work.weixin.qq.com/wwlogin/sso/login',
  dingtalk: 'https://login.dingtalk.com/oauth2/auth',
  feishu: 'https://accounts.feishu.cn/open-apis/authen/v1/authorize'
}

function callback(config: AuthConfig, provider: Provider) {
  return new URL('/api/auth/' + provider + '/callback', config.publicOrigin).href
}

export function authorization(config: AuthConfig, provider: Provider, state: string, verifier: string) {
  const url = new URL(endpoints[provider])
  const common = { state, redirect_uri: callback(config, provider) }
  if (provider === 'wecom') {
    const { corpId, agentId } = config.wecom!
    url.search = new URLSearchParams({ ...common, login_type: 'CorpApp', appid: corpId, agentid: agentId }).toString()
  } else {
    const client_id = config[provider]!.clientId
    url.search = new URLSearchParams({
      ...common, client_id, response_type: 'code',
      ...(provider === 'dingtalk'
        ? { scope: 'openid', prompt: 'consent' }
        : { scope: 'contact:user.base:readonly', code_challenge_method: 'S256',
            code_challenge: createHash('sha256').update(verifier).digest('base64url') })
    }).toString()
  }
  return url.href
}

// Bind membership to an app-scoped provider identity, never to the mutable display name.
function member(provider: Provider, app: string, subject: string, name: string): User {
  const digest = createHash('sha256').update(JSON.stringify([provider, app, subject])).digest('base64url')
  return { id: provider + '-' + digest, provider, name: name.slice(0, 80), admin: false }
}

export async function exchange(config: AuthConfig, provider: Provider, code: string, verifier: string) {
  const signal = AbortSignal.timeout(12_000)
  async function json(url: string, headers: Record<string, string> = {}, body?: object): Promise<unknown> {
    const response = await fetch(url, {
      signal, redirect: 'error', method: body ? 'POST' : 'GET',
      headers: body ? { 'Content-Type': 'application/json', ...headers } : headers,
      body: body ? JSON.stringify(body) : undefined
    })
    if (!response.ok) throw new Error('OAUTH_PROVIDER_ERROR')
    return response.json()
  }

  if (provider === 'wecom') {
    const { corpId, secret } = config.wecom!
    const base = 'https://qyapi.weixin.qq.com/cgi-bin/'
    const credentials = new URLSearchParams({ corpid: corpId, corpsecret: secret })
    const token = z.object({ errcode: z.literal(0), access_token: text })
      .parse(await json(base + 'gettoken?' + credentials))
    const params = new URLSearchParams({ access_token: token.access_token, code })
    const info = z.object({ errcode: z.literal(0), userid: text.optional(), UserId: text.optional() })
      .parse(await json(base + 'auth/getuserinfo?' + params))
    const subject = text.parse(info.userid ?? info.UserId)
    return member(provider, corpId, subject, subject)
  }

  const { clientId, clientSecret } = config[provider]!
  if (provider === 'dingtalk') {
    const base = 'https://api.dingtalk.com/v1.0/'
    const token = z.object({ accessToken: text }).parse(await json(base + 'oauth2/userAccessToken', {}, {
      clientId, clientSecret, code, grantType: 'authorization_code'
    }))
    const info = z.object({ openId: text, nick: text.optional() }).parse(await json(
      base + 'contact/users/me', { 'x-acs-dingtalk-access-token': token.accessToken }
    ))
    return member(provider, clientId, info.openId, info.nick ?? info.openId)
  }

  const base = 'https://open.feishu.cn/open-apis/authen/'
  const token = z.object({ access_token: text, code: z.literal(0) }).parse(await json(
    base + 'v2/oauth/token', {}, {
      client_id: clientId, client_secret: clientSecret, code, grant_type: 'authorization_code',
      redirect_uri: callback(config, provider), code_verifier: verifier
    }
  ))
  const info = z.object({ code: z.literal(0), data: z.object({ open_id: text, name: text.optional() }) })
    .parse(await json(base + 'v1/user_info', { Authorization: 'Bearer ' + token.access_token }))
  return member(provider, clientId, info.data.open_id, info.data.name ?? info.data.open_id)
}

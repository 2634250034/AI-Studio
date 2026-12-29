import { createPrivateKey } from 'node:crypto'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { SignJWT } from 'jose'
import { z } from 'zod'
import type { RuntimeConfig } from '@studio/config'
import { StudioError } from '@studio/shared'

export type GitHubAppConfig = NonNullable<RuntimeConfig['githubApp']>
const githubApi = 'https://api.github.com'
const tokenSchema = z.object({ token: z.string().min(1) })
const sha = z.string().regex(/^[a-f0-9]{40}$/)
const pull = z.object({ number: z.int().positive(), html_url: z.url(), head: z.object({ sha }) })

export function githubClient(app: GitHubAppConfig, repository: string, signal: AbortSignal) {
  const [owner, name] = repository.split('/')
  const repo = '/repos/' + owner + '/' + name
  async function request(path: string, token: string, body?: unknown) {
    const response = await fetch(githubApi + path, {
      method: body === undefined ? 'GET' : 'POST',
      redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
      headers: {
        authorization: 'Bearer ' + token, accept: 'application/vnd.github+json',
        'content-type': 'application/json', 'x-github-api-version': '2022-11-28'
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    }).catch(() => { throw new StudioError('GITHUB_NETWORK_ERROR') })
    if (!response.ok) {
      await response.body?.cancel()
      throw new StudioError(response.status === 401 || response.status === 403 || response.status === 404
        ? 'GITHUB_APP_ACCESS_DENIED' : 'GITHUB_OPERATION_FAILED')
    }
    return response.json()
  }
  return {
    async installToken(readOnly = false) {
      const key = await (async () => {
        const file = await open(app.privateKeyPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
        try {
          const stat = await file.stat()
          if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0 || stat.size > 32768) throw new Error()
          return createPrivateKey(await file.readFile())
        } finally { await file.close() }
      })().catch(() => { throw new StudioError('GITHUB_APP_KEY_INVALID') })
      const now = Math.floor(Date.now() / 1000)
      const jwt = await new SignJWT({}).setProtectedHeader({ alg: 'RS256' })
        .setIssuer(app.appId).setIssuedAt(now - 60).setExpirationTime(now + 540).sign(key)
      const payload = await request('/app/installations/' + app.installationId + '/access_tokens', jwt, {
        repositories: [name], permissions: readOnly ? { contents: 'read' } : { contents: 'write', pull_requests: 'write' }
      })
      return tokenSchema.parse(payload).token
    },
    async repository(token: string) {
      const value = z.object({ full_name: z.string(), default_branch: z.string(),
        permissions: z.object({ push: z.boolean() }).optional() }).parse(await request(repo, token))
      if (value.full_name.toLowerCase() !== repository.toLowerCase()) throw new StudioError('GITHUB_REPOSITORY_MISMATCH')
      return value
    },
    async baseHead(base: string, token: string) {
      const ref = await request(repo + '/git/ref/heads/' + encodeURIComponent(base), token)
      return z.object({ object: z.object({ sha }) }).parse(ref).object.sha
    },
    async baseHeadOptional(base: string, token: string) {
      const response = await fetch(githubApi + repo + '/git/ref/heads/' + encodeURIComponent(base), {
        method: 'GET',
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
        headers: {
          authorization: 'Bearer ' + token, accept: 'application/vnd.github+json',
          'x-github-api-version': '2022-11-28'
        }
      }).catch(() => { throw new StudioError('GITHUB_NETWORK_ERROR') })
      if (response.status === 404 || response.status === 409) {
        await response.body?.cancel()
        return null
      }
      if (!response.ok) {
        await response.body?.cancel()
        throw new StudioError(response.status === 401 || response.status === 403
          ? 'GITHUB_APP_ACCESS_DENIED' : 'GITHUB_OPERATION_FAILED')
      }
      const ref = await response.json()
      return z.object({ object: z.object({ sha }) }).parse(ref).object.sha
    },
    async openPull(input: { branch: string; base: string; commit: string; title: string; description: string }, token: string) {
      const query = new URLSearchParams({ state: 'open', head: owner + ':' + input.branch, base: input.base })
      const existing = z.array(pull).parse(await request(repo + '/pulls?' + query, token))[0]
      const pr = existing ?? pull.parse(await request(repo + '/pulls', token, {
        head: input.branch, base: input.base, title: input.title, body: input.description
      }))
      if (pr.head.sha !== input.commit) throw new StudioError('GIT_STALE')
      return { number: pr.number, url: 'https://github.com/' + repository + '/pull/' + pr.number }
    }
  }
}

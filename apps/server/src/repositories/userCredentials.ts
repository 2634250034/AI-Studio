import { randomBytes, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { StudioError } from '@studio/shared'
import { hashBridgeToken } from '../figma-bridge/hub'

const figmaEntry = z.object({
  token: z.string().min(10).max(512),
  handle: z.string(),
  email: z.string().optional(),
  updatedAt: z.number()
})

const apiEntry = z.object({
  id: z.uuid(),
  name: z.string().trim().min(1).max(64).regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/),
  baseUrl: z.url().refine(raw => {
    try {
      const u = new URL(raw)
      return u.protocol === 'https:' && !u.username && !u.password && !u.search && !u.hash
    } catch { return false }
  }),
  headerName: z.string().trim().min(1).max(64).regex(/^[a-zA-Z][a-zA-Z0-9-]*$/),
  token: z.string().min(1).max(4096),
  updatedAt: z.number()
})

const bridgeTokenEntry = z.object({
  hash: z.string().regex(/^[a-f0-9]{64}$/),
  hint: z.string(),
  createdAt: z.number()
})

const savedSchema = z.object({
  figma: figmaEntry.optional(),
  apis: z.array(apiEntry).max(32).default([]),
  bridgeTokens: z.record(z.string(), bridgeTokenEntry).default({})
})

const figmaInput = z.strictObject({ token: z.string().trim().min(10).max(512) })
const apiInput = z.strictObject({
  name: apiEntry.shape.name,
  baseUrl: apiEntry.shape.baseUrl,
  headerName: apiEntry.shape.headerName.default('Authorization'),
  token: apiEntry.shape.token
})
const idParam = z.strictObject({ id: z.uuid() })

export function maskSecret(secret: string) {
  if (secret.length <= 8) return '••••'
  return secret.slice(0, 4) + '••••' + secret.slice(-4)
}

async function verifyFigmaToken(token: string, signal: AbortSignal) {
  const response = await fetch('https://api.figma.com/v1/me', {
    headers: { 'x-figma-token': token, accept: 'application/json' },
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(10000)])
  }).catch(() => { throw new StudioError('FIGMA_NETWORK_ERROR') })
  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel()
    throw new StudioError('FIGMA_TOKEN_INVALID')
  }
  if (!response.ok) {
    await response.body?.cancel()
    throw new StudioError('FIGMA_NETWORK_ERROR')
  }
  const me = z.object({ handle: z.string(), email: z.string().optional() }).parse(await response.json())
  return me
}

export function userCredentials(root?: string) {
  const directory = root && join(root, 'data')
  const filePath = directory && join(directory, '.user-credentials.json')
  let state: z.infer<typeof savedSchema> = { apis: [], bridgeTokens: {} }

  if (filePath && lstatSync(filePath, { throwIfNoEntry: false })) {
    const stat = lstatSync(filePath)
    if (lstatSync(directory!).isSymbolicLink() || !stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0) {
      throw new StudioError('CREDENTIALS_UNSAFE')
    }
    state = savedSchema.parse(JSON.parse(readFileSync(filePath, 'utf8')))
  }

  function persist(next: z.infer<typeof savedSchema>) {
    if (!filePath || !directory) throw new StudioError('LOGIN_NOT_CONFIGURED')
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    if (lstatSync(directory).isSymbolicLink()) throw new StudioError('CREDENTIALS_UNSAFE')
    const temporary = filePath + '.' + randomUUID()
    try {
      writeFileSync(temporary, JSON.stringify(next), { flag: 'wx', mode: 0o600, flush: true })
      renameSync(temporary, filePath)
      state = next
    } finally {
      try { unlinkSync(temporary) } catch { /* renamed or absent */ }
    }
  }

  function publicFigma() {
    if (!state.figma) return { configured: false as const, handle: null, email: null, hint: null, updatedAt: null }
    return {
      configured: true as const,
      handle: state.figma.handle,
      email: state.figma.email ?? null,
      hint: maskSecret(state.figma.token),
      updatedAt: state.figma.updatedAt
    }
  }

  function publicApis() {
    return state.apis.map(({ id, name, baseUrl, headerName, token, updatedAt }) => ({
      id, name, baseUrl, headerName, hint: maskSecret(token), updatedAt
    }))
  }

  function register(server: FastifyInstance, isCurrent: (req: FastifyRequest) => boolean) {
    function requireAdmin(req: FastifyRequest) {
      if (!root || !req.user.admin || !isCurrent(req)) throw new StudioError('FORBIDDEN')
    }
    const base = '/api/credentials'

    server.get(base + '/figma', async req => {
      requireAdmin(req)
      return publicFigma()
    })

    server.put(base + '/figma', async req => {
      requireAdmin(req)
      const { token } = figmaInput.parse(req.body)
      const me = await verifyFigmaToken(token, AbortSignal.timeout(12000))
      requireAdmin(req)
      persist({ ...state, figma: { token, handle: me.handle, email: me.email, updatedAt: Date.now() } })
      return publicFigma()
    })

    server.post(base + '/figma/verify', async req => {
      requireAdmin(req)
      if (!state.figma) throw new StudioError('FIGMA_NOT_CONFIGURED')
      const me = await verifyFigmaToken(state.figma.token, AbortSignal.timeout(12000))
      requireAdmin(req)
      persist({ ...state, figma: { ...state.figma, handle: me.handle, email: me.email, updatedAt: Date.now() } })
      return publicFigma()
    })

    server.delete(base + '/figma', async req => {
      requireAdmin(req)
      const { figma: _removed, ...rest } = state
      persist({ ...rest, apis: rest.apis ?? [] })
      return { ok: true }
    })

    server.get(base + '/apis', async req => {
      requireAdmin(req)
      return publicApis()
    })

    server.post(base + '/apis', async (req, reply) => {
      requireAdmin(req)
      const input = apiInput.parse(req.body)
      if (state.apis.some(item => item.name.toLowerCase() === input.name.toLowerCase())) {
        throw new StudioError('CREDENTIAL_EXISTS')
      }
      const next = [...state.apis, { id: randomUUID(), ...input, updatedAt: Date.now() }]
      persist({ ...state, apis: next })
      return reply.code(201).send(publicApis())
    })

    server.delete(base + '/apis/:id', async req => {
      requireAdmin(req)
      const { id } = idParam.parse(req.params)
      const next = state.apis.filter(item => item.id !== id)
      if (next.length === state.apis.length) throw new StudioError('NOT_FOUND')
      persist({ ...state, apis: next })
      return { ok: true }
    })
  }

  return {
    register,
    figmaToken: () => state.figma?.token ?? null,
    hasFigma: () => Boolean(state.figma?.token),
    getBridgeTokenMeta: (userId: string) => {
      const entry = state.bridgeTokens[userId]
      return entry ? { hint: entry.hint, createdAt: entry.createdAt } : null
    },
    issueBridgeToken: (userId: string) => {
      const token = 'figb_' + randomBytes(24).toString('base64url')
      const entry = { hash: hashBridgeToken(token), hint: maskSecret(token), createdAt: Date.now() }
      persist({ ...state, bridgeTokens: { ...state.bridgeTokens, [userId]: entry } })
      return { token, hint: entry.hint, createdAt: entry.createdAt }
    },
    revokeBridgeToken: (userId: string) => {
      if (!(userId in state.bridgeTokens)) return false
      const { [userId]: _removed, ...rest } = state.bridgeTokens
      persist({ ...state, bridgeTokens: rest })
      return true
    },
    findUserByBridgeHash: (hash: string) => {
      for (const [userId, entry] of Object.entries(state.bridgeTokens)) {
        if (entry.hash === hash) return userId
      }
      return null
    },
    secrets: () => [
      ...(state.figma ? [state.figma.token] : []),
      ...state.apis.map(item => item.token)
    ]
  }
}

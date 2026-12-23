import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'
import { StudioError, type Store } from '@studio/shared'
import { registerRunners } from '../src/runners'

const id = randomUUID()
const path = '/api/projects/' + id + '/preview'
const common = { projectId: id, startupTimeoutMs: 1000, maxRuntimeMs: 2000 }
let app: FastifyInstance
let allowed: boolean

beforeEach(() => {
  app = Fastify()
  allowed = true
  const store = { listProjects: () => allowed ? [{ id, path: '/private/directory' }] : [] } as Store
  registerRunners(app, {
    scope: () => store,
    sanitize: value => value,
    commands: [
      { ...common, name: 'web', command: '/opt/bin/dev', args: ['safe', '{port}'] },
      { ...common, name: 'shell', command: '/bin/sh', args: ['{port}'] },
      { ...common, name: 'unsafe', command: '/opt/bin/dev', args: ['--host=0.0.0.0', '{port}'] },
      { ...common, name: 'wrong-project', projectId: randomUUID(), command: '/private/bin/dev', args: ['{port}'] }
    ]
  })
  app.setErrorHandler((error, _, reply) => reply.code(400).send({
    code: error instanceof StudioError ? error.code : 'INVALID_INPUT'
  }))
})
afterEach(async () => { await app.close(); vi.restoreAllMocks() })

function post(action: string, payload?: object, host = 'localhost') {
  return app.inject({ method: 'POST', url: path + '/' + action, headers: { host }, payload })
}

it('only exposes this project’s command labels without server paths or arguments', async () => {
  const response = await app.inject(path)
  expect(response.json()).toMatchObject({ commands: ['web', 'shell', 'unsafe'], local: true, state: 'idle', url: null })
  expect(response.body).not.toContain('/opt/')
  expect(response.body).not.toContain('{port}')
  expect((await post('stop')).json().state).toBe('idle')
})

it('checks membership for every route and after access was withdrawn', async () => {
  expect((await app.inject(path)).statusCode).toBe(200)
  allowed = false
  for (const result of [await app.inject(path), await post('start', { name: 'web' }), await post('stop')]) {
    expect(result.json()).toEqual({ code: 'NOT_FOUND' })
  }
})

it('rejects commands, user-defined parameters, public listeners, remote hosts and shell launch', async () => {
  expect((await post('start', { name: 'wrong-project' })).json().code).toBe('PREVIEW_NOT_CONFIGURED')
  expect((await post('start', { name: 'web', args: [] })).json().code).toBe('INVALID_INPUT')
  expect((await post('start', { name: 'web', cwd: '/' })).json().code).toBe('INVALID_INPUT')
  for (const name of ['shell', 'unsafe']) {
    expect((await post('start', { name })).json().code).toBe('PREVIEW_UNSAFE')
  }
  expect((await post('start', { name: 'web' }, 'remote.invalid')).json().code).toBe('PREVIEW_UNSAFE')
  expect((await post('stop', { pid: 10 })).json().code).toBe('INVALID_INPUT')
})

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import Fastify from 'fastify'
import type { Store } from '@studio/shared'
import { registerRunners } from '../src/runners'

const app = Fastify()
const root = await realpath(await mkdtemp(join(tmpdir(), 'studio-verified-preview-')))
let allowed = true
let loggedIn = true
const projectId = randomUUID()
const path = '/api/projects/' + projectId + '/preview'
const spec = { projectId, name: 'site', startupTimeoutMs: 2800, maxRuntimeMs: 60_000,
  command: process.execPath, args: ['site.cjs', '{host}', '{port}'] }
const store = { listProjects: () => allowed ? [{ id: projectId, path: root }] : [] } as Store

registerRunners(app, {
  scope: () => store, sanitize: x => x, isCurrentSession: () => loggedIn,
  commands: [
    spec,
    { ...spec, name: 'slow', startupTimeoutMs: 90, args: ['slow.cjs', '{port}'] },
    { ...spec, name: 'bad', args: ['missing.cjs', '{port}'] },
    { ...spec, name: 'expiry', startupTimeoutMs: 1200, maxRuntimeMs: 1400 }
  ]
})

const launch = (name: string) => app.inject({ url: path + '/start', method: 'POST', payload: { name } })
async function waitFor(state: string) {
  const end = Date.now() + 5000
  while (Date.now() < end) {
    const result = (await app.inject(path)).json()
    if (result.state === state) return result
    await delay(50)
  }
  assert.fail('Preview did not reach ' + state + ': ' + (await app.inject(path)).body)
}
function open(url: URL, resource = '/', method = 'GET', host = url.host) {
  return new Promise<{ status: number | undefined; text: string }>((resolve, reject) => {
    const req = request({ method, path: resource, host: '127.0.0.1', port: url.port,
      signal: AbortSignal.timeout(2000), headers: { Host: host, Cookie: 'studio=private', Authorization: 'secret' }
    }, res => {
      assert.equal(res.headers['set-cookie'], undefined)
      let body = ''
      res.on('data', chunk => { body += chunk })
      res.on('end', () => resolve({ status: res.statusCode, text: body }))
    })
    req.on('error', reject)
    req.end()
  })
}

try {
  process.env.STUDIO_PRIVATE_FIXTURE = 'never-forward'
  await writeFile(join(root, 'site.cjs'), `
    require('node:http').createServer((req, res) => {
      res.setHeader('Set-Cookie', 'bad=1')
      res.end(JSON.stringify({ cwd: process.cwd(), origin: req.headers.host,
        auth: req.headers.authorization, cookies: req.headers.cookie,
        private: process.env.STUDIO_PRIVATE_FIXTURE }))
    }).listen(+process.argv[3], process.argv[2])
  `)
  await writeFile(join(root, 'slow.cjs'), 'setInterval(() => {}, 1000)')
  const first = await launch('site')
  assert.equal(first.statusCode, 202)
  assert.equal((await launch('site')).json().startedAt, first.json().startedAt)
  const running = await waitFor('running')
  const url = new URL(running.url)
  assert.match(url.hostname, /^[a-f0-9]{40}\.localhost$/)
  const result = await open(url)
  const data = JSON.parse(result.text)
  assert.equal(result.status, 200)
  assert.deepEqual(data, { cwd: root, origin: data.origin })
  assert.match(data.origin, /^127\.0\.0\.1:\d+$/)
  assert.equal((await open(url, '/', 'GET', 'other.localhost')).status, 404)
  assert.equal((await open(url, '/%63onfig.json')).status, 404)
  assert.equal((await open(url, '/', 'POST')).status, 404)
  loggedIn = false
  assert.equal((await open(url)).status, 403)
  loggedIn = true
  allowed = false
  assert.equal((await open(url)).status, 403)
  allowed = true
  const stopped = await app.inject({ method: 'POST', url: path + '/stop' })
  assert.equal(stopped.json().state, 'idle')
  await assert.rejects(open(url))
  await assert.rejects(fetch('http://' + data.origin))
  for (const [name, code] of [['bad','START_FAILED'], ['slow','START_TIMEOUT'], ['expiry','RUNTIME_LIMIT']]) {
    await launch(name)
    assert.equal((await waitFor('error')).error, code)
  }
  await launch('site')
  const final = await waitFor('running')
  await app.close()
  await assert.rejects(open(new URL(final.url)))
  console.log('Preview startup, gateway isolation, access revocation, cancellation, deadlines and shutdown verified.')
} finally {
  await app.close()
  delete process.env.STUDIO_PRIVATE_FIXTURE
  await rm(root, { recursive: true, force: true })
}

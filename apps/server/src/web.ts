import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import fastifyStatic from '@fastify/static'
import type { FastifyInstance } from 'fastify'

export function registerWeb(app: FastifyInstance, root = fileURLToPath(new URL('../../web/dist/', import.meta.url))) {
  if (!existsSync(join(root, 'index.html'))) return
  app.register(fastifyStatic, { root, wildcard: false, index: false, serveDotFiles: false })
  for (const path of ['/', '/login', '/bots', '/bots/:id', '/skills', '/connections', '/admin/models', '/admin/models/catalog', '/chat/:id', '/chat/:id/:tab', '/workspace/:tab', '/projects', '/meetings', '/meetings/:id', '/cockpit', '/cockpit/:id']) {
    app.get(path, (_req, reply) => reply.sendFile('index.html'))
  }
}

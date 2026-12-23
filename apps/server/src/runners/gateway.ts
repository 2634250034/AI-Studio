import { randomBytes } from 'node:crypto'
import { createServer, request, type Server } from 'node:http'
import { once } from 'node:events'

export const loopback = '127.0.0.1'

export async function listen(server: Server) {
  server.listen(0, loopback)
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('PREVIEW_PORT')
  return address.port
}

export async function reservePort() {
  const socket = createServer()
  const port = await listen(socket)
  await new Promise<void>(resolve => socket.close(() => resolve()))
  return port
}

const forbidden = /^(?:\.\.?|\.git|\.env.*|config(?:\..*)?\.json(?:[.~_-].*)?|@fs|.*\.(?:key|pem|p12|pfx|sqlite\d?|db|log))$/i

function allowed(raw: string) {
  if (!raw.startsWith('/') || raw.startsWith('//')) return false
  try {
    const path = decodeURIComponent(raw.split('?')[0]).normalize('NFKC')
    return !/[\\%\u0000-\u001f]/.test(path) && !path.split('/').some(part => forbidden.test(part))
  } catch { return false }
}

// A random host separates the app's host-only cookie from preview documents.
// Do not forward either side's credentials, redirects or Set-Cookie headers.
export async function createGateway(port: number) {
  const grants = new Map<string, { allowed(): boolean }>()
  const hosts = new Map<string, string>()
  const server = createServer((req, res) => {
    const grant = grants.get(req.headers.host ?? '')
    const deny = (status: number) => { res.writeHead(status).end() }
    if (!grant || !req.url || !allowed(req.url) || !['GET', 'HEAD'].includes(req.method ?? '')) return deny(404)
    try {
      if (!grant.allowed()) return deny(403)
    } catch { return deny(403) }

    const upstream = request({
      host: loopback, port, path: req.url, method: req.method,
      signal: AbortSignal.timeout(30_000),
      headers: { accept: req.headers.accept ?? '*/*', ...(req.headers.range ? { range: req.headers.range } : {}) }
    }, response => {
      const status = response.statusCode ?? 502
      if (status < 200 || status >= 300) {
        response.destroy()
        return deny(status >= 400 ? status : 502)
      }
      for (const key of ['content-type', 'content-encoding', 'content-length', 'content-range', 'accept-ranges']) {
        if (response.headers[key]) res.setHeader(key, response.headers[key]!)
      }
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('Referrer-Policy', 'no-referrer')
      res.setHeader('Content-Security-Policy', "base-uri 'self'; object-src 'none'; form-action 'none'; connect-src 'self'; worker-src 'none'")
      res.writeHead(status)
      response.on('error', () => res.destroy())
      response.pipe(res)
    })
    upstream.on('error', () => {
      if (!res.headersSent) deny(502)
      else res.destroy()
    })
    res.on('close', () => upstream.destroy())
    upstream.end()
  })
  const publicPort = await listen(server)
  return {
    url(session: string, permitted: () => boolean) {
      let host = hosts.get(session)
      if (!host) {
        host = randomBytes(20).toString('hex') + '.localhost:' + publicPort
        hosts.set(session, host)
      }
      grants.set(host, { allowed: permitted })
      return 'http://' + host + '/'
    },
    close() {
      grants.clear()
      hosts.clear()
      server.close()
      server.closeAllConnections()
    }
  }
}

import { createServer } from 'node:http'
import { readFile, stat } from 'node:fs/promises'
import { extname, join, resolve, sep } from 'node:path'

const [, , dirArg, hostArg, portArg] = process.argv
const root = resolve(dirArg || '.')
const host = hostArg === 'localhost' ? '127.0.0.1' : (hostArg || '127.0.0.1')
const port = Number(portArg || process.env.PORT || 0)

if (host !== '127.0.0.1' || !Number.isInteger(port) || port < 1 || port > 65535) {
  process.exit(2)
}

const mime = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'application/javascript; charset=utf-8'],
  ['.mjs', 'application/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
  ['.ico', 'image/x-icon'],
  ['.woff2', 'font/woff2'],
  ['.txt', 'text/plain; charset=utf-8']
])

async function resolveFile(pathname) {
  let clean
  try { clean = decodeURIComponent(pathname) } catch { return null }
  if (clean.includes('\0')) return null
  const candidate = resolve(root, '.' + (clean === '/' ? '/index.html' : clean))
  if (candidate !== root && !candidate.startsWith(root + sep)) return null
  try {
    const info = await stat(candidate)
    if (info.isFile()) return candidate
    if (info.isDirectory()) {
      const idx = join(candidate, 'index.html')
      const idxInfo = await stat(idx)
      if (idxInfo.isFile()) return idx
    }
  } catch { /* fallback below */ }
  if (!extname(clean)) {
    const fallback = join(root, 'index.html')
    try {
      const info = await stat(fallback)
      if (info.isFile()) return fallback
    } catch { /* missing */ }
  }
  return null
}

const server = createServer(async (req, res) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405).end()
    return
  }
  const url = new URL(req.url || '/', `http://127.0.0.1:${port}`)
  const file = await resolveFile(url.pathname)
  if (!file) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('Not Found')
    return
  }
  const data = req.method === 'HEAD' ? null : await readFile(file)
  res.writeHead(200, {
    'content-type': mime.get(extname(file).toLowerCase()) || 'application/octet-stream',
    'cache-control': 'no-store'
  })
  res.end(data)
})

server.listen(port, host)
const stop = () => server.close(() => process.exit(0))
process.on('SIGTERM', stop)
process.on('SIGINT', stop)

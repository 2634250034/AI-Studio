import { createServer } from 'node:http'
import { expect, it } from 'vitest'
import { assertLocalTarget, findChrome, inspectLocalPage, runLocalHttpProbe } from '../src/workspace/inspect'

it('rejects non-loopback URLs, port 8787, credentials, and non-http schemes', () => {
  for (const bad of [
    'https://example.com',
    'http://example.com:3000',
    'http://127.0.0.1:8787/api/health',
    'http://localhost:8787/',
    'http://192.168.1.1:3000/',
    'http://169.254.169.254/latest/meta-data/',
    'http://user:pass@127.0.0.1:3000/',
    'file:///etc/passwd',
    'http://127.0.0.1/'
  ]) {
    expect(() => assertLocalTarget(bad), bad).toThrow('TOOL_FORBIDDEN')
  }
  expect(assertLocalTarget('http://127.0.0.1:3000/api/items#hash').href).toBe('http://127.0.0.1:3000/api/items')
})

it('probes local REST APIs without following redirects', async () => {
  const server = createServer((req, res) => {
    if (req.url === '/api/echo' && req.method === 'POST') {
      let body = ''
      req.on('data', chunk => { body += chunk })
      req.on('end', () => {
        res.writeHead(201, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ received: JSON.parse(body), header: req.headers['x-test'] }))
      })
      return
    }
    if (req.url === '/redirect') {
      res.writeHead(302, { location: 'https://example.com' })
      res.end()
      return
    }
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('ok')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  try {
    const post = await runLocalHttpProbe({
      url: `http://127.0.0.1:${port}/api/echo`,
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test': 'yes', host: 'evil.invalid' },
      body: JSON.stringify({ hello: 'world' }),
      timeoutMs: 5000
    }, AbortSignal.timeout(8000))
    expect(post.status).toBe(201)
    expect(JSON.parse(post.body)).toEqual({ received: { hello: 'world' }, header: 'yes' })

    const redir = await runLocalHttpProbe({
      url: `http://127.0.0.1:${port}/redirect`,
      method: 'GET',
      headers: {},
      timeoutMs: 5000
    }, AbortSignal.timeout(8000))
    expect(redir.status).toBe(302)

    await expect(runLocalHttpProbe({
      url: 'http://127.0.0.1:8787/api/health',
      method: 'GET',
      headers: {},
      timeoutMs: 5000
    }, AbortSignal.timeout(8000))).rejects.toThrow('TOOL_FORBIDDEN')
  } finally {
    server.close()
    server.closeAllConnections()
  }
})

it.skipIf(!findChrome())('inspects local page via headless Chrome CDP, catches errors/overflow, and blocks cross-origin requests', async () => {
  const server = createServer((req, res) => {
    if (req.url === '/missing.js') {
      res.writeHead(404)
      res.end('not found')
      return
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(`<!doctype html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Self Review Demo</title></head>
<body>
  <h1 id="ready">Hello Studio</h1>
  <button>Run</button>
  <div style="width: 600px; height: 20px;">wide</div>
  <img src="https://example.invalid/blocked.png" alt="ext">
  <script src="/missing.js"></script>
  <script>
    console.error('boom-console-error')
    console.warn('heads-up-warning')
    setTimeout(() => { throw new Error('uncaught-demo-error') }, 10)
  </script>
</body>
</html>`)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  try {
    const report = await inspectLocalPage({
      url: `http://127.0.0.1:${port}/`,
      waitSelector: '#ready',
      waitMs: 300,
      timeoutMs: 15000
    }, AbortSignal.timeout(18000))
    expect(report.status).toBe(200)
    expect(report.title).toBe('Self Review Demo')
    expect(report.selectorMatched).toBe(true)
    expect(report.interactiveCount).toBe(1)
    expect(report.textPreview).toContain('Hello Studio')
    expect(report.desktopOverflow).toBe(false)
    expect(report.mobileOverflow).toBe(true)
    expect(report.consoleErrors.some(e => e.includes('boom-console-error'))).toBe(true)
    expect(report.consoleWarnings.some(w => w.includes('heads-up-warning'))).toBe(true)
    expect(report.pageErrors.some(e => e.includes('uncaught-demo-error'))).toBe(true)
    expect(report.failedRequests.some(r => r.includes('404') && r.includes('/missing.js'))).toBe(true)
    expect(report.blockedRequests.some(u => u.startsWith('https://example.invalid'))).toBe(true)
  } finally {
    server.close()
    server.closeAllConnections()
  }
}, 25000)

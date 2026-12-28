import { createHash, randomUUID } from 'node:crypto'
import { closeSync, openSync, linkSync, mkdirSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { isIP, type LookupFunction } from 'node:net'
import { join } from 'node:path'
import { lookup } from 'node:dns/promises'
import { Agent, fetch as request } from 'undici'
import { load } from 'cheerio'
import { z } from 'zod'
import { StudioError } from '@studio/shared'
import { publicAddress } from '../models/network'
import { verifyPath, type Workspace } from './edits'

export const webUrl = z.string().url().max(2048)
export const sources = z.array(z.strictObject({ title: z.string(), url: webUrl, snippet: z.string() }))
const dnsResult = z.object({ Answer: z.array(z.object({ type: z.number(), data: z.string() })).optional() })

const lookupPublic: LookupFunction = (hostname, options, callback) => {
  async function resolve() {
    let records = await lookup(hostname, { all: true })
    // Some desktop VPNs return synthetic DNS addresses. Resolve those names independently
    // and still connect only to a validated public IP.
    if (records.length && records.every(r => /^198\.(18|19)\./.test(r.address))) {
      const url = new URL('https://cloudflare-dns.com/dns-query')
      url.search = new URLSearchParams({ name: hostname, type: 'A' }).toString()
      const answer = await fetch(url, { headers: { accept: 'application/dns-json' },
        redirect: 'error', signal: AbortSignal.timeout(5000) })
      if (!answer.ok) throw new StudioError('WEB_UNREACHABLE')
      records = (dnsResult.parse(await answer.json()).Answer ?? [])
        .filter(record => record.type === 1 && isIP(record.data) === 4)
        .map(record => ({ address: record.data, family: 4 }))
    }
    if (!records.length || records.some(r => !publicAddress(r.address))) throw new StudioError('WEB_ADDRESS_BLOCKED')
    const family = Number(options.family) || 0
    const matches = family ? records.filter(record => record.family === family) : records
    if (!matches.length) throw new StudioError('WEB_UNREACHABLE')
    return matches
  }
  void resolve().then(records => {
    if (options.all) callback(null, records)
    else callback(null, records[0].address, records[0].family)
  }, error => callback(error, '', 0))
}

function target(raw: string) {
  const url = new URL(raw)
  if (url.protocol !== 'https:' || url.port || url.username || url.password ||
      isIP(url.hostname) || !url.hostname.includes('.') || url.hostname.endsWith('.') ||
      !/^[a-z0-9.-]+$/.test(url.hostname)) throw new StudioError('WEB_ADDRESS_BLOCKED')
  url.hash = ''
  return url
}

async function get(raw: string, signal: AbortSignal, maxBytes: number, accepts: (type: string) => boolean) {
  const dispatcher = new Agent({ connect: { lookup: lookupPublic, timeout: 8000 } })
  try {
    const budget = AbortSignal.any([signal, AbortSignal.timeout(18000)])
    let url = target(raw)
    for (let redirects = 0; redirects <= 3; redirects++) {
      const res = await request(url, { dispatcher, redirect: 'manual', signal: budget })
        .catch(error => {
          signal.throwIfAborted()
          if (error.cause instanceof StudioError) throw error.cause
          throw new StudioError('WEB_UNREACHABLE')
        })
      if ([301, 302, 303, 307, 308].includes(res.status)) {
        const location = res.headers.get('location')
        await res.body?.cancel()
        if (!location) throw new StudioError('WEB_HTTP_ERROR')
        url = target(new URL(location, url).href)
        continue
      }
      if (!res.ok || !res.body) throw new StudioError('WEB_HTTP_ERROR')
      const type = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
      if (!accepts(type)) throw new StudioError('WEB_MEDIA_UNSUPPORTED')
      if (Number(res.headers.get('content-length')) > maxBytes) throw new StudioError('WEB_LIMIT')
      const reader = res.body.getReader()
      const chunks: Uint8Array[] = []
      let bytes = 0
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        bytes += value.byteLength
        if (bytes > maxBytes) throw new StudioError('WEB_LIMIT')
        chunks.push(value)
      }
      return { body: Buffer.concat(chunks, bytes), url: url.href, type }
    }
    throw new StudioError('WEB_HTTP_ERROR')
  } finally {
    await dispatcher.destroy()
  }
}

const compact = (text: string, max: number) => text.replace(/\s+/g, ' ').trim().slice(0, max)

export async function searchWeb(query: string, signal: AbortSignal) {
  const url = new URL('https://www.bing.com/search')
  url.search = new URLSearchParams({ format: 'rss', q: query }).toString()
  const { body } = await get(url.href, signal, 256 * 1024, t => /xml|rss/.test(t))
  const $ = load(body.toString('utf8'), { xml: true })
  if (!$('rss channel').length) throw new StudioError('WEB_HTTP_ERROR')
  const seen = new Set<string>()
  return $('item').toArray().flatMap(item => {
    const field = (name: string) => $(item).children(name).text()
    try {
      const url = target(field('link').trim()).href
      if (seen.has(url)) return []
      seen.add(url)
      return [{ title: compact(field('title'), 250), url, snippet: compact(field('description'), 600) }]
    } catch { return [] }
  }).slice(0, 8)
}

export async function readWeb(url: string, signal: AbortSignal) {
  const { body, url: finalUrl, type } = await get(url, signal, 1536 * 1024, t => ['text/html', 'text/plain', 'application/xhtml+xml'].includes(t))
  if (type === 'text/plain') return { url: finalUrl, title: '', text: compact(body.toString('utf8'), 16000) }
  const $ = load(body.toString('utf8'))
  $('script,style,noscript,template,nav,header,footer,iframe,svg').remove()
  const article = $('main, article').first()
  return { url: finalUrl, title: compact($('title').text(), 250), text: compact((article.length ? article : $('body')).text(), 16000) }
}

const formats = {
  'image/png': { extensions: ['png'], valid: (b: Buffer) => b.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) },
  'image/jpeg': { extensions: ['jpg', 'jpeg'], valid: (b: Buffer) => b.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex')) },
  'image/webp': { extensions: ['webp'], valid: (b: Buffer) => b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP' },
  'image/gif': { extensions: ['gif'], valid: (b: Buffer) => /^GIF8[79]a$/.test(b.toString('ascii', 0, 6)) }
} as const

export async function downloadAsset(workspace: Workspace, input: { url: string; path: string }, signal: AbortSignal) {
  const { url, path } = input
  verifyPath({ ...workspace, trusted: false }, path)
  const { body, url: source, type } = await get(url, signal, 8 * 1024 * 1024, t => Object.hasOwn(formats, t))
  const format = formats[type as keyof typeof formats]
  if (!format.extensions.some(extension => path.toLowerCase().endsWith('.' + extension)) || !format.valid(body)) {
    throw new StudioError('WEB_MEDIA_UNSUPPORTED')
  }
  signal.throwIfAborted()
  workspace.verify()
  let parent = workspace.root
  if (realpathSync(parent) !== parent) throw new StudioError('FILE_FORBIDDEN')
  const parts = path.split('/')
  for (const name of parts.slice(0, -1)) {
    parent = join(parent, name)
    try { mkdirSync(parent) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    if (realpathSync(parent) !== parent) throw new StudioError('FILE_FORBIDDEN')
  }
  const targetPath = join(parent, parts.at(-1)!)
  const temp = join(parent, '.studio-asset-' + randomUUID())
  let staged = false
  try {
    // Exclusively create the staging file and publish without overwriting the target.
    const fd = openSync(temp, 'wx', 0o644)
    staged = true
    try { writeFileSync(fd, body) } finally { closeSync(fd) }
    if (realpathSync(parent) !== parent) throw new StudioError('FILE_FORBIDDEN')
    linkSync(temp, targetPath)
  } finally {
    if (staged) unlinkSync(temp)
  }
  return { source, path, type, bytes: body.length, sha256: createHash('sha256').update(body).digest('hex') }
}

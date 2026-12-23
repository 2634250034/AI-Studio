import type { RuntimeConfig } from '@studio/config'

const mask = '[REDACTED]'
const field = /^(?:x[-_])?(?:api[-_]?(?:key|url)|authorization|cookie|set-cookie|password(?:hash)?|client[-_]?secret|secret|(?:access|refresh)[-_]?token|token)$/i
const assignment = /((?:api[-_]?(?:key|url)|authorization|cookie|password(?:hash)?|client[-_]?secret|secret|token)["']?[ \t]*(?::|=(?!=|>))\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\x60(?:\\.|[^\x60\\])*\x60|[^\r\n,;}]+)/gi

// Recognize complete source expressions, never arbitrary unquoted words or
// quoted credentials. Structured JSON fields and configured secrets are
// protected separately, before these exceptions can apply.
const reference = /^(?:token|accessToken|refreshToken|(?:process\.env|import\.meta\.env)\.[a-zA-Z_$][\w$]*|(?:await\s+)?(?:[a-zA-Z_$][\w$]*\.)*[a-zA-Z_$][\w$]*\(\s*\))$/
const storage = /^(?:uni|wx|Taro|localStorage|sessionStorage)\.(?:getStorageSync|getItem)\(\s*(['"])[\w.-]{1,128}\1\s*\)(?:\s*(?:\|\||\?\?)\s*(?:''|""))?$/

function businessUrl(key: string, value: string, prefix: string) {
  if (!/^api[-_]?url/i.test(key) || !/\b(?:const|let|var)\s+$/.test(prefix) ||
      !/^(['"])https?:\/\/[^'"\\\s?#@]+\1$/i.test(value)) return false
  return URL.canParse(value.slice(1, -1))
}

export function redactAssignments(text: string) {
  return text.replace(assignment, (match, key: string, raw: string, offset: number) => {
    const value = raw.trim()
    if (reference.test(value) || storage.test(value) ||
        businessUrl(key, value, text.slice(Math.max(0, offset - 32), offset))) return match
    return key + '"' + mask + '"'
  }).replace(/Bearer\s+[\w.+~/-]+=*/gi, 'Bearer ' + mask)
}

export function createRedactor(config: RuntimeConfig, privateTokens: string[] = []) {
  const secrets = [config.API_KEY, config.API_URL, ...privateTokens]
  for (const account of config.modelCenter?.providers ?? []) secrets.push(account.API_KEY, account.API_URL)
  if (config.modelAuth?.google) secrets.push(config.modelAuth.google.clientSecret)
  if (config.auth) {
    const { admin, wecom, dingtalk, feishu } = config.auth
    secrets.push(admin.passwordHash, wecom?.secret ?? '', dingtalk?.clientSecret ?? '', feishu?.clientSecret ?? '')
  }
  const balance = config.quota.provider
  for (const item of [...config.mcpServers, ...config.tools, ...(balance ? [balance] : [])]) {
    if ('url' in item) secrets.push(item.url)
    const values = 'url' in item ? item.headers : item.env
    for (const [key, value] of Object.entries(values ?? {})) {
      // A tool may echo just the credential, without its authorization scheme.
      const credential = /^(?:Bearer|Basic)\s+(.+)$/i.exec(value)?.[1]
      if (credential) secrets.push(credential)
      if (value.length >= 8 || /key|secret|cookie|pass|auth|token|credential/i.test(key)) {
        secrets.push(value)
      }
    }
  }
  const literals = [...new Set(secrets.filter(Boolean))].sort((a, b) => b.length - a.length)

  function scrubText(value: string) {
    for (const secret of literals) value = value.replaceAll(secret, mask)
    return redactAssignments(value)
  }

  function walk(value: unknown, depth: number): unknown {
    if (depth > 64) return mask
    if (typeof value === 'string') {
      // SDK request bodies and tool arguments can contain nested JSON strings.
      if (/^\s*[[{]/.test(value)) {
        try {
          const json = JSON.parse(value)
          const safe = JSON.stringify(walk(json, depth + 1))
          return safe === JSON.stringify(json) ? value : safe
        } catch { /* Free text that starts with a bracket. */ }
      }
      return scrubText(value)
    }
    if (Array.isArray(value)) return value.map(item => walk(item, depth + 1))
    if (!value || typeof value !== 'object') return value
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [
      scrubText(key), field.test(key) ? mask : walk(item, depth + 1)
    ]))
  }

  function sanitize<T>(value: T): T {
    return walk(value, 0) as T
  }

  // Keep only undecided prefixes pending. A confirmed sensitive field or encoded
  // JSON needs the full sanitizer, but Markdown punctuation is safe to stream.
  function stream() {
    const starts = [...literals, 'api_key', 'api-key', 'apikey', 'api_url', 'api-url', 'apiurl',
      'authorization', 'cookie', 'passwordhash', 'client-secret', 'client_secret', 'clientsecret', 'secret', 'token', 'bearer']
    const marker = /(?:api[-_]?(?:key|url)|authorization|cookie|password(?:hash)?|client[-_]?secret|secret|token)["']?\s*(?:[:=]|$)|bearer(?:\s|$)|\\(?:u|["\\])/i
    let raw = ''
    let released = ''
    let pending = ''
    let protectedTail = false
    return {
      push(text: string) {
        raw += text
        if (protectedTail) return ''
        pending += text
        const match = marker.exec(pending)
        let cut = match?.index ?? pending.length
        if (match && /[:=]|^bearer\s|^\\/i.test(match[0])) protectedTail = true
        for (const secret of literals) {
          const index = pending.indexOf(secret)
          if (index >= 0) {
            protectedTail = true
            cut = Math.min(cut, index)
          }
        }
        const head = pending.slice(0, cut)
        let hold = head.endsWith('\\') || /[\uD800-\uDBFF]$/.test(head) ? 1 : 0
        for (const prefix of starts) {
          for (let n = Math.min(prefix.length - 1, head.length); n > hold; n--) {
            if (head.slice(-n).toLowerCase() === prefix.slice(0, n).toLowerCase()) {
              hold = n
              break
            }
          }
        }
        const safe = head.slice(0, head.length - hold)
        released += safe
        pending = pending.slice(safe.length)
        return safe
      },
      finish(interrupted = false) {
        const incomplete = interrupted && (protectedTail ||
          literals.some(secret => pending.length >= 4 && secret.startsWith(pending)))
        const safe = incomplete ? released + mask : sanitize(raw)
        const tail = safe.startsWith(released) ? safe.slice(released.length) : mask
        raw = released = pending = ''
        protectedTail = false
        return tail
      }
    }
  }
  function partial(text: string) {
    const filter = stream()
    return filter.push(text) + filter.finish(true)
  }
  return { sanitize, stream, partial }
}

import type { RuntimeConfig } from '@studio/config'

const mask = '[REDACTED]'
const field = /^(?:x[-_])?(?:api[-_]?(?:key|url)|authorization|cookie|set-cookie|password(?:hash)?|client[-_]?secret|secret|(?:access|refresh)[-_]?token|token)$/i
const assignment = /((?:api[-_]?(?:key|url)|authorization|cookie|password(?:hash)?|client[-_]?secret|secret|token)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'[^']*'|(?:Bearer\s+)?[^\s,}]+)/gi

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
    return value.replace(assignment, '$1"' + mask + '"')
      .replace(/Bearer\s+[\w.+~/-]+=*/gi, 'Bearer ' + mask)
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

  // Hold any unfinished credential prefix. Buffer structured text until its fields can be checked.
  function stream() {
    let pending = ''
    const starts = [...literals, 'api_key', 'api-key', 'apikey', 'api_url', 'api-url', 'apiurl', 'authorization', 'cookie', 'password', 'secret', 'token', 'bearer']
    return {
      push(text: string) {
        pending += text
        if (/[{[]|api[-_]?(?:key|url)|authorization|cookie|password(?:hash)?|client[-_]?secret|secret|token|bearer/i.test(pending)) return ''
        const safe = scrubText(pending)
        let hold = 0
        for (const prefix of starts) {
          for (let n = Math.min(prefix.length - 1, safe.length); n > hold; n--) {
            if (safe.slice(-n).toLowerCase() === prefix.slice(0, n).toLowerCase()) {
              hold = n
              break
            }
          }
        }
        const cut = safe.length - hold
        pending = safe.slice(cut)
        return safe.slice(0, cut)
      },
      finish() {
        const tail = sanitize(pending)
        pending = ''
        return tail
      }
    }
  }
  return { sanitize, stream }
}

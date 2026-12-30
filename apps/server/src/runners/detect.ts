import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { findBinary } from '../workspace/sandbox'

export interface DetectedPreview {
  name: string
  command: string
  args: string[]
  startupTimeoutMs: number
  maxRuntimeMs: number
  requiresPortArg: boolean
}

const staticServerScript = fileURLToPath(new URL('./static-server.mjs', import.meta.url))
const DEFAULT_STARTUP_MS = 25000
const DEFAULT_RUNTIME_MS = 3600000

function readPackageScripts(root: string): { scripts: Record<string, string>; hasPnpmLock: boolean } | null {
  const pkgPath = join(root, 'package.json')
  if (!existsSync(pkgPath)) return null
  try {
    const info = statSync(pkgPath)
    if (!info.isFile() || info.size > 65536) return null
    const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as { scripts?: Record<string, unknown> }
    const scripts: Record<string, string> = {}
    if (parsed.scripts && typeof parsed.scripts === 'object') {
      for (const [k, v] of Object.entries(parsed.scripts)) {
        if (typeof v === 'string' && v.trim()) scripts[k] = v.trim()
      }
    }
    return { scripts, hasPnpmLock: existsSync(join(root, 'pnpm-lock.yaml')) }
  } catch {
    return null
  }
}

export function detectProjectPreviews(root: string): DetectedPreview[] {
  const found: DetectedPreview[] = []
  const pkg = readPackageScripts(root)
  const npmBin = findBinary('npm')
  const pnpmBin = findBinary('pnpm')

  if (pkg) {
    const runner = pkg.hasPnpmLock && pnpmBin ? 'pnpm' : npmBin ? 'npm' : pnpmBin ? 'pnpm' : null
    const runnerBin = runner === 'pnpm' ? pnpmBin : npmBin
    if (runner && runnerBin) {
      if (pkg.scripts.dev) {
        const isViteLike = /\b(vite|astro|nuxt|next)\b/i.test(pkg.scripts.dev)
        found.push({
          name: `${runner} run dev`,
          command: runnerBin,
          args: isViteLike ? ['run', 'dev', '--', '--host', '{host}', '--port', '{port}'] : ['run', 'dev'],
          startupTimeoutMs: DEFAULT_STARTUP_MS,
          maxRuntimeMs: DEFAULT_RUNTIME_MS,
          requiresPortArg: false
        })
      }
      if (pkg.scripts.preview) {
        const isViteLike = /\b(vite|astro|nuxt)\b/i.test(pkg.scripts.preview)
        found.push({
          name: `${runner} run preview`,
          command: runnerBin,
          args: isViteLike ? ['run', 'preview', '--', '--host', '{host}', '--port', '{port}'] : ['run', 'preview'],
          startupTimeoutMs: DEFAULT_STARTUP_MS,
          maxRuntimeMs: DEFAULT_RUNTIME_MS,
          requiresPortArg: false
        })
      }
      if (pkg.scripts.start) {
        found.push({
          name: `${runner} run start`,
          command: runnerBin,
          args: ['run', 'start'],
          startupTimeoutMs: DEFAULT_STARTUP_MS,
          maxRuntimeMs: DEFAULT_RUNTIME_MS,
          requiresPortArg: false
        })
      }
    }
  }

  if (existsSync(join(root, 'server.js'))) {
    found.push({
      name: 'node server.js',
      command: process.execPath,
      args: ['server.js'],
      startupTimeoutMs: DEFAULT_STARTUP_MS,
      maxRuntimeMs: DEFAULT_RUNTIME_MS,
      requiresPortArg: false
    })
  }

  if (existsSync(join(root, 'dist', 'index.html'))) {
    found.push({
      name: '静态预览 (dist)',
      command: process.execPath,
      args: [staticServerScript, join(root, 'dist'), '{host}', '{port}'],
      startupTimeoutMs: 12000,
      maxRuntimeMs: DEFAULT_RUNTIME_MS,
      requiresPortArg: true
    })
  }

  if (existsSync(join(root, 'index.html'))) {
    found.push({
      name: '静态预览 (根目录)',
      command: process.execPath,
      args: [staticServerScript, root, '{host}', '{port}'],
      startupTimeoutMs: 12000,
      maxRuntimeMs: DEFAULT_RUNTIME_MS,
      requiresPortArg: true
    })
  }

  if (existsSync(join(root, 'public', 'index.html'))) {
    found.push({
      name: '静态预览 (public)',
      command: process.execPath,
      args: [staticServerScript, join(root, 'public'), '{host}', '{port}'],
      startupTimeoutMs: 12000,
      maxRuntimeMs: DEFAULT_RUNTIME_MS,
      requiresPortArg: true
    })
  }

  return found
}

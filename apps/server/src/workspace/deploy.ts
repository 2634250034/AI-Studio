import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readdir, realpath, stat } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { z } from 'zod'
import type { RuntimeConfig } from '@studio/config'
import { StudioError } from '@studio/shared'
import { readStatus, validRepository } from '../repositories/changes'
import type { Workspace } from './edits'

export type DeployTarget = RuntimeConfig['deployTargets'][number]

export const deployStages = z.strictObject({
  triggered: z.boolean(),
  completed: z.boolean(),
  healthy: z.boolean().nullable()
})

export const deployOutput = z.strictObject({
  target: z.string(),
  kind: z.enum(['webhook', 'command']),
  version: z.string(),
  stage: z.enum(['failed', 'triggered', 'completed', 'healthy']),
  stages: deployStages,
  passed: z.boolean(),
  status: z.int().nullable(),
  healthStatus: z.int().nullable(),
  output: z.string(),
  truncated: z.boolean(),
  durationMs: z.int().nonnegative()
})

export const deployVersionOutput = z.strictObject({
  version: z.string(),
  source: z.enum(['git', 'tree']),
  dirty: z.boolean()
})

const shellBin = /^(?:sh|zsh|bash|ksh|csh|fish|dash|tcsh|cmd|powershell|pwsh|env)(?:\.exe)?$/i
const maxOutputChars = 8000
const ignoredDirs = new Set(['.git', 'node_modules', '.next', '.nuxt', '.cache'])

async function hashProjectTree(root: string, signal: AbortSignal): Promise<string> {
  const hash = createHash('sha256')
  let count = 0
  async function walk(rel: string) {
    if (count >= 5000) return
    signal.throwIfAborted()
    const abs = rel ? join(root, rel) : root
    const entries = (await readdir(abs, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (count >= 5000) return
      if (entry.isDirectory() && ignoredDirs.has(entry.name)) continue
      const next = rel ? rel + '/' + entry.name : entry.name
      if (entry.isDirectory()) {
        await walk(next)
      } else if (entry.isFile()) {
        const info = await stat(join(root, next)).catch(() => null)
        if (!info) continue
        hash.update(`${next}:${info.size}:${Math.floor(info.mtimeMs)}\n`)
        count++
      }
    }
  }
  await walk('')
  return hash.digest('hex').slice(0, 16)
}

export async function snapshotDeployVersion(
  workspace: Workspace,
  signal: AbortSignal
): Promise<z.infer<typeof deployVersionOutput>> {
  workspace.verify()
  if (await validRepository(workspace.root)) {
    const status = await readStatus(workspace.root, workspace.sanitize)
    if (status.head) {
      const dirty = status.entries.length > 0 || status.conflict || status.blockedIndex
      if (!dirty) return { version: `git:${status.head}`, source: 'git', dirty: false }
      const dirtyHash = createHash('sha256')
        .update(status.head + '\n' + status.revision)
        .digest('hex')
        .slice(0, 12)
      return { version: `git:${status.head}+dirty:${dirtyHash}`, source: 'git', dirty: true }
    }
  }
  const treeHash = await hashProjectTree(workspace.root, signal)
  return { version: `tree:${treeHash}`, source: 'tree', dirty: false }
}

async function runHealthCheck(url: string, signal: AbortSignal): Promise<{ ok: boolean; status: number | null }> {
  try {
    const res = await fetch(url, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(10000)])
    })
    await res.body?.cancel().catch(() => {})
    return { ok: res.ok, status: res.status }
  } catch {
    return { ok: false, status: null }
  }
}

export async function executeDeploy(
  workspace: Workspace,
  target: DeployTarget,
  expectedVersion: string,
  signal: AbortSignal
): Promise<z.infer<typeof deployOutput>> {
  const started = Date.now()
  const current = await snapshotDeployVersion(workspace, signal)
  if (current.version !== expectedVersion) {
    throw new StudioError('VERSION_CONFLICT')
  }

  if (target.kind === 'webhook') {
    const budget = AbortSignal.any([signal, AbortSignal.timeout(target.timeoutMs)])
    const headers = new Headers({ 'content-type': 'application/json', accept: 'application/json, text/plain' })
    for (const [k, v] of Object.entries(target.headers)) {
      if (/^(host|content-length|transfer-encoding)$/i.test(k)) continue
      headers.set(k, v)
    }
    const response = await fetch(target.url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        projectId: workspace.projectId,
        target: target.name,
        version: current.version,
        triggeredAt: new Date().toISOString()
      }),
      redirect: 'manual',
      signal: budget
    }).catch(error => {
      signal.throwIfAborted()
      throw new StudioError((error as Error)?.name === 'TimeoutError' ? 'TOOL_TIMEOUT' : 'TOOL_ERROR')
    })
    const text = await response.text().catch(() => '')
    const truncated = text.length > maxOutputChars
    if (!response.ok) {
      return {
        target: target.name,
        kind: 'webhook',
        version: current.version,
        stage: 'failed',
        stages: { triggered: false, completed: false, healthy: target.healthCheckUrl ? false : null },
        passed: false,
        status: response.status,
        healthStatus: null,
        output: text.slice(0, maxOutputChars),
        truncated,
        durationMs: Math.max(0, Date.now() - started)
      }
    }
    const health = target.healthCheckUrl ? await runHealthCheck(target.healthCheckUrl, signal) : null
    // Webhook 2xx only confirms trigger acceptance, never completion of remote build/rollout.
    return {
      target: target.name,
      kind: 'webhook',
      version: current.version,
      stage: health?.ok ? 'healthy' : 'triggered',
      stages: {
        triggered: true,
        completed: false,
        healthy: health ? health.ok : null
      },
      passed: health ? health.ok : true,
      status: response.status,
      healthStatus: health?.status ?? null,
      output: text.slice(0, maxOutputChars),
      truncated,
      durationMs: Math.max(0, Date.now() - started)
    }
  }

  const commandPath = await realpath(target.command).catch(() => { throw new StudioError('TOOL_FORBIDDEN') })
  if (await realpath(workspace.root) !== workspace.root || shellBin.test(basename(commandPath))) {
    throw new StudioError('TOOL_FORBIDDEN')
  }
  const cmdResult = await new Promise<{ code: number | null; output: string; truncated: boolean }>((resolve, reject) => {
    const child = spawn(commandPath, target.args, {
      cwd: workspace.root,
      shell: false,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        PATH: [dirname(commandPath), dirname(process.execPath), '/usr/local/bin', '/opt/homebrew/bin', '/usr/bin', '/bin'].join(':'),
        CI: 'true',
        STUDIO_DEPLOY_VERSION: current.version
      }
    })
    let output = ''
    let truncated = false
    const append = (chunk: string) => {
      const next = output + chunk
      if (next.length > maxOutputChars) truncated = true
      output = next.slice(-maxOutputChars)
    }
    child.stdout?.setEncoding('utf8').on('data', append)
    child.stderr?.setEncoding('utf8').on('data', append)

    const kill = () => {
      if (!child.pid) return
      try {
        if (process.platform === 'win32') child.kill('SIGKILL')
        else process.kill(-child.pid, 'SIGKILL')
      } catch { /* exited */ }
    }
    const onAbort = () => kill()
    signal.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(kill, target.timeoutMs)
    child.once('error', error => {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      reject(error)
    })
    child.once('close', code => {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      resolve({ code, output, truncated })
    })
  })

  const completed = cmdResult.code === 0 && !signal.aborted
  if (!completed) {
    return {
      target: target.name,
      kind: 'command',
      version: current.version,
      stage: 'failed',
      stages: { triggered: true, completed: false, healthy: target.healthCheckUrl ? false : null },
      passed: false,
      status: cmdResult.code,
      healthStatus: null,
      output: cmdResult.output,
      truncated: cmdResult.truncated,
      durationMs: Math.max(0, Date.now() - started)
    }
  }
  const health = target.healthCheckUrl ? await runHealthCheck(target.healthCheckUrl, signal) : null
  return {
    target: target.name,
    kind: 'command',
    version: current.version,
    stage: health?.ok ? 'healthy' : 'completed',
    stages: {
      triggered: true,
      completed: true,
      healthy: health ? health.ok : null
    },
    passed: health ? health.ok : true,
    status: cmdResult.code,
    healthStatus: health?.status ?? null,
    output: cmdResult.output,
    truncated: cmdResult.truncated,
    durationMs: Math.max(0, Date.now() - started)
  }
}

import { spawn } from 'node:child_process'
import { realpath } from 'node:fs/promises'
import { basename, dirname } from 'node:path'
import { z } from 'zod'
import type { RuntimeConfig } from '@studio/config'
import { StudioError } from '@studio/shared'
import type { Workspace } from './edits'

export type DeployTarget = RuntimeConfig['deployTargets'][number]

export const deployOutput = z.strictObject({
  target: z.string(),
  kind: z.enum(['webhook', 'command']),
  passed: z.boolean(),
  status: z.int().nullable(),
  output: z.string(),
  truncated: z.boolean(),
  durationMs: z.int().nonnegative()
})

const shellBin = /^(?:sh|zsh|bash|ksh|csh|fish|dash|tcsh|cmd|powershell|pwsh|env)(?:\.exe)?$/i
const maxOutputChars = 8000

export async function executeDeploy(
  workspace: Workspace,
  target: DeployTarget,
  signal: AbortSignal
) {
  const started = Date.now()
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
      body: JSON.stringify({ projectId: workspace.projectId, target: target.name, triggeredAt: new Date().toISOString() }),
      redirect: 'manual',
      signal: budget
    }).catch(error => {
      signal.throwIfAborted()
      throw new StudioError((error as Error)?.name === 'TimeoutError' ? 'TOOL_TIMEOUT' : 'TOOL_ERROR')
    })
    const text = await response.text().catch(() => '')
    const truncated = text.length > maxOutputChars
    return {
      target: target.name,
      kind: 'webhook' as const,
      passed: response.ok,
      status: response.status,
      output: text.slice(0, maxOutputChars),
      truncated,
      durationMs: Math.max(0, Date.now() - started)
    }
  }

  const commandPath = await realpath(target.command).catch(() => { throw new StudioError('TOOL_FORBIDDEN') })
  if (await realpath(workspace.root) !== workspace.root || shellBin.test(basename(commandPath))) {
    throw new StudioError('TOOL_FORBIDDEN')
  }
  return new Promise<z.infer<typeof deployOutput>>((resolve, reject) => {
    const child = spawn(commandPath, target.args, {
      cwd: workspace.root,
      shell: false,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        PATH: [dirname(commandPath), dirname(process.execPath), '/usr/local/bin', '/opt/homebrew/bin', '/usr/bin', '/bin'].join(':'),
        CI: 'true'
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
      resolve({
        target: target.name,
        kind: 'command',
        passed: code === 0 && !signal.aborted,
        status: code,
        output,
        truncated,
        durationMs: Math.max(0, Date.now() - started)
      })
    })
  })
}

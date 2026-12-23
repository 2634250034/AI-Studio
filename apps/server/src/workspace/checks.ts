import { spawn } from 'node:child_process'
import { realpathSync } from 'node:fs'
import type { RuntimeConfig } from '@studio/config'
import { StudioError } from '@studio/shared'
import type { Workspace } from './edits'

type Command = RuntimeConfig['checkCommands'][number]

// Run exactly the configured executable and arguments. No model-supplied flags,
// shell, inherited credentials or raw build logs are sent to the provider.
export function runCheck(workspace: Workspace, command: Command, signal: AbortSignal) {
  signal.throwIfAborted()
  workspace.verify()
  if (realpathSync(workspace.root) !== workspace.root) throw new StudioError('FILE_FORBIDDEN')
  return new Promise<{ passed: boolean; exitCode: number | null }>((resolve, reject) => {
    const group = process.platform !== 'win32'
    const child = spawn(command.command, command.args, {
      cwd: workspace.root, env: { PATH: process.env.PATH, CI: '1' }, shell: false,
      detached: group, stdio: 'ignore'
    })
    function cleanup() {
      signal.removeEventListener('abort', stop)
      clearTimeout(timer)
    }
    function stop() {
      cleanup()
      try {
        if (group && child.pid) process.kill(-child.pid, 'SIGKILL')
        else child.kill('SIGKILL')
      } catch { /* already exited */ }
      reject(new StudioError('TOOL_TIMEOUT'))
    }
    const timer = setTimeout(stop, command.timeoutMs)
    signal.addEventListener('abort', stop, { once: true })
    child.once('error', () => { cleanup(); reject(new StudioError('CHECK_FAILED')) })
    child.once('exit', exitCode => { cleanup(); resolve({ passed: exitCode === 0, exitCode }) })
  })
}

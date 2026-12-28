import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import type { RuntimeConfig } from '@studio/config'

const exec = promisify(execFile)
export const seatbeltLauncher = '/usr/bin/sandbox-exec'
export const seatbeltSupported = process.platform === 'darwin' && existsSync(seatbeltLauncher)

export type SandboxBackend = 'seatbelt' | 'docker' | 'unavailable'

export function findBinary(name: string): string | null {
  const dirs = [
    ...(process.env.PATH?.split(':') ?? []),
    '/usr/local/bin',
    '/opt/homebrew/bin',
    '/usr/bin',
    '/bin'
  ]
  for (const dir of dirs) {
    if (!dir.startsWith('/')) continue
    const candidate = join(dir, name)
    if (existsSync(candidate)) return candidate
  }
  return null
}

export function detectSandboxBackend(
  preference: RuntimeConfig['terminal']['backend'],
  hasSeatbelt = seatbeltSupported,
  hasDocker = !!findBinary('docker')
): SandboxBackend {
  if (preference === 'seatbelt') return hasSeatbelt ? 'seatbelt' : 'unavailable'
  if (preference === 'docker') return hasDocker ? 'docker' : 'unavailable'
  if (hasSeatbelt) return 'seatbelt'
  if (hasDocker) return 'docker'
  return 'unavailable'
}

export function buildDockerArgs(
  config: Pick<RuntimeConfig['terminal'], 'dockerImage' | 'dockerNetwork'>,
  root: string,
  command: string,
  containerName: string
): string[] {
  return [
    'run', '--rm',
    '--name', containerName,
    '--init',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    '--pids-limit=256',
    '--memory=2g',
    '--cpus=2',
    '--network=' + config.dockerNetwork,
    '--user=1000:1000',
    '-w', '/workspace',
    '-v', root + ':/workspace:rw',
    '-e', 'CI=true',
    '-e', 'HOME=/tmp',
    config.dockerImage,
    '/bin/sh', '-c', command
  ]
}

export const envInfoOutput = z.strictObject({
  backend: z.enum(['seatbelt', 'docker', 'unavailable']),
  available: z.boolean(),
  localSqliteAndEnvLocal: z.boolean(),
  allowedRegistries: z.array(z.string()),
  toolchains: z.array(z.strictObject({
    name: z.string(),
    available: z.boolean(),
    version: z.string().nullable()
  }))
})

async function probeVersion(name: string, binary: string | null, args: string[], signal: AbortSignal) {
  if (!binary) return { name, available: false, version: null }
  try {
    const { stdout, stderr } = await exec(binary, args, {
      timeout: 2500,
      maxBuffer: 8192,
      signal,
      env: { PATH: '/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin' }
    })
    const line = (stdout || stderr).trim().split('\n')[0]?.slice(0, 80) ?? ''
    return { name, available: true, version: line || null }
  } catch {
    return { name, available: false, version: null }
  }
}

export async function collectEnvInfo(
  backend: SandboxBackend,
  allowedRegistries: readonly string[],
  signal: AbortSignal
) {
  const candidates: Array<[string, string | null, string[]]> = [
    ['node', process.execPath, ['--version']],
    ['npm', findBinary('npm'), ['--version']],
    ['pnpm', findBinary('pnpm'), ['--version']],
    ['python3', findBinary('python3'), ['--version']],
    ['go', findBinary('go'), ['version']],
    ['git', findBinary('git'), ['--version']],
    ['docker', findBinary('docker'), ['--version']]
  ]
  const toolchains = await Promise.all(
    candidates.map(([name, bin, args]) => probeVersion(name, bin, args, signal))
  )
  return {
    backend,
    available: backend !== 'unavailable',
    localSqliteAndEnvLocal: backend !== 'unavailable',
    allowedRegistries: [...allowedRegistries],
    toolchains
  }
}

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
  networkMode: z.enum(['proxy', 'bridge', 'none', 'unavailable']),
  registryProxyActive: z.boolean(),
  probeSource: z.enum(['host', 'container', 'none']),
  localSqliteAndEnvLocal: z.boolean(),
  allowedRegistries: z.array(z.string()),
  notes: z.array(z.string()),
  toolchains: z.array(z.strictObject({
    name: z.string(),
    available: z.boolean(),
    version: z.string().nullable()
  }))
})

const containerProbeNames = ['node', 'npm', 'pnpm', 'python3', 'go', 'git'] as const
const containerProbeScript = [
  'for t in node npm pnpm python3 go git; do',
  '  if command -v "$t" >/dev/null 2>&1; then',
  '    if [ "$t" = "go" ]; then v=$("$t" version 2>&1 | head -n1); else v=$("$t" --version 2>&1 | head -n1); fi',
  '    printf "%s\\t1\\t%s\\n" "$t" "$v"',
  '  else',
  '    printf "%s\\t0\\t\\n" "$t"',
  '  fi',
  'done'
].join('\n')

export function parseContainerToolchainOutput(stdout: string) {
  const byName = new Map<string, { available: boolean; version: string | null }>()
  for (const line of stdout.split('\n')) {
    const [name, flag, ...rest] = line.split('\t')
    if (!name || !flag) continue
    const version = rest.join('\t').trim().slice(0, 80)
    byName.set(name.trim(), { available: flag === '1', version: version || null })
  }
  return containerProbeNames.map(name => ({
    name,
    available: byName.get(name)?.available ?? false,
    version: byName.get(name)?.version ?? null
  }))
}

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
  signal: AbortSignal,
  dockerOptions?: { dockerImage: string; dockerNetwork: 'none' | 'bridge' }
): Promise<z.infer<typeof envInfoOutput>> {
  if (backend === 'unavailable') {
    return {
      backend,
      available: false,
      networkMode: 'unavailable',
      registryProxyActive: false,
      probeSource: 'none',
      localSqliteAndEnvLocal: false,
      allowedRegistries: [...allowedRegistries],
      notes: ['当前未检测到可用沙箱后端（macOS Seatbelt 或 Docker），终端执行已禁用。'],
      toolchains: []
    }
  }

  if (backend === 'docker') {
    const dockerNetwork = dockerOptions?.dockerNetwork ?? 'bridge'
    const dockerImage = dockerOptions?.dockerImage ?? 'node:22-bookworm'
    const dockerBin = findBinary('docker')
    const notes = [
      `Docker 当前使用 ${dockerNetwork} 网络，未接入 Seatbelt 白名单包源代理。`,
      '工具链版本来自容器镜像而非宿主机；对外放开前请验证网络限制、挂载权限与预览连通性。'
    ]
    if (!dockerBin) {
      return {
        backend,
        available: false,
        networkMode: dockerNetwork,
        registryProxyActive: false,
        probeSource: 'none',
        localSqliteAndEnvLocal: false,
        allowedRegistries: [],
        notes: ['未找到 docker 可执行文件，无法探测容器工具链。', ...notes],
        toolchains: []
      }
    }
    try {
      const { stdout } = await exec(dockerBin, [
        'run', '--rm',
        '--cap-drop=ALL',
        '--security-opt=no-new-privileges',
        '--network=none',
        '--user=1000:1000',
        dockerImage,
        '/bin/sh', '-c', containerProbeScript
      ], { timeout: 6000, maxBuffer: 16384, signal })
      return {
        backend,
        available: true,
        networkMode: dockerNetwork,
        registryProxyActive: false,
        probeSource: 'container',
        localSqliteAndEnvLocal: true,
        allowedRegistries: [],
        notes,
        toolchains: parseContainerToolchainOutput(stdout)
      }
    } catch {
      return {
        backend,
        available: false,
        networkMode: dockerNetwork,
        registryProxyActive: false,
        probeSource: 'container',
        localSqliteAndEnvLocal: false,
        allowedRegistries: [],
        notes: [`无法在镜像 ${dockerImage} 内完成探测（请检查 Docker 守护进程与镜像是否已拉取）。`, ...notes],
        toolchains: []
      }
    }
  }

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
    available: true,
    networkMode: 'proxy',
    registryProxyActive: true,
    probeSource: 'host',
    localSqliteAndEnvLocal: true,
    allowedRegistries: [...allowedRegistries],
    notes: [],
    toolchains
  }
}

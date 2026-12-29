import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { parseConfig } from '@studio/config'
import { openDatabase } from '@studio/database'
import { buildDockerArgs, collectEnvInfo, detectSandboxBackend, parseContainerToolchainOutput, seatbeltSupported } from '../src/workspace/sandbox'
import { createTerminals, registryProxy, resolveRegistryTarget } from '../src/workspace/terminal'

it('validates terminal sandbox backend, docker image, and registry allowlist config', () => {
  const cfg = parseConfig({
    protocol: 'openai', API_KEY: 'mock', API_URL: 'https://mock.invalid', models: { main: 'test' },
    terminal: {
      enabled: true,
      backend: 'docker',
      dockerImage: 'python:3.12-slim',
      dockerNetwork: 'none',
      allowedRegistries: ['registry.npmjs.org', 'pypi.org']
    }
  })
  expect(cfg.terminal.backend).toBe('docker')
  expect(cfg.terminal.dockerImage).toBe('python:3.12-slim')
  expect(cfg.terminal.dockerNetwork).toBe('none')
  expect(cfg.terminal.allowedRegistries).toEqual(['registry.npmjs.org', 'pypi.org'])

  expect(() => parseConfig({
    protocol: 'openai', API_KEY: 'mock', API_URL: 'https://mock.invalid', models: { main: 'test' },
    terminal: { dockerImage: 'bad image; rm -rf /' }
  })).toThrow()
  expect(() => parseConfig({
    protocol: 'openai', API_KEY: 'mock', API_URL: 'https://mock.invalid', models: { main: 'test' },
    terminal: { allowedRegistries: ['https://registry.npmjs.org'] }
  })).toThrow()
})

it('detects sandbox backends without silently falling back when docker is explicitly requested', () => {
  expect(detectSandboxBackend('docker', true, false)).toBe('unavailable')
  expect(detectSandboxBackend('docker', true, true)).toBe('docker')
  expect(detectSandboxBackend('seatbelt', false, true)).toBe('unavailable')
  expect(detectSandboxBackend('auto', true, false)).toBe('seatbelt')
  expect(detectSandboxBackend('auto', false, true)).toBe('docker')
  expect(detectSandboxBackend('auto', false, false)).toBe('unavailable')
})

it('builds hardened docker arguments with no privileged mode or host secret mounts', () => {
  const args = buildDockerArgs(
    { dockerImage: 'node:22-bookworm', dockerNetwork: 'bridge' },
    '/srv/projects/demo',
    'npm test',
    'studio-demo123'
  )
  expect(args).toContain('--rm')
  expect(args).toContain('--cap-drop=ALL')
  expect(args).toContain('--security-opt=no-new-privileges')
  expect(args).toContain('--user=1000:1000')
  expect(args).toContain('/srv/projects/demo:/workspace:rw')
  expect(args).not.toContain('--privileged')
  expect(args).not.toContain('--network=host')
  expect(args.join(' ')).not.toContain('config.json')
  expect(args.join(' ')).not.toContain('studio.sqlite')
})

it('routes only allowlisted registries over GET/HEAD and blocks arbitrary hosts or POST', async () => {
  const allow = new Set(['registry.npmjs.org', 'pypi.org', 'proxy.golang.org'])
  expect(resolveRegistryTarget('/pypi.org/simple/flask/', allow)).toEqual({
    hostname: 'pypi.org',
    path: '/simple/flask/'
  })
  expect(resolveRegistryTarget('/proxy.golang.org/golang.org/x/text/@v/list', allow)).toEqual({
    hostname: 'proxy.golang.org',
    path: '/golang.org/x/text/@v/list'
  })
  expect(resolveRegistryTarget('/lodash', allow)).toEqual({
    hostname: 'registry.npmjs.org',
    path: '/lodash'
  })
  expect(resolveRegistryTarget('/evil.example/secret', new Set(['pypi.org']))).toBeNull()
  expect(resolveRegistryTarget('//evil.example/path', allow)).toBeNull()

  const proxy = await registryProxy(['pypi.org'])
  try {
    const blockedHost = await fetch(`http://127.0.0.1:${proxy.port}/evil.example/secret`)
    expect(blockedHost.status).toBe(403)
    const blockedPost = await fetch(`http://127.0.0.1:${proxy.port}/pypi.org/simple/`, { method: 'POST' })
    expect(blockedPost.status).toBe(403)
  } finally {
    proxy.close()
  }
})

it('collects accurate backend capability metadata and parses container toolchain output', async () => {
  const info = await collectEnvInfo('seatbelt', ['registry.npmjs.org', 'pypi.org'], AbortSignal.timeout(8000))
  expect(info.backend).toBe('seatbelt')
  expect(info.available).toBe(true)
  expect(info.networkMode).toBe('proxy')
  expect(info.registryProxyActive).toBe(true)
  expect(info.probeSource).toBe('host')
  expect(info.toolchains.find(t => t.name === 'node')?.available).toBe(true)

  const unavailable = await collectEnvInfo('unavailable', ['registry.npmjs.org'], AbortSignal.timeout(5000))
  expect(unavailable.available).toBe(false)
  expect(unavailable.networkMode).toBe('unavailable')
  expect(unavailable.registryProxyActive).toBe(false)
  expect(unavailable.probeSource).toBe('none')
  expect(unavailable.toolchains).toEqual([])

  const parsed = parseContainerToolchainOutput([
    'node\t1\tv22.14.0',
    'npm\t1\t10.9.2',
    'pnpm\t0\t',
    'python3\t1\tPython 3.11.9',
    'go\t0\t',
    'git\t1\tgit version 2.39.5'
  ].join('\n'))
  expect(parsed.find(t => t.name === 'node')).toEqual({ name: 'node', available: true, version: 'v22.14.0' })
  expect(parsed.find(t => t.name === 'pnpm')).toEqual({ name: 'pnpm', available: false, version: null })
  expect(parsed.find(t => t.name === 'go')?.available).toBe(false)

  // On environments without Docker, probing docker reports unavailable rather than leaking host versions
  const dockerInfo = await collectEnvInfo('docker', ['registry.npmjs.org'], AbortSignal.timeout(8000), {
    dockerImage: 'node:22-bookworm',
    dockerNetwork: 'bridge'
  })
  expect(dockerInfo.backend).toBe('docker')
  expect(dockerInfo.networkMode).toBe('bridge')
  expect(dockerInfo.registryProxyActive).toBe(false)
  expect(dockerInfo.notes.length).toBeGreaterThan(0)
  expect(dockerInfo.allowedRegistries).toEqual([])
})

it.skipIf(!seatbeltSupported)('seatbelt allows python3 and go toolchains while keeping host secrets denied', async () => {
  const host = realpathSync(mkdtempSync(join(tmpdir(), 'studio-sb-host-')))
  const projectRoot = realpathSync(mkdtempSync(join(tmpdir(), 'studio-sb-proj-')))
  mkdirSync(join(host, 'data'), { recursive: true })
  writeFileSync(join(host, 'config.json'), '{"key":"HOST_SECRET"}')
  writeFileSync(join(host, 'data/studio.sqlite'), 'HOST_DB')
  writeFileSync(join(projectRoot, '.env'), 'PROJ_ENV_SECRET=1')

  const store = openDatabase(':memory:', { details: true, sanitize: v => v })
  const terminals = createTerminals({
    enabled: true,
    backend: 'seatbelt',
    dockerImage: 'node:22-bookworm',
    dockerNetwork: 'bridge',
    allowedRegistries: ['registry.npmjs.org', 'pypi.org', 'files.pythonhosted.org', 'proxy.golang.org'],
    timeoutMs: 10000,
    backgroundMs: 10000,
    maxOutputChars: 8000,
    maxProcesses: 2
  }, join(host, 'data/studio.sqlite'))
  try {
    const project = store.addProject('MultiLang', projectRoot, {
      executionMode: 'auto', defaultBotId: null, initializeGit: false, protectLargeFiles: true, trusted: false, baselineBranch: null
    })
    const conversationId = store.createConversation('backend', { mode: 'project', projectId: project.id })
    const ws = { root: projectRoot, store, projectId: project.id, conversationId, sanitize: <T,>(v: T) => v, verify() {} }

    const run = await terminals.run(ws, {
      background: false,
      command: 'python3 --version && go version && echo "PIP=$PIP_INDEX_URL" && echo "GO=$GOPROXY"'
    }, crypto.randomUUID(), AbortSignal.timeout(8000))
    expect(run.passed, JSON.stringify(run)).toBe(true)
    expect(run.stdout).toMatch(/Python 3/i)
    expect(run.stdout).toContain('go version')
    expect(run.stdout).toContain('/pypi.org/simple/')
    expect(run.stdout).toContain('/proxy.golang.org')

    for (const secretPath of [join(host, 'config.json'), join(host, 'data/studio.sqlite'), join(projectRoot, '.env')]) {
      const denied = await terminals.run(ws, {
        background: false,
        command: `cat "${secretPath}"`
      }, crypto.randomUUID(), AbortSignal.timeout(8000))
      expect(denied.passed).toBe(false)
      expect(denied.stdout).not.toContain('SECRET')
    }
  } finally {
    terminals.close()
    store.close()
    rmSync(host, { recursive: true, force: true })
    rmSync(projectRoot, { recursive: true, force: true })
  }
})

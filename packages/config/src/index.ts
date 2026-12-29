import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ConfigSchema, type ConfigLoader, type RuntimeConfig } from './schema'

export { ConfigSchema, type RuntimeConfig, type ConfigLoader }

export class ConfigError extends Error {
  constructor(readonly code: string, readonly fields: string[] = []) {
    super([code, ...fields].join(' · '))
  }
}

function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child)
    Object.freeze(value)
  }
  return value
}

const fields = new Set([
  'githubApp', 'appId', 'installationId', 'privateKeyPath', 'projects', 'repository', 'baseBranch',
  'personalOnly', 'modelAuth', 'google', 'projectId', 'modelCenter', 'providers', 'defaultModel', 'members', 'modelId', 'providerId',
  'terminal', 'backend', 'dockerImage', 'dockerNetwork', 'allowedRegistries', 'backgroundMs', 'maxOutputChars', 'maxProcesses', 'projectReviewDefault', 'checkCommands', 'deployTargets', 'kind', 'previewCommands', 'command', 'args', 'auth', 'publicOrigin', 'admin', 'username', 'passwordHash', 'wecom', 'dingtalk', 'feishu', 'corpId', 'agentId', 'secret', 'clientId', 'clientSecret',
  'protocol', 'API_URL', 'API_KEY', 'models', 'main', 'light', 'judge', 'compressor',
  'agent', 'maxSteps', 'timeoutMs', 'trace', 'enabled', 'logLevel', 'context',
  'compressionThresholdTokens', 'compressionThresholdRatio', 'maxInputTokens', 'maxOutputTokens', 'windowTokens', 'outputReserveTokens',
  'pricingUsdPerMillion', 'tools', 'mcpServers', 'modelOptions', 'reviewDefault',
  'quota', 'monthlyTokens', 'provider', 'efforts'
])

export function parseConfig(raw: unknown): RuntimeConfig {
  const result = ConfigSchema.safeParse(raw)
  if (!result.success) {
    const errors = result.error.issues.map(issue => {
      if (issue.code === 'unrecognized_keys') return '存在不支持的字段'
      const path = issue.path.filter(p => fields.has(String(p))).join('.')
      if (path === 'models') return 'models.main'
      return path || 'config.json'
    })
    throw new ConfigError('CONFIG_INVALID', [...new Set(errors)])
  }
  return freeze(result.data)
}

export const loader: ConfigLoader = {
  async load(root) {
    let text: string
    try {
      text = await readFile(join(root, 'config.json'), 'utf8')
    } catch (error) {
      const missing = (error as NodeJS.ErrnoException).code === 'ENOENT'
      throw new ConfigError(missing ? 'CONFIG_MISSING' : 'CONFIG_UNREADABLE')
    }
    let raw: unknown
    try {
      raw = JSON.parse(text)
    } catch {
      throw new ConfigError('CONFIG_INVALID_JSON')
    }
    return parseConfig(raw)
  }
}

export function contextBudget(
  context: RuntimeConfig['context'],
  model: { windowTokens: number; maxInputTokens?: number }
) {
  const inputBudget = Math.min(model.windowTokens - context.outputReserveTokens, model.maxInputTokens ?? Infinity)
  const compressionAt = Math.max(1, Math.floor(inputBudget * context.compressionThresholdRatio))
  return { inputBudget, compressionAt }
}

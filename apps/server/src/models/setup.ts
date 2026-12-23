import { parseConfig } from '@studio/config'
import { z } from 'zod'
import { hashPassword } from '../auth/password'
import { readPrivateConfig, writePrivateConfig } from './persist'

const options = z.looseObject({
  personalOnly: z.boolean().optional(),
  protocol: z.string().optional(), API_URL: z.string().optional(), API_KEY: z.string().optional(),
  models: z.looseObject({ main: z.string().optional() }).optional(),
  auth: z.looseObject({ publicOrigin: z.string().optional(), admin: z.unknown().optional() }).optional()
})

export async function setupStudio(root: string, ask: (label: string) => Promise<string>, personalOnly = false) {
  const original = await readPrivateConfig(root)
  const raw = options.parse(JSON.parse(original ?? '{}'))
  const models = raw.models ?? {}
  const auth = raw.auth ?? {}
  if ((raw.personalOnly || (raw.protocol && raw.API_URL && raw.API_KEY && models.main)) && auth.publicOrigin && auth.admin) {
    parseConfig(raw)
    return false
  }
  if (personalOnly && !raw.personalOnly) {
    if (models.main || raw.modelOptions || raw.modelCenter) throw new Error('EXISTING_PROVIDER')
    raw.personalOnly = true
  }
  if (!raw.personalOnly) {
    raw.protocol ||= (await ask('模型协议（openai 或 anthropic）')).trim()
    raw.API_URL ||= (await ask('系统模型请求地址')).trim()
    raw.API_KEY ||= (await ask('系统模型 API Key')).trim()
    models.main ||= (await ask('主模型 ID')).trim()
    raw.models = models
  }
  auth.publicOrigin ||= (await ask('平台访问地址（回车使用 http://127.0.0.1:8787）')).trim() || 'http://127.0.0.1:8787'
  if (!auth.admin) {
    const username = (await ask('管理员账号')).trim()
    const password = await ask('管理员密码（12 至 256 个字符）')
    if (password !== await ask('再次输入管理员密码')) throw new Error('PASSWORD_MISMATCH')
    auth.admin = { username, passwordHash: await hashPassword(password) }
  }
  await writePrivateConfig(root, original, { ...raw, auth })
  return true
}

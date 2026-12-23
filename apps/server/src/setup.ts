import { createInterface } from 'node:readline/promises'
import { Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { ConfigError } from '@studio/config'
import { setupStudio } from './models/setup'

if (!process.stdin.isTTY) {
  console.error('请在本机交互式终端运行初始化。')
  process.exitCode = 1
} else {
  const hidden = new Writable({ write(_chunk, _encoding, done) { done() } })
  const reader = createInterface({ input: process.stdin, output: hidden, terminal: true })
  const stop = new AbortController()
  reader.on('SIGINT', () => stop.abort())
  reader.on('close', () => stop.abort())
  try {
    console.log('只补齐缺失的连接和管理员信息。所有输入均不回显，按 Ctrl+C 取消。')
    const saved = await setupStudio(fileURLToPath(new URL('../../../', import.meta.url)), async label => {
      process.stderr.write(label + '  ')
      const answer = await reader.question('', { signal: stop.signal })
      process.stderr.write('\n')
      return answer
    }, process.argv.includes('--personal'))
    console.log(saved ? '配置已保存，可以运行 pnpm start。' : '已有初始化信息，未修改配置。')
  } catch (error) {
    const reason = error instanceof Error && error.message === 'EXISTING_PROVIDER'
      ? '检测到原有系统连接，已保留。请用 pnpm setup:studio 补齐配置。'
      : error instanceof ConfigError ? error.fields.join('、') : ''
    console.error('初始化未完成，请检查输入、密码长度和配置文件。' + reason)
    process.exitCode = 1
  } finally { reader.close() }
}

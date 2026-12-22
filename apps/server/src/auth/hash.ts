import { createInterface } from 'node:readline/promises'
import { Writable } from 'node:stream'
import { hashPassword } from './password'

const hidden = new Writable({ write(_chunk, _encoding, done) { done() } })
const reader = createInterface({ input: process.stdin, output: hidden, terminal: !!process.stdin.isTTY })
const abort = new AbortController()
reader.on('SIGINT', () => abort.abort())
reader.on('close', () => abort.abort())
try {
  if (process.stdin.isTTY) process.stderr.write('输入管理员密码（12 至 256 个字符，不回显）\n')
  const password = await reader.question('', { signal: abort.signal })
  if (process.stdin.isTTY) {
    process.stderr.write('再次输入管理员密码\n')
    if (password !== await reader.question('', { signal: abort.signal })) throw new Error('PASSWORD_MISMATCH')
  }
  console.log(await hashPassword(password))
} catch {
  console.error('未生成哈希，请确认两次密码一致且长度为 12 至 256 个字符。')
  process.exitCode = 1
} finally {
  reader.close()
}

import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { loader } from '@studio/config'
import { setupStudio } from '../src/models/setup'
import { verifyPassword } from '../src/auth/password'

it('initializes missing fields locally, preserves the original connection and never overwrites an existing admin', async () => {
  const root = await mkdtemp(join(tmpdir(), 'studio-initialize-'))
  const file = join(root, 'config.json')
  const initial = { protocol: 'openai', API_URL: 'https://mock.invalid', API_KEY: 'test-only-key', models: { light: 'small' } }
  const password = 'test-only-password'
  const ask = (...values: string[]) => async () => {
    if (!values.length) throw new Error('unexpected question')
    return values.shift()!
  }
  try {
    await writeFile(file, JSON.stringify(initial))
    await expect(setupStudio(root, ask('main', '', 'admin', password, 'different'))).rejects.toThrow('PASSWORD_MISMATCH')
    expect(await readFile(file, 'utf8')).toBe(JSON.stringify(initial))
    expect(await setupStudio(root, ask('main', '', 'admin', password, password))).toBe(true)
    const cfg = await loader.load(root)
    expect(cfg).toMatchObject({ ...initial, models: { main: 'main', light: 'small' } })
    expect(await verifyPassword(password, cfg.auth!.admin.passwordHash)).toBe(true)
    expect(await readFile(file, 'utf8')).not.toContain(password)
    expect(await setupStudio(root, ask())).toBe(false)
  } finally { await rm(root, { recursive: true, force: true }) }
})

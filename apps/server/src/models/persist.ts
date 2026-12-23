import { randomUUID } from 'node:crypto'
import { link, lstat, open, readFile, rename, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { parseConfig, type RuntimeConfig } from '@studio/config'
import { StudioError } from '@studio/shared'

export async function readPrivateConfig(root: string): Promise<string | null> {
  const path = join(root, 'config.json')
  try {
    if (!(await lstat(path)).isFile()) throw new StudioError('CONFIG_WRITE_FAILED')
    return await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

export async function writePrivateConfig(root: string, original: string | null, raw: unknown) {
  const text = JSON.stringify(raw, null, 2) + '\n'
  parseConfig(JSON.parse(text))
  const path = join(root, 'config.json')
  const temporary = path + '.' + randomUUID()
  const file = await open(temporary, 'wx', 0o600)
  try {
    try {
      await file.writeFile(text)
      await file.sync()
    } finally { await file.close() }
    if (await readPrivateConfig(root) !== original) throw new StudioError('VERSION_CONFLICT')
    if (original === null) await link(temporary, path)
    else await rename(temporary, path)
  } finally { await unlink(temporary).catch(() => {}) }
}

export async function persistCenter(root: string, current: RuntimeConfig, next: RuntimeConfig) {
  try {
    const original = await readPrivateConfig(root)
    if (original === null) throw new StudioError('CONFIG_WRITE_FAILED')
    const raw = JSON.parse(original)
    if (!isDeepStrictEqual(parseConfig(raw), current)) throw new StudioError('VERSION_CONFLICT')
    await writePrivateConfig(root, original, { ...raw, modelCenter: next.modelCenter })
  } catch (error) {
    if (error instanceof StudioError) throw error
    throw new StudioError('CONFIG_WRITE_FAILED')
  }
}

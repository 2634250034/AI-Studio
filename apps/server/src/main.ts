import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { ConfigError, loader } from '@studio/config'
import { StudioError } from '@studio/shared'
import { createConfiguredServer } from './index'

const root = fileURLToPath(new URL('../../../', import.meta.url))
try {
  const config = await loader.load(root)
  if (!config.auth) throw new ConfigError('CONFIG_INVALID', ['auth.admin', 'auth.publicOrigin'])
  const server = await createConfiguredServer({ config, configRoot: root, web: true, database: join(root, 'data/studio.sqlite') })
  try {
    await server.listen({ host: '127.0.0.1', port: 8787 })
    for (const signal of ['SIGTERM', 'SIGINT']) {
      process.once(signal, () => { void server.close() })
    }
  } catch (error) {
    await server.close()
    throw error
  }
} catch (error) {
  const code = (error as NodeJS.ErrnoException).code
  if (error instanceof ConfigError) console.error(error.message)
  else if (error instanceof StudioError) console.error(error.code)
  else if (code === 'SQLITE_BUSY') console.error('DATABASE_BUSY · 请检查是否已有服务在使用此数据库')
  else if (code === 'EADDRINUSE') console.error('PORT_BUSY · 8787')
  else console.error('SERVER_START_FAILED')
  process.exitCode = 1
}

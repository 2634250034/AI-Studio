import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { isAllowedPath } from '../src/repositories/files'
import { detectProjectPreviews } from '../src/runners/detect'

it('blocks root-level data/ while allowing nested public/data and src/data files', () => {
  expect(isAllowedPath('data/studio.sqlite')).toBe(false)
  expect(isAllowedPath('data')).toBe(false)
  expect(isAllowedPath('public/data/reference-rates.js')).toBe(true)
  expect(isAllowedPath('src/data/mock.ts')).toBe(true)
  expect(isAllowedPath('node_modules/pkg/index.js')).toBe(false)
  expect(isAllowedPath('public/node_modules/pkg/index.js')).toBe(false)
})

it('auto-detects package.json scripts, server.js, and static entries safely', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'studio-detect-')))
  try {
    writeFileSync(join(root, 'package.json'), JSON.stringify({
      scripts: { dev: 'vite', build: 'vite build', preview: 'vite preview', start: 'node server.js' }
    }))
    writeFileSync(join(root, 'server.js'), '// server')
    writeFileSync(join(root, 'index.html'), '<!doctype html>')
    mkdirSync(join(root, 'dist'), { recursive: true })
    writeFileSync(join(root, 'dist', 'index.html'), '<!doctype html>')
    mkdirSync(join(root, 'public'), { recursive: true })
    writeFileSync(join(root, 'public', 'index.html'), '<!doctype html>')

    const found = detectProjectPreviews(root)
    const names = found.map(item => item.name)
    expect(names).toContain('npm run dev')
    expect(names).toContain('npm run preview')
    expect(names).toContain('npm run start')
    expect(names).toContain('node server.js')
    expect(names).toContain('静态预览 (dist)')
    expect(names).toContain('静态预览 (根目录)')
    expect(names).toContain('静态预览 (public)')
    expect(found.find(item => item.name === 'npm run dev')?.args).toEqual(['run', 'dev', '--', '--host', '{host}', '--port', '{port}'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

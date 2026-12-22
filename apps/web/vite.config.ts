import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { fileURLToPath } from 'node:url'

export default defineConfig({
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    proxy: { '/api': { target: 'http://127.0.0.1:8787' } },
    fs: {
      allow: ['.', '../../node_modules', '../../packages/shared'].map(path =>
        fileURLToPath(new URL(path, import.meta.url))),
      deny: ['**/config.json', '**/.env*', '**/.git/**', '**/*.sqlite*']
    }
  },
  build: { sourcemap: false }
})

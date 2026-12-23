import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import process from 'node:process'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

const appRoot = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(appRoot, '..')
const backendTarget = process.env.APP_CALL_BACKEND_URL || 'http://127.0.0.1:8787'
const websocketTarget = backendTarget.replace(/^http/i, 'ws')
const webPort = Number(process.env.APP_CALL_WEB_PORT || 5180)

// The web client imports the dependency-free protocol module from /shared.
// Development proxies keep /api and /ws same-origin, matching production.
export default defineConfig({
  devtools: {
    apply: 'serve',
  },
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: webPort,
    strictPort: true,
    fs: {
      allow: [repoRoot],
    },
    proxy: {
      '/api': {
        target: backendTarget,
      },
      '/ws': {
        target: websocketTarget,
        ws: true,
      },
    },
  },
  preview: {
    host: '127.0.0.1',
    port: 4180,
    strictPort: true,
  },
  build: {
    target: 'es2022',
    sourcemap: false,
  },
})

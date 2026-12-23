import { spawn } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const appRoot = resolve(root, 'appCall')
const bun = process.env.BUN_PATH || (process.platform === 'win32' ? 'bun.exe' : 'bun')
const viteBin = resolve(appRoot, 'node_modules', 'vite', 'bin', 'vite.js')
const webPort = String(process.env.APP_CALL_WEB_PORT || 5180)
const backendPort = String(process.env.PORT || 8787)
const backendUrl = `http://127.0.0.1:${backendPort}`
const webUrl = `http://127.0.0.1:${webPort}`

console.log(`appCall: starting signaling on :${backendPort} and Vite on ${webUrl}`)
console.log(`Open ${webUrl}. Press Ctrl+C to stop both processes.\n`)

const backend = spawn(bun, ['--watch', 'backend/index.ts'], {
  cwd: root,
  stdio: 'inherit',
  env: { ...process.env, PORT: backendPort, STATIC_DIR: '' },
})
const web = spawn(process.execPath, [viteBin], {
  cwd: appRoot,
  stdio: 'inherit',
  env: {
    ...process.env,
    APP_CALL_WEB_PORT: webPort,
    APP_CALL_BACKEND_URL: backendUrl,
  },
})

const children = [backend, web]
let stopping = false

function stop(signal = 'SIGTERM') {
  if (stopping) return
  stopping = true
  for (const child of children) {
    if (child.exitCode === null) {
      try {
        child.kill(signal)
      } catch {
        // The child may have just exited on its own.
      }
    }
  }
  setTimeout(() => process.exit(0), 400).unref()
}

for (const child of children) {
  child.on('exit', (code) => {
    if (stopping) return
    stopping = true
    for (const other of children) {
      if (other !== child && other.exitCode === null) other.kill()
    }
    process.exit(code ?? 0)
  })
}

process.on('SIGINT', () => stop('SIGINT'))
process.on('SIGTERM', () => stop('SIGTERM'))

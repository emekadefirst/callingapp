import { spawnSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const appRoot = resolve(root, 'appCall')
const viteBin = resolve(appRoot, 'node_modules', 'vite', 'bin', 'vite.js')

const build = spawnSync(process.execPath, [viteBin, 'build'], {
  cwd: appRoot,
  stdio: 'inherit',
  env: process.env,
})
if (build.status !== 0) process.exit(build.status ?? 1)

const budgets = spawnSync(process.execPath, [resolve(root, 'scripts', 'budgets.mjs')], {
  cwd: root,
  stdio: 'inherit',
  env: process.env,
})
process.exit(budgets.status ?? 1)

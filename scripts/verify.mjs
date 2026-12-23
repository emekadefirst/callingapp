import { spawnSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const appRoot = resolve(root, 'appCall')
const eslintBin = resolve(appRoot, 'node_modules', 'eslint', 'bin', 'eslint.js')
const steps = [
  ['Lint web client', process.execPath, [eslintBin, '.'], appRoot],
  ['Type-check backend', 'bun', ['run', '--cwd', 'backend', 'typecheck'], root],
  ['Build and check budgets', process.execPath, [resolve(root, 'scripts', 'build.mjs')], root],
  ['Unit tests', 'bun', ['test', 'appCall/src/lib'], root],
  ['Backend tests', 'bun', ['test', 'backend/test'], root],
]

for (const [label, command, args, cwd] of steps) {
  console.log(`\n=== ${label} ===`)
  const result = spawnSync(command, args, {
    cwd,
    stdio: 'inherit',
    env: process.env,
  })
  if (result.status !== 0) process.exit(result.status ?? 1)
}

console.log('\nLocal verification passed. Run `npm run test:e2e` for the two-browser gate.')

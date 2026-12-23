import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dist = resolve(root, 'appCall', 'dist')
const evidenceDir = resolve(root, 'docs', 'evidence')

const BUDGETS = Object.freeze({
  javascriptKiB: 85,
  cssKiB: 15,
  totalKiB: 100,
})

function walk(directory) {
  const files = []
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) files.push(...walk(path))
    else files.push(path)
  }
  return files
}

if (!existsSync(join(dist, 'index.html'))) {
  console.error('No appCall build found. Run `npm run build` first.')
  process.exit(1)
}

const files = walk(dist).map((path) => {
  const content = readFileSync(path)
  return {
    name: path.slice(dist.length + 1).replaceAll('\\', '/'),
    bytes: statSync(path).size,
    gzipBytes: gzipSync(content).length,
    ext: extname(path).toLowerCase(),
  }
})

const js = files.filter((file) => file.ext === '.js' || file.ext === '.mjs')
const css = files.filter((file) => file.ext === '.css')
const sum = (list, field) => list.reduce((total, file) => total + file[field], 0)

const measured = {
  javascriptKiB: sum(js, 'gzipBytes') / 1024,
  cssKiB: sum(css, 'gzipBytes') / 1024,
  totalKiB: (sum(js, 'gzipBytes') + sum(css, 'gzipBytes')) / 1024,
  rawBytes: sum(files, 'bytes'),
  files: files.map(({ name, bytes, gzipBytes }) => ({ name, bytes, gzipBytes })),
}

const failures = []
for (const [key, budget] of Object.entries(BUDGETS)) {
  if (measured[key] > budget) failures.push(`${key}: ${measured[key].toFixed(2)} > ${budget} KiB`)
}

console.log('\nappCall client budget (gzip, KiB)')
console.log(`  JavaScript  ${measured.javascriptKiB.toFixed(2)} / ${BUDGETS.javascriptKiB}`)
console.log(`  CSS         ${measured.cssKiB.toFixed(2)} / ${BUDGETS.cssKiB}`)
console.log(`  JS + CSS    ${measured.totalKiB.toFixed(2)} / ${BUDGETS.totalKiB}`)

mkdirSync(evidenceDir, { recursive: true })
writeFileSync(
  join(evidenceDir, 'build-size.json'),
  `${JSON.stringify(
    {
      capturedAt: new Date().toISOString(),
      budgetsKiB: BUDGETS,
      measuredKiB: {
        javascript: Number(measured.javascriptKiB.toFixed(2)),
        css: Number(measured.cssKiB.toFixed(2)),
        total: Number(measured.totalKiB.toFixed(2)),
      },
      rawBytes: measured.rawBytes,
      files: measured.files,
      passed: failures.length === 0,
    },
    null,
    2,
  )}\n`,
)

if (failures.length > 0) {
  console.error(`\nBudget failed:\n  ${failures.join('\n  ')}`)
  process.exit(1)
}
console.log('  Budget passed.\n')

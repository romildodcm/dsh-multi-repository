#!/usr/bin/env node
/**
 * Type-check the plugin against the *running* DeepSeek Harness installation.
 *
 * `pnpm typecheck` compiles against the npm copies in `node_modules`, which can be
 * newer or older than the app. This script pins the types to the installed app and
 * fails when the plugin's own sources stop compiling against them.
 *
 * Pipeline:
 *   1. `scripts/pin-runtime-types.mjs` exports the DSH packages the plugin depends
 *      on out of the running installation (TypeScript cannot read inside
 *      `app.asar`) and writes `typings/dsh-runtime.tsconfig.json`;
 *   2. the whole program is type-checked once. Diagnostics located inside the
 *      exported DSH sources are recorded in a baseline file, because vendor code is
 *      not ours to fix and compiling it with our `strict` options always reports
 *      some (missing peers such as `@deepseek-ai/cosmokit`);
 *   3. a run passes when there is no diagnostic outside the exported packages
 *      **and** the baseline did not grow. A DSH upgrade that breaks an API the
 *      plugin uses surfaces as a diagnostic in `src/`; an upgrade that changes a
 *      vendor type surfaces as a new baseline entry that names the file and line.
 *
 * Baseline: `typings/dsh-runtime-baseline.json` (regenerate deliberately with
 * `--update-baseline` after reading the new diagnostics).
 *
 * Requires `DSH_INSTALL_DIR` and `DSH_NODE_EXECUTABLE`; run it through the harness.
 */

import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const updateBaseline = process.argv.includes('--update-baseline')
const baselineFile = join(root, 'typings', 'dsh-runtime-baseline.json')
const pinFile = join(root, 'typings', 'dsh-runtime.tsconfig.json')

const pin = spawnSync(process.execPath, [join(root, 'scripts', 'pin-runtime-types.mjs')], {
  cwd: root,
  encoding: 'utf8',
})
process.stdout.write(pin.stdout)
if (pin.status !== 0) {
  process.stderr.write(pin.stderr)
  console.error('could not pin runtime types')
  process.exit(1)
}

const tsc = spawnSync(process.execPath, [join(root, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', pinFile], {
  cwd: root,
  encoding: 'utf8',
})
const output = `${tsc.stdout}${tsc.stderr}`
const diagnostics = output
  .split('\n')
  .filter((line) => /^\S.*\(\d+,\d+\): error TS\d+/.test(line))
  .map((line) => {
    const match = /^(.*?)\((\d+),(\d+)\): (error TS\d+.*)$/.exec(line)
    if (match === null) return { file: line, code: '', message: line }
    return {
      file: relative(root, match[1]).replaceAll('\\', '/'),
      line: Number(match[2]),
      code: match[4].slice(0, 'error TS0000'.length),
      message: match[4],
    }
  })

// The pin file records which directories hold exported vendor sources.
const pinned = JSON.parse(readFileSync(pinFile, 'utf8')).compilerOptions.paths
const vendorDirs = Object.values(pinned)
  .flat()
  .filter((entry) => entry.includes('/typings/dsh-runtime/'))
  .map((entry) => relative(root, dirname(entry)).replaceAll('\\', '/'))
const isVendor = (file) => vendorDirs.some((dir) => file === dir || file.startsWith(`${dir}/`))

const ours = diagnostics.filter((entry) => !isVendor(entry.file))
const vendor = diagnostics.filter((entry) => isVendor(entry.file))

if (ours.length > 0) {
  console.error(`\n${ours.length} diagnostic(s) in plugin sources against the running installation:`)
  for (const entry of ours.slice(0, 40)) console.error(`  ${entry.file}${entry.line === undefined ? '' : `:${entry.line}`} ${entry.message}`)
  console.error('\nA DSH upgrade may have changed an API this plugin uses. Read docs/upgrade-guide, fix src/, and rerun.')
  process.exit(1)
}

// Compare vendor diagnostics as code+file, not line numbers: line numbers move when
// DSH is upgraded and would otherwise make every release look like a regression.
const signature = (entry) => `${entry.file} ${entry.code}`
const current = [...new Set(vendor.map(signature))].sort()
const previous = existsSync(baselineFile) ? JSON.parse(readFileSync(baselineFile, 'utf8')).diagnostics : []
const known = new Set(previous)
const added = current.filter((entry) => !known.has(entry))
const removed = previous.filter((entry) => !current.includes(entry))

console.log(`plugin sources: no diagnostics`)
console.log(`vendor baseline: ${current.length} signature(s), ${added.length} new, ${removed.length} resolved`)

if (updateBaseline) {
  writeFileSync(baselineFile, `${JSON.stringify({ diagnostics: current }, null, 2)}\n`)
  console.log(`baseline updated: ${relative(root, baselineFile)}`)
  process.exit(0)
}

if (added.length > 0) {
  console.error('\nvendor diagnostics not in the baseline (an API the plugin depends on may have changed):')
  for (const entry of added.slice(0, 20)) console.error(`  ${entry}`)
  console.error('\nReview them, then rerun with --update-baseline if they are unrelated to this plugin.')
  process.exit(1)
}

if (existsSync(baselineFile)) {
  const stale = removed.length > 0
  console.log(stale ? `baseline has ${removed.length} stale entry(ies); refresh with --update-baseline` : 'baseline is current')
}

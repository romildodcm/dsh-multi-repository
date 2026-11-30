#!/usr/bin/env node
/**
 * Build the host bundle with esbuild.
 *
 * Output: `lib/index.js` (ESM) exposing `name`, `inject`, `Config` and `apply`,
 * exactly what a Cordis loader entry imports as a module.
 *
 * Dependencies stay external: the plugin runs inside the harness and resolves
 * `@deepseek-ai/cordis` and friends from the profile's own node_modules, so a
 * second copy of cordis or of the tool runtime can never split the service
 * registry.
 *
 * Guard — why it exists: sources import siblings as `./registry.js` (the ESM
 * convention) while the file on disk is `registry.ts`, so esbuild drops the `.js`
 * and prefers `registry.js` *if it exists*. A stray `src/*.js` (an accidental
 * `tsc` emit) then ships CommonJS into an ESM bundle and the plugin fails to load
 * with "exports is not defined". Every bundle below is checked for CommonJS
 * output, and any `src/**.js` on disk fails the build out loud.
 */

import { build } from 'esbuild'
import { readdir } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdir, rm } from 'node:fs/promises'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const sourceDir = join(root, 'src')

/** List every file under `src/` whose name is not a `.ts` source. */
async function straySources(dir = sourceDir, found = []) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue
    const path = join(dir, entry.name)
    if (entry.isDirectory()) await straySources(path, found)
    else if (!entry.name.endsWith('.ts')) found.push(path)
  }
  return found
}

const strays = await straySources()
if (strays.length > 0) {
  console.error('refusing to build: non-TypeScript files under src/ would shadow the sources:')
  for (const path of strays) console.error(`  ${relative(root, path)}`)
  console.error('delete them (they are tsc output; this project type-checks with noEmit) and rerun')
  process.exit(1)
}

/** CommonJS leaking into the entry means a `.js` sibling won a resolution. */
const rejectCommonJS = {
  name: 'reject-commonjs',
  setup(build) {
    build.onEnd((result) => {
      if (result.errors.length > 0) return
      const text = result.outputFiles?.[0]?.text ?? ''
      if (text.includes('Object.defineProperty(exports')) {
        const offending = [...text.matchAll(/\/\/ (src\/[^\n]+)/g)].map((match) => match[1])
        throw new Error(
          `bundle contains CommonJS output${offending.length > 0 ? ` from ${offending.join(', ')}` : ''}; ` +
            'a non-TypeScript file shadowed a source module',
        )
      }
    })
  },
}

const outdir = join(root, 'lib')
await rm(outdir, { recursive: true, force: true })
await mkdir(outdir, { recursive: true })

await build({
  entryPoints: [join(sourceDir, 'index.ts')],
  outfile: join(outdir, 'index.js'),
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node24',
  sourcemap: false,
  legalComments: 'none',
  packages: 'external',
  logLevel: 'warning',
  metafile: true,
  plugins: [rejectCommonJS],
})

console.log(`built ${relative(root, join(outdir, 'index.js'))}`)

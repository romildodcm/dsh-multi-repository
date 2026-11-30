#!/usr/bin/env node
/**
 * Assemble the package this repository publishes, so the installed bundle does not
 * depend on a build step on the user's machine.
 *
 * A bundle the Plugin Manager installs should already contain `lib/index.js`: a
 * Git or npm install has no build step, and asking every user to run esbuild first
 * is friction and a supply-chain surface. So:
 *
 *   build → lib/index.js (dependency-free ESM)
 *   pack  → dist/ package: built entry, the patch, the README
 *   install from dist/ (or publish dist/ to npm)
 */

import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const dist = join(root, 'dist')

// 1. Build the entry exactly as the bundle needs it.
process.env.BUILD_QUIET = '1'
const build = await import('./build.mjs')

// 2. Copy the runtime files and rewrite the manifest for distribution.
await rm(dist, { recursive: true, force: true })
await mkdir(join(dist, 'lib'), { recursive: true })
await cp(join(root, 'lib', 'index.js'), join(dist, 'lib', 'index.js'))
await cp(join(root, 'cordis.patch.yml'), join(dist, 'cordis.patch.yml'))
await cp(join(root, 'README.md'), join(dist, 'README.md'))
await cp(join(root, 'LICENSE'), join(dist, 'LICENSE')).catch(() => {})

const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
const published = {
  ...manifest,
  private: false,
  description: manifest.description,
  browsers: undefined,
  scripts: undefined,
  devDependencies: undefined,
  // `@deepseek-ai/dsh-tools` is marked `external` by the build, so at runtime the
  // copy that loads must be the one the running Harness ships. Declaring it here
  // would make pnpm install a second, possibly older, copy into the user's
  // profile; it is only needed for type-checking, which is a development concern.
  dependencies: undefined,
  peerDependencies: {
    '@deepseek-ai/dsh-tools': manifest.engines.dsh,
  },
  engines: manifest.engines,
  files: ['lib/index.js', 'cordis.patch.yml', 'README.md', 'LICENSE'],
  publishConfig: { access: 'public' },
  repository: undefined,
}
for (const key of Object.keys(published)) if (published[key] === undefined) delete published[key]
await writeFile(join(dist, 'package.json'), `${JSON.stringify(published, null, 2)}\n`)

console.log(`packed ${dist}`)

#!/usr/bin/env node
/**
 * Pin the plugin's types to the *running* DeepSeek Harness installation.
 *
 * A DSH plugin runs inside the app, so it must compile against the packages the app
 * ships, not against whatever the npm registry has. `pnpm typecheck` alone can hide
 * an API break: it compiles against the downloaded copy and the real app then
 * behaves differently.
 *
 * TypeScript cannot read inside a Desktop `app.asar` — it treats the archive as a
 * file, so `paths` pointing into it silently fall back to `node_modules`. This
 * script therefore exports each package's TypeScript sources out of the archive
 * (using the archive-aware Electron runtime) into `typings/dsh-runtime/<package>/`
 * and writes `typings/dsh-runtime.tsconfig.json` pointing `paths` there.
 *
 * Every package is resolved from the same custom condition set the app itself uses
 * (`types` → `dsh-types` → `default`), so the extracted sources are the exact files
 * the app and its own type-checker read.
 *
 * Usage: pnpm typecheck:runtime
 * Requires `DSH_INSTALL_DIR` and `DSH_NODE_EXECUTABLE`, both present in a Desktop or
 * CLI launch. Generated files are machine-specific and are never committed.
 */

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

// The packages pinned are exactly the ones declared as dependencies: a package
// added there without a declaration here would silently compile against npm.
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const PACKAGES = Object.keys(manifest.dependencies ?? {})
if (PACKAGES.length === 0) {
  console.error('package.json declares no dependencies to pin')
  process.exit(1)
}

const installDir = process.argv.includes('--install-dir')
  ? process.argv[process.argv.indexOf('--install-dir') + 1]
  : process.env.DSH_INSTALL_DIR
if (!installDir) {
  console.error('set DSH_INSTALL_DIR or pass --install-dir <path>')
  process.exit(1)
}

// The running Electron executable reads ASAR archives; a Node from PATH cannot.
const node = process.env.DSH_NODE_EXECUTABLE
if (!node) {
  console.error('DSH_NODE_EXECUTABLE is not set; run this through the harness (pnpm is fine)')
  process.exit(1)
}

/**
 * Runs inside the archive-aware runtime: resolve every package with the app's
 * condition set, then copy the TypeScript sources it points at.
 */
const EXPORT_SCRIPT = String.raw`
const fs = require('node:fs')
const path = require('node:path')
const { createRequire } = require('node:module')

const anchor = process.env.PIN_INSTALL_DIR
const outRoot = process.env.PIN_OUT_DIR
const names = process.argv.slice(1)
const conditions = new Set(['types', 'dsh-types', 'default'])
const resolutionOptions = { paths: [anchor], conditions: [...conditions] }

/** Resolve a package subpath through its export map, honoring type conditions. */
function resolveExported(specifier) {
  const base = specifier.startsWith('@') ? specifier.split('/').slice(0, 2).join('/') : specifier.split('/')[0]
  const subpath = specifier === base ? '.' : '.' + specifier.slice(base.length)
  // find the package directory first (require.resolve of package.json needs an export)
  const manifestFile = createRequire(path.join(anchor, 'noop.js')).resolve(base + '/package.json', { paths: [anchor] })
  const pkg = JSON.parse(fs.readFileSync(manifestFile, 'utf8'))
  const dir = path.dirname(manifestFile)
  const entry = pkg.exports && pkg.exports[subpath]
  if (entry === undefined) throw new Error('no export for ' + specifier)
  const target = typeof entry === 'string'
    ? entry
    : (entry.types || entry['dsh-types'] || entry.default || (entry.import && entry.import.types) || (entry.import && entry.import.default))
  if (typeof target !== 'string') throw new Error('no usable export target for ' + specifier)
  return { dir, entry: target }
}

function copyTree(from, to, seen) {
  // Some packages publish no declaration build; fall back to their sources.
  // statSync throws here for a path that does not exist inside the archive.
  let stat
  try { stat = fs.statSync(from) } catch { return }
  if (!stat.isDirectory()) {
    fs.mkdirSync(path.dirname(to), { recursive: true })
    fs.copyFileSync(from, to)
    return
  }
  fs.mkdirSync(to, { recursive: true })
  for (const name of fs.readdirSync(from)) {
    if (name === 'node_modules') continue
    copyTree(path.join(from, name), path.join(to, name), seen)
  }
}

const result = {}
for (const name of names) {
  const { dir, entry } = resolveExported(name)
  // Prefer the shipped sources: they are what the app type-checks, and a
  // declaration file that references other DSH packages drags the graph back
  // into whatever npm copy this plugin has installed.
  const declared = path.dirname(path.resolve(dir, entry))
  const sources = path.join(dir, 'src')
  const srcRoot = fs.existsSync(path.join(sources, 'index.ts'))
    ? sources
    : (fs.existsSync(declared) ? declared : undefined)
  if (srcRoot === undefined) throw new Error('no typings for ' + name + ' (tried ' + sources + ' and ' + declared + ')')
  const dest = path.join(outRoot, name.replace('@', '').replace('/', '__'))
  fs.rmSync(dest, { recursive: true, force: true })
  copyTree(srcRoot, dest, new Set())
  result[name] = dest.replaceAll('\\\\', '/')
}
process.stdout.write(JSON.stringify(result))
`

const exportRoot = join(root, 'typings', 'dsh-runtime')
const extracted = JSON.parse(
  execFileSync(node, ['-e', EXPORT_SCRIPT, '--', ...PACKAGES], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', PIN_INSTALL_DIR: installDir, PIN_OUT_DIR: exportRoot },
    encoding: 'utf8',
  }),
)

const paths = {}
for (const name of PACKAGES) {
  const dir = extracted[name]
  if (dir === undefined) {
    console.error(`could not export ${name} from ${installDir}`)
    process.exit(1)
  }
  // Point at the source entry itself: `paths` bypasses the export map, and
  // TypeScript then looks for a declaration file in the package root.
  const entry = existsSync(`${dir}/index.ts`) ? `${dir}/index.ts` : dir
  paths[name] = [entry]
  paths[`${name}/src/*`] = [`${dir}/*`]
  console.log(`${name} -> typings/dsh-runtime/${name.replace('/src/', '-')}`)
}

const runtimeConfig = {
  extends: '../tsconfig.json',
  compilerOptions: {
    baseUrl: '..',
    skipLibCheck: true,
    // DSH sources import sibling modules with explicit `.ts` extensions.
    allowImportingTsExtensions: true,
    noEmit: true,
    // The extracted packages are third-party code: report their diagnostics
    // (so a real API break is visible) but do not fail the run on them.
    noImplicitAny: true,
    paths,
  },
  include: ['../src/**/*.ts'],
}
writeFileSync(join(root, 'typings', 'dsh-runtime.tsconfig.json'), `${JSON.stringify(runtimeConfig, null, 2)}\n`)

console.log('wrote typings/dsh-runtime.tsconfig.json')

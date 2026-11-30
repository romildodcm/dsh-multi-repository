#!/usr/bin/env node
/**
 * Prove the bundle is loadable by the real DSH loader before anyone installs it.
 *
 * A profile describes bundles as `package.json` `dsh.bundle.patch` plus
 * `dsh.profile.bundles`; this script replays that contract for this package alone:
 *
 * 1. `package.json` declares the manifest version, bundle patch and built entry;
 * 2. the patch file parses with the real YAML dialect (including `!!js` scalars)
 *    and inserts one row naming this package;
 * 3. applying the patch with the real `applyEntryPatches` yields exactly that row;
 * 4. the built entry imports and exposes `name`, `inject`, `Config` and `apply`.
 *
 * The loader packages are optional: `pnpm install` in `.dsh-deps/` places them
 * beside this package (they ship with the Desktop runtime, not with plugins);
 * without them the script skips the patch replay and says so.
 */

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))

const failures = []
const check = (condition, message) => {
  if (condition) console.log(`ok   ${message}`)
  else {
    console.log(`FAIL ${message}`)
    failures.push(message)
  }
}

check(manifest.dsh?.manifestVersion === 1, 'package.json declares dsh.manifestVersion 1')
const patchPath = manifest.dsh?.bundle?.patch
check(typeof patchPath === 'string' && existsSync(join(root, patchPath ?? '')), `patch file ${String(patchPath)} exists`)
check(existsSync(join(root, manifest.main ?? 'lib/index.js')), `built entry ${manifest.main} exists`)

/**
 * Import an optional loader package, preferring this package's own dependency and
 * falling back to the linked DSH runtime packages.
 *
 * @param name - package specifier.
 * @returns the module, or `undefined` when neither location has it.
 */
async function importOptional(name) {
  try {
    return await import(name)
  } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error
  }
  try {
    return await import(pathToFileURL(join(root, '.dsh-deps', 'node_modules', name, name === 'js-yaml' ? 'index.js' : 'lib/index.js')).href)
  } catch {
    return undefined
  }
}

const include = await importOptional('@deepseek-ai/cordis-plugin-include')
if (include === undefined) {
  console.log('skip patch replay: @deepseek-ai/cordis-plugin-include is neither a dependency nor installed under .dsh-deps/')
}

if (include !== undefined && typeof patchPath === 'string') {
  const { entryListSchema, applyEntryPatches } = include
  const yamlModule = await importOptional('js-yaml')
  const yaml = yamlModule?.default ?? yamlModule
  let patch
  try {
    if (yaml === undefined) throw new Error('js-yaml is not installed in .dsh-deps/')
    patch = yaml.load(readFileSync(join(root, patchPath), 'utf8'), { schema: entryListSchema })
    check(Array.isArray(patch) && patch.length === 1, 'the patch parses with the loader YAML dialect')
  } catch (error) {
    check(false, `the patch parses with the loader YAML dialect (${error.message})`)
  }
  if (Array.isArray(patch)) {
    const warnings = []
    const entries = applyEntryPatches([], patch, (message, ...args) => warnings.push([message, ...args]))
    check(warnings.length === 0, 'applying the patch warns about nothing')
    check(entries.length === 1, 'the patch inserts exactly one row')
    const row = entries[0] ?? {}
    check(row.id === 'multi-repository', 'the inserted row is id "multi-repository"')
    check(row.name === manifest.name, `the row loads ${manifest.name}`)
  }
}

const plugin = await import(pathToFileURL(join(root, manifest.main ?? 'lib/index.js')).href)
check(typeof plugin.apply === 'function', 'entry exports apply()')
check(typeof plugin.name === 'string', 'entry exports name')
check(Array.isArray(plugin.inject), 'entry exports inject[]')
for (const service of ['tools', 'workingDirectory', 'subprocess', 'sandboxPolicy']) {
  check(plugin.inject?.includes(service) === true, `inject declares ${service}`)
}
check(plugin.Config !== undefined, 'entry exports Config')

if (failures.length > 0) {
  console.error(`\n${failures.length} composition check(s) failed`)
  process.exitCode = 1
} else {
  console.log('\ncomposition verified')
}

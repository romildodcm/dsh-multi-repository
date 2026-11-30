#!/usr/bin/env node
/**
 * Re-point the installed `link:` dependency at this checkout's current location.
 *
 * The profile installs this bundle by an absolute `link:` path, so moving or
 * renaming the checkout leaves the profile's symlink dangling and the bundle stops
 * loading. Run this from the checkout's new location after moving it.
 *
 * It edits only the profile's `package.json` dependency value, then asks the
 * profile's own pnpm to refresh the lockfile and the symlink. A dry run prints the
 * change and runs nothing.
 *
 * Usage:
 *   node scripts/rename-profile-link.mjs [--profile <dir>] [--dry-run]
 */

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, copyFileSync, writeFileSync, readlinkSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const checkout = resolve(here, '..')
const manifest = JSON.parse(readFileSync(join(checkout, 'package.json'), 'utf8'))
const PACKAGE_NAME = manifest.name

const args = process.argv.slice(2)
const dryRun = args.includes('--dry-run')
const profileFlag = args.indexOf('--profile')
const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
const profile = resolve(profileFlag >= 0 ? args[profileFlag + 1] : join(home, 'profiles', 'desktop'))
const profileManifestPath = join(profile, 'package.json')

if (!existsSync(profileManifestPath)) {
  console.error(`profile not found: ${profile}`)
  process.exit(1)
}

const profileManifest = JSON.parse(readFileSync(profileManifestPath, 'utf8'))
const current = profileManifest.dependencies?.[PACKAGE_NAME]
const wanted = `link:${checkout}`

if (current === undefined) {
  console.error(`${PACKAGE_NAME} is not installed in ${profile}`)
  console.error(`install it with: plugin_manager install_bundle target: "${wanted}"`)
  process.exit(1)
}

console.log(`package:  ${PACKAGE_NAME}`)
console.log(`before:   ${current}`)
console.log(`after:    ${wanted}`)

if (current !== wanted) {
  if (dryRun) {
    console.log('dry run: profile not modified')
    process.exit(0)
  }
  const backup = join(profile, '.multi-repository-backup')
  mkdirSync(backup, { recursive: true })
  if (!existsSync(join(backup, 'package.json.rename'))) copyFileSync(profileManifestPath, join(backup, 'package.json.rename'))
  profileManifest.dependencies[PACKAGE_NAME] = wanted
  writeFileSync(profileManifestPath, `${JSON.stringify(profileManifest, null, 2)}\n`)
  console.log('updated the profile manifest (backup in .multi-repository-backup/)')
} else {
  console.log('the profile already points at this checkout')
}

/** Prefer the harness runtime's pnpm: a plain shell usually has none. */
function pnpm() {
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  const candidates = [
    process.env.DSH_PNPM,
    join(home, 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'pnpm', 'bin', 'pnpm.mjs'),
    '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/primary-runtime/dependencies/pnpm/bin/pnpm.mjs',
  ].filter((value) => typeof value === 'string' && existsSync(value))
  const runtimePnpm = candidates[0]
  return runtimePnpm === undefined
    ? { bin: 'pnpm', args: ['install'] }
    : { bin: process.env.DSH_NODE ?? process.execPath, args: [runtimePnpm, 'install'] }
}

const command = pnpm()
if (dryRun) {
  console.log(`would run: ${command.bin} ${command.args.join(' ')}  (cwd ${profile})`)
  process.exit(0)
}

try {
  execFileSync(command.bin, command.args, { cwd: profile, stdio: 'inherit', env: process.env })
} catch (error) {
  console.error(`pnpm failed: ${error.message}`)
  console.error(`run it yourself in ${profile} and restart the app`)
  process.exit(1)
}

// Prove the link now resolves onto this checkout. pnpm writes the symlink target
// relative to the *package* directory inside `node_modules`, not to the profile.
const [scope, name] = PACKAGE_NAME.split('/')
const linkPath = join(profile, 'node_modules', scope, name)
try {
  // Compare canonical paths: /tmp is a symlink to /private/tmp on macOS.
  const target = realpathSync(resolve(dirname(linkPath), readlinkSync(linkPath)))
  if (target !== realpathSync(checkout)) {
    console.error(`the profile link still points at ${target}; expected ${checkout}`)
    process.exit(1)
  }
  console.log(`verified: ${linkPath} -> ${checkout}`)
} catch (error) {
  console.error(`could not verify the link: ${error.message}`)
  process.exit(1)
}

console.log('\ndone — restart DeepSeek Harness to load the bundle from the new location')

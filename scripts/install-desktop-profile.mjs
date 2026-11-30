#!/usr/bin/env node
/**
 * Install (or uninstall) this bundle in a DeepSeek Harness Desktop profile.
 *
 * A profile is a small pnpm project that composes the harness: `package.json`
 * declares dependencies and `dsh.profile.bundles`, and `cordis.patch.yml` holds the
 * user's patch layer. This script makes the three edits a `link:` install needs,
 * recording a backup of every file it touches first, so `--uninstall` restores the
 * profile exactly.
 *
 * Usage:
 *   node scripts/install-desktop-profile.mjs [--profile <dir>] [--root <dir> ...] [--dry-run]
 *   node scripts/install-desktop-profile.mjs --uninstall [--profile <dir>]
 */

import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const packageRoot = resolve(here, '..')
const manifest = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'))
const PACKAGE_NAME = manifest.name
const ENTRY_ID = 'multi-repository'

/** Parse argv into flags; `--root` may repeat. */
function parseArgs(argv) {
  const options = { profile: undefined, roots: [], uninstall: false, dryRun: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--uninstall') options.uninstall = true
    else if (arg === '--dry-run') options.dryRun = true
    else if (arg === '--profile') options.profile = argv[++index]
    else if (arg === '--root') options.roots.push(argv[++index])
    else if (arg === '--help' || arg === '-h') {
      console.log('usage: node scripts/install-desktop-profile.mjs [--profile <dir>] [--root <dir> ...] [--dry-run]\n       node scripts/install-desktop-profile.mjs --uninstall [--profile <dir>]')
      process.exit(0)
    } else throw new Error(`unknown argument: ${arg}`)
  }
  return options
}

/** Locate the profile the Desktop app launches with. */
function defaultProfile() {
  // `DSH_PROFILE` holds a profile *name* (e.g. `desktop`), not a directory; the
  // regular `--profile` flag also accepts a name. Only `--profile <dir>` and
  // `DSH_PROFILE_DIR` name a directory.
  const fromEnv = process.env.DSH_PROFILE_DIR
  if (fromEnv) return fromEnv
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(home, 'profiles', 'desktop')
  // `profiles/desktop` is a directory: it must bypass the workspace-root default,
  // which would otherwise resolve it against the current (package) directory.
}

/** Expand a leading `~` so patch entries stay portable. */
function expandHome(path) {
  return path.startsWith('~/') ? join(homedir(), path.slice(2)) : path === '~' ? homedir() : path
}

/** Quote a YAML scalar unless it is a plain safe scalar. */
function yamlScalar(value) {
  return /^[A-Za-z0-9_./~-]+$/.test(value) ? value : JSON.stringify(value)
}

const options = parseArgs(process.argv.slice(2))
// A relative --profile is a workspace path; the built-in default is already absolute.
const base = process.env.PWD ?? process.cwd()
const profile = options.profile
  ? resolve(base, expandHome(options.profile))
  : resolve(defaultProfile())
const backupDir = join(profile, '.multi-repository-backup')
const FILES = ['package.json', 'cordis.patch.yml']

if (!existsSync(join(profile, 'package.json'))) {
  console.error(`profile not found: ${profile}`)
  console.error('pass --profile <dir> or set DSH_PROFILE')
  process.exit(1)
}

/** Write a file, recording the pre-edit copy on first touch. */
function writeTracked(file, content) {
  const target = join(profile, file)
  if (options.dryRun) {
    console.log(`--- ${file} (dry run)\n${content}`)
    return
  }
  mkdirSync(backupDir, { recursive: true })
  const backup = join(backupDir, file)
  if (!existsSync(backup) && existsSync(target)) copyFileSync(target, backup)
  writeFileSync(target, content)
  console.log(`updated ${target}`)
}

/** Restore the profile files this script edited. */
function restore() {
  if (!existsSync(backupDir)) {
    console.log('nothing to restore: no backup directory in this profile')
    return
  }
  for (const file of FILES) {
    const backup = join(backupDir, file)
    if (!existsSync(backup)) continue
    const target = join(profile, file)
    if (options.dryRun) console.log(`--- would restore ${target}`)
    else {
      copyFileSync(backup, target)
      console.log(`restored ${target}`)
    }
  }
  if (!options.dryRun) {
    rmSync(backupDir, { recursive: true, force: true })
    console.log('removed the backup directory')
  }
  console.log('the package itself was never removed from node_modules; run pnpm in the profile if you want to prune it')
}

/** Candidates for the harness-runtime package manager, in preference order. */
function pnpmCandidates() {
  const candidates = []
  if (process.env.DSH_PNPM) candidates.push(process.env.DSH_PNPM)
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  candidates.push(join(home, 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'pnpm', 'bin', 'pnpm.mjs'))
  candidates.push('/Applications/DeepSeek Harness.app/Contents/Resources/runtime/primary-runtime/dependencies/pnpm/bin/pnpm.mjs')
  return candidates.filter((candidate) => existsSync(candidate))
}

/** Run the profile's package manager, preferring the harness runtime's pnpm. */
function installPackages() {
  const node = process.env.DSH_NODE ?? process.execPath
  // A vanilla shell has no `pnpm` on PATH; the Desktop runtime always ships one.
  const runtimePnpm = pnpmCandidates()[0]
  const bin = runtimePnpm === undefined ? 'pnpm' : node
  const args = runtimePnpm === undefined ? ['install'] : [runtimePnpm, 'install']
  if (options.dryRun) {
    console.log(`would run: ${bin} ${args.join(' ')}  (cwd ${profile})`)
    return
  }
  try {
    execFileSync(bin, args, { cwd: profile, stdio: 'inherit', env: process.env })
  } catch (error) {
    console.error(`package installation failed: ${error.code === 'ENOENT' ? 'no pnpm found on PATH' : error.message}`)
    console.error(`run this in ${profile} and restart the app:`)
    console.error(`  ${runtimePnpm === undefined ? 'pnpm install' : `"${node}" "${runtimePnpm}" install`}`)
    console.error('the profile files were updated; only the package step is missing')
    process.exitCode = 1
  }
}

if (options.uninstall) {
  restore()
  process.exit(process.exitCode ?? 0)
}

// 1. package.json: dependency + bundle selection.
const packageFile = join(profile, 'package.json')
const profileManifest = JSON.parse(readFileSync(packageFile, 'utf8'))
profileManifest.name ??= 'dsh-profile-desktop'
profileManifest.private ??= true
profileManifest.dependencies ??= {}
profileManifest.dependencies[PACKAGE_NAME] = `link:${packageRoot}`
profileManifest.dsh ??= {}
profileManifest.dsh.profile ??= {}
const bundles = Array.isArray(profileManifest.dsh.profile.bundles) ? profileManifest.dsh.profile.bundles : []
if (!bundles.includes(PACKAGE_NAME)) bundles.push(PACKAGE_NAME)
profileManifest.dsh.profile.bundles = bundles
writeTracked('package.json', `${JSON.stringify(profileManifest, null, 2)}\n`)

// 2. cordis.patch.yml: the roots of the workspace, as one id-targeted row.
const roots = options.roots.length > 0 ? options.roots : [join(homedir(), 'Documents', 'GitHub')]
const patchFile = join(profile, 'cordis.patch.yml')
const patch = existsSync(patchFile) ? readFileSync(patchFile, 'utf8') : ''
const block = [
  `# multi-repository workspace roots (managed by @lattes/dsh-plugin-multi-repository).`,
  `# A patch replaces the row's whole config: list every root you want.`,
  `- id: ${ENTRY_ID}`,
  `  name: ${yamlScalar(PACKAGE_NAME)}`,
  `  config:`,
  `    roots:`,
  ...roots.map((root) => `      - ${yamlScalar(root)}`),
].join('\n')
const rowPattern = new RegExp(`^- id: ${ENTRY_ID}\\n(?:[ \\t].*\\n|\\n)*`, 'm')
if (rowPattern.test(patch)) {
  writeTracked('cordis.patch.yml', patch.replace(rowPattern, `${block}\n`))
} else {
  const separator = patch.length === 0 || patch.endsWith('\n') ? '' : '\n'
  writeTracked('cordis.patch.yml', `${patch}${separator}\n${block}\n`)
}

// 3. Materialize the link in the profile's node_modules.
installPackages()

console.log(`\n${PACKAGE_NAME} is installed in ${profile}`)
console.log(`roots: ${roots.join(', ')}`)
console.log('restart DeepSeek Harness Desktop to load the bundle')

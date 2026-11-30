/**
 * Tests for the profile installer: a copy of a Desktop profile is edited,
 * inspected, and restored, exactly as an operator would do it.
 */

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const script = new URL('../scripts/install-desktop-profile.mjs', import.meta.url).pathname

let profile

before(async () => {
  profile = await mkdtemp(join(tmpdir(), 'dsh-profile-test-'))
  await writeFile(
    join(profile, 'package.json'),
    `${JSON.stringify({ name: 'dsh-profile-desktop', private: true, dependencies: {}, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } } }, null, 2)}\n`,
  )
  await writeFile(join(profile, 'cordis.patch.yml'), '# profile patch\n- id: web\n  name: "@deepseek-ai/dsh-web"\n')
})

after(async () => {
  await rm(profile, { recursive: true, force: true })
})

const read = async (name) => readFile(join(profile, name), 'utf8')

test('install adds the dependency, selects the bundle and writes the roots row', async () => {
  await exec(process.execPath, [script, '--profile', profile, '--root', '~/Documents/GitHub', '--dry-run'])
  // A dry run must not touch the profile.
  assert.equal(JSON.parse(await read('package.json')).dependencies['@lattes/dsh-plugin-multi-repository'], undefined)

  const { stdout } = await exec(process.execPath, [script, '--profile', profile, '--root', '~/Documents/GitHub'])
  assert.match(stdout, /is installed in/)

  const manifest = JSON.parse(await read('package.json'))
  assert.match(manifest.dependencies['@lattes/dsh-plugin-multi-repository'], /^link:\//)
  assert.deepEqual(manifest.dsh.profile.bundles, ['@deepseek-ai/dsh-base', '@lattes/dsh-plugin-multi-repository'])

  const patch = await read('cordis.patch.yml')
  assert.match(patch, /- id: multi-repository\n  name: "@lattes\/dsh-plugin-multi-repository"\n  config:\n    roots:\n      - ~\/Documents\/GitHub/)
  // The pre-existing patch content is preserved.
  assert.match(patch, /- id: web/)
})

test('install is idempotent: a second run replaces the row instead of appending', async () => {
  await exec(process.execPath, [script, '--profile', profile, '--root', '~/Documents/GitHub', '--root', '~/work'])
  const patch = await read('cordis.patch.yml')
  assert.equal(patch.match(/- id: multi-repository/g).length, 1)
  assert.match(patch, /- ~\/work/)
  const manifest = JSON.parse(await read('package.json'))
  assert.equal(manifest.dsh.profile.bundles.filter((name) => name === '@lattes/dsh-plugin-multi-repository').length, 1)
})

test('uninstall restores both files and removes the backup', async () => {
  await exec(process.execPath, [script, '--profile', profile, '--uninstall'])
  const manifest = JSON.parse(await read('package.json'))
  assert.equal(manifest.dependencies['@lattes/dsh-plugin-multi-repository'], undefined)
  assert.deepEqual(manifest.dsh.profile.bundles, ['@deepseek-ai/dsh-base'])
  assert.equal(await read('cordis.patch.yml'), '# profile patch\n- id: web\n  name: "@deepseek-ai/dsh-web"\n')
  const remaining = (await readdir(profile)).filter((name) => !['node_modules', 'pnpm-lock.yaml', 'pnpm-workspace.yaml'].includes(name))
  assert.deepEqual(remaining.sort(), ['cordis.patch.yml', 'package.json'])
})

test('an unknown profile is refused', async () => {
  await assert.rejects(exec(process.execPath, [script, '--profile', join(profile, 'missing')]), /profile not found/)
})

test('a custom root that is not the home default is written verbatim', async () => {
  const other = await mkdtemp(join(tmpdir(), 'dsh-profile-test2-'))
  await mkdir(other, { recursive: true })
  await copyFile(join(profile, 'package.json'), join(other, 'package.json'))
  await exec(process.execPath, [script, '--profile', other, '--root', '/srv/repos'])
  assert.match(await readFile(join(other, 'cordis.patch.yml'), 'utf8'), /- \/srv\/repos/)
  await rm(other, { recursive: true, force: true })
})

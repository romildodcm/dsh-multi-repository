/**
 * End-to-end tests for the multi-repository plugin.
 *
 * Each test builds a throwaway workspace of real Git repositories in the OS temp
 * directory, mounts the plugin on a cordis context with the contracts the harness
 * mirrors, and drives its model tools exactly as the runtime does.
 */

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { promisify } from 'node:util'
import { bundleForTests, callTool, createTestContext } from './harness.mjs'

const run = promisify(execFile)

/** Run git in a directory, failing the test on error. */
async function git(cwd, ...args) {
  const { stdout } = await run('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_CONFIG_NOSYSTEM: '1',
      HOME: cwd,
    },
  })
  return stdout
}

/** Create a committed repository at `path`. */
async function createRepository(path, subject = 'initial commit') {
  await mkdir(path, { recursive: true })
  await git(path, 'init', '--quiet', '-b', 'main')
  await writeFile(join(path, 'README.md'), '# repo\n')
  await git(path, 'add', '.')
  await git(path, 'commit', '--quiet', '-m', subject)
}

let base
let workspace
let plugin
let parseStatus
let isRepositoryUnit
let mounted

before(async () => {
  // Canonical base: work rows are matched by canonical path, and /var is a symlink
  // to /private/var on macOS.
  base = await realpath(await mkdtemp(join(tmpdir(), 'multi-repo-test-')))
  workspace = join(base, 'workspace')
  await mkdir(workspace, { recursive: true })

  // alpha: two commits, clean.
  await createRepository(join(workspace, 'alpha'), 'alpha first')
  await writeFile(join(workspace, 'alpha', 'a.txt'), 'a\n')
  await git(join(workspace, 'alpha'), 'add', '.')
  await git(join(workspace, 'alpha'), 'commit', '--quiet', '-m', 'alpha second')

  // beta: one commit, one modified and one untracked file.
  await createRepository(join(workspace, 'beta'), 'beta first')
  await writeFile(join(workspace, 'beta', 'README.md'), '# changed\n')
  await writeFile(join(workspace, 'beta', 'new.txt'), 'new\n')

  // gamma: not a repository at all, must be ignored.
  await mkdir(join(workspace, 'gamma'))

  // linked: a symlink to a repository, must be discovered and canonicalized.
  const real = join(base, 'links', 'linked-repo')
  await createRepository(real, 'linked first')
  await symlink(real, join(workspace, 'linked'))

  const bundled = await bundleForTests()
  plugin = bundled.plugin
  parseStatus = bundled.registry.parseStatus
  isRepositoryUnit = bundled.detect.isRepositoryUnit
})

after(async () => {
  await rm(base, { recursive: true, force: true })
})

describe('unit: repository detection', () => {
  test('a .git directory or file marks a working tree', () => {
    assert.equal(isRepositoryUnit('directory'), true)
    assert.equal(isRepositoryUnit('file'), true)
  })

  test('a manifest alone never marks a repository', () => {
    // Regression: a folder holding only `package.json` + `pnpm-workspace.yaml`
    // was previously accepted and then failed every `git status` probe.
    assert.equal(isRepositoryUnit(undefined), false)
  })

  test('plain directories and dot-directories are skipped', () => {
    assert.equal(isRepositoryUnit({}), false)
    assert.equal(isRepositoryUnit('symlink-to-outside'), false)
  })
})

describe('unit: git status parsing', () => {
  test('parses branch, tracking, ahead/behind and change counts', () => {
    const porcelain = [
      '# branch.oid abc',
      '# branch.head feature/x',
      '# branch.upstream origin/feature/x',
      '# branch.ab +2 -3',
      '1 M. N... 100644 100644 100644 aaa bbb staged.txt',
      '1 .M N... 100644 100644 100644 aaa bbb modified.txt',
      '2 R. N... 100644 100644 100644 aaa bbb R100 renamed.txt\told.txt',
      '? untracked.txt',
      'u UU N... 100644 100644 100644 100644 aaa bbb ccc conflict.txt',
    ].join('\n')
    const parsed = parseStatus(porcelain)
    assert.equal(parsed.branch, 'feature/x')
    assert.equal(parsed.detached, false)
    assert.equal(parsed.upstream, 'origin/feature/x')
    assert.equal(parsed.ahead, 2)
    assert.equal(parsed.behind, 3)
    assert.deepEqual(parsed.changes, { staged: 2, unstaged: 1, untracked: 1, conflicted: 1 })
  })

  test('reports a detached HEAD', () => {
    const parsed = parseStatus('# branch.oid abc\n# branch.head (detached)\n')
    assert.equal(parsed.detached, true)
    assert.equal(parsed.branch, 'HEAD')
  })
})

describe('tools registered by the plugin', () => {
  test('mounting the plugin registers all three tools', async () => {
    const context = createTestContext({ cwd: () => workspace })
    mounted = context
    const fiber = context.ctx.plugin(plugin, {
      roots: [workspace],
      include: [],
      // beta is the writable repository; alpha and linked stay read-only.
      write: [{ path: join(workspace, 'beta'), verbs: ['status', 'commit'] }],
    })
    await fiber
    assert.deepEqual([...context.tools.keys()].sort(), ['multi_repo_inspect', 'multi_repo_status', 'multi_repo_write'])
  })

  test('config defaults are validated by the schema', () => {
    const config = plugin.Config({})
    assert.deepEqual(config.roots, ['~/Documents/GitHub'])
    assert.equal(config.concurrency, 6)
    // Deny by default: a fresh install grants no write at all.
    assert.deepEqual(config.write, [])
    assert.throws(() => plugin.Config({ concurrency: 100 }))
    assert.throws(() => plugin.Config({ write: [{ path: workspace, verbs: ['destroy'] }] }))
  })

  test('write rows default to the status verb and no push', () => {
    const config = plugin.Config({ write: [{ path: workspace }] })
    assert.deepEqual(config.write, [{ path: workspace, verbs: ['status'], canPush: false }])
  })
})

describe('multi_repo_status', () => {
  test('summarizes every repository of the workspace', async () => {
    const value = await callTool(mounted.tools, 'multi_repo_status', {})
    const names = value.repositories.map((row) => row.name).sort()
    assert.deepEqual(names, ['alpha', 'beta', 'linked'])
    assert.equal(value.total, 3)
    assert.equal(value.dirty, 1)
    assert.equal(value.failing, 0)

    const alpha = value.repositories.find((row) => row.name === 'alpha')
    assert.equal(alpha.branch, 'main')
    assert.equal(alpha.clean, true)

    const beta = value.repositories.find((row) => row.name === 'beta')
    assert.equal(beta.clean, false)
    assert.equal(beta.unstaged, 1)
    assert.equal(beta.untracked, 1)

    // The symlinked entry stays addressable from inside the workspace: its path is
    // the canonical workspace path of the link, while git reports the link target.
    const linked = value.repositories.find((row) => row.name === 'linked')
    assert.equal(linked.path, join(await realpath(workspace), 'linked'))
    assert.equal(linked.branch, 'main')
    assert.equal(linked.error, undefined)

    assert.match(value.summary, /3 repositories/)
    assert.match(value.summary, /beta \[modified 1, untracked 1\]: main/)
  })

  test('filters by repository name', async () => {
    const value = await callTool(mounted.tools, 'multi_repo_status', { paths: ['beta'] })
    assert.deepEqual(value.repositories.map((row) => row.name), ['beta'])
    assert.equal(value.repositories[0].lastCommit, 'beta first')
  })

  test('details include the last commit', async () => {
    const value = await callTool(mounted.tools, 'multi_repo_status', { details: true })
    const alpha = value.repositories.find((row) => row.name === 'alpha')
    assert.equal(alpha.lastCommit, 'alpha second')
    assert.match(alpha.lastCommitDate, /^\d{4}-\d{2}-\d{2}T/)
  })

  test('refuses a Session outside the workspace roots', async () => {
    const outside = createTestContext({ cwd: () => base })
    const fiber = outside.ctx.plugin(plugin, { roots: [workspace], include: [] })
    await fiber
    await assert.rejects(callTool(outside.tools, 'multi_repo_status', {}), /outside this workspace/)
    await fiber.dispose()
  })
})

describe('multi_repo_inspect', () => {
  test('lists recent commits and the working-tree diffstat', async () => {
    const value = await callTool(mounted.tools, 'multi_repo_inspect', { repository: 'beta' })
    assert.equal(value.name, 'beta')
    assert.equal(value.branch, 'main')
    assert.equal(value.commits.length, 1)
    assert.equal(value.commits[0].subject, 'beta first')
    assert.match(value.diffstat, /README\.md/)
    assert.match(value.diffCommand, /git -C .*beta.* diff HEAD --stat/)
    assert.match(value.summary, /Working tree: modified 1, untracked 1/)
  })

  test('accepts a directory inside the workspace as the repository reference', async () => {
    const value = await callTool(mounted.tools, 'multi_repo_inspect', { repository: join(workspace, 'alpha') })
    assert.equal(value.name, 'alpha')
    assert.equal(value.commits[0].subject, 'alpha second')
    assert.equal(value.diffstat, undefined)
  })

  test('rejects an unknown repository', async () => {
    await assert.rejects(callTool(mounted.tools, 'multi_repo_inspect', { repository: 'nope' }), /no repository matches/)
  })

  test('rejects an argument the schema requires to be an integer', async () => {
    await assert.rejects(callTool(mounted.tools, 'multi_repo_inspect', { repository: 'beta', logCount: 'many' }), /logCount/)
  })
})

describe('multi_repo_write', () => {
  test('status reports reads and refuses a read-only repository', async () => {
    const value = await callTool(mounted.tools, 'multi_repo_status', {})
    const alpha = value.repositories.find((row) => row.name === 'alpha')
    const beta = value.repositories.find((row) => row.name === 'beta')
    assert.equal(alpha.access, 'read')
    assert.deepEqual(alpha.verbs, [])
    assert.equal(beta.access, 'write')
    assert.deepEqual(beta.verbs, ['status', 'commit'])
    assert.match(value.summary, /alpha \[clean\]: main \(read\)/)
    assert.match(value.summary, /Access: 2 read-only, 1 writable/)

    const rejected = await callTool(mounted.tools, 'multi_repo_write', { verb: 'status', repositories: ['alpha'] })
    assert.equal(rejected.results[0].ok, false)
    assert.match(rejected.results[0].error, /read-only/)
  })

  test('a granted status verb reports the repository state', async () => {
    const value = await callTool(mounted.tools, 'multi_repo_write', { verb: 'status', repositories: ['beta'] })
    assert.equal(value.results[0].ok, true)
    assert.match(value.results[0].output, /main · 2 change\(s\)/)
  })

  test('refuses a verb the row did not grant', async () => {
    // beta only received status and commit; push was never granted to it.
    const value = await callTool(mounted.tools, 'multi_repo_write', { verb: 'push', repositories: ['beta'] })
    assert.equal(value.results[0].ok, false)
    assert.match(value.results[0].error, /read-only and does not accept "push"/)
  })

  test('commit requires a message and refuses a clean tree', async () => {
    await assert.rejects(
      callTool(mounted.tools, 'multi_repo_write', { verb: 'commit', repositories: ['beta'] }),
      /requires a non-empty message/,
    )
    await createRepository(join(workspace, 'epsilon'))
    const context = createTestContext({ cwd: () => workspace })
    const fiber = context.ctx.plugin(plugin, { roots: [workspace], include: [], write: [{ path: workspace, verbs: ['commit'] }] })
    await fiber
    const value = await callTool(context.tools, 'multi_repo_write', { verb: 'commit', repositories: ['epsilon'], message: 'nothing' })
    assert.equal(value.results[0].ok, false)
    assert.match(value.results[0].error, /nothing to commit/)
    await fiber.dispose()
  })

  test('commits staged and untracked changes, with hooks enabled', async () => {
    await createRepository(join(workspace, 'zeta'))
    const repo = join(workspace, 'zeta')
    // A pre-commit hook proves hooks run for an explicit commit.
    await writeFile(join(repo, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\necho ran >> .git/hook-ran\nexit 0\n', { mode: 0o755 })
    await writeFile(join(repo, 'new.txt'), 'new\n')
    const context = createTestContext({ cwd: () => workspace })
    const fiber = context.ctx.plugin(plugin, { roots: [workspace], include: [], write: [{ path: repo, verbs: ['commit'] }] })
    await fiber
    const value = await callTool(context.tools, 'multi_repo_write', { verb: 'commit', repositories: ['zeta'], message: 'feat: agent commit' })
    assert.equal(value.results[0].ok, true, value.results[0].error)
    const log = await git(repo, 'log', '-1', '--format=%s %an')
    assert.match(log, /feat: agent commit DeepSeek Harness/)
    assert.match(await readFile(join(repo, '.git', 'hook-ran'), 'utf8'), /ran/)
    await fiber.dispose()
  })

  test('push is refused unless the row also sets canPush', async () => {
    const context = createTestContext({ cwd: () => workspace })
    const fiber = context.ctx.plugin(plugin, { roots: [workspace], include: [], write: [{ path: workspace, verbs: ['push'] }] })
    await fiber
    const value = await callTool(context.tools, 'multi_repo_write', { verb: 'push', repositories: ['alpha'] })
    assert.equal(value.results[0].ok, false)
    assert.match(value.results[0].error, /canPush/)
    await fiber.dispose()
  })

  test('push refuses a dirty tree so only the inspected commit is pushed', async () => {
    const context = createTestContext({ cwd: () => workspace })
    const fiber = context.ctx.plugin(plugin, { roots: [workspace], include: [], write: [{ path: workspace, verbs: ['push'], canPush: true }] })
    await fiber
    const value = await callTool(context.tools, 'multi_repo_write', { verb: 'push', repositories: ['beta'] })
    assert.equal(value.results[0].ok, false)
    assert.match(value.results[0].error, /not clean/)
    await fiber.dispose()
  })

  test('push a clean branch to its upstream in a bare remote', async () => {
    const remote = join(base, 'remotes', 'delta.git')
    await mkdir(remote, { recursive: true })
    await git(remote, 'init', '--bare', '--quiet', '-b', 'main')
    const repo = join(workspace, 'delta')
    await createRepository(repo)
    await git(repo, 'remote', 'add', 'origin', remote)
    await git(repo, 'push', '--quiet', '-u', 'origin', 'main')
    await writeFile(join(repo, 'b.txt'), 'b\n')
    await git(repo, 'add', '.')
    await git(repo, 'commit', '--quiet', '-m', 'local ahead')
    const context = createTestContext({ cwd: () => workspace })
    const fiber = context.ctx.plugin(plugin, { roots: [workspace], include: [], write: [{ path: repo, verbs: ['push'], canPush: true }] })
    await fiber
    const value = await callTool(context.tools, 'multi_repo_write', { verb: 'push', repositories: ['delta'] })
    assert.equal(value.results[0].ok, true, value.results[0].error)
    assert.equal((await git(remote, 'rev-parse', 'main')).trim(), (await git(repo, 'rev-parse', 'HEAD')).trim())
    await fiber.dispose()
  })
})

describe('unusable configuration', () => {
  test('a plugin with no existing root fails loudly', async () => {
    const context = createTestContext({ cwd: () => workspace })
    const fiber = context.ctx.plugin(plugin, { roots: [join(base, 'missing')], include: [] })
    await fiber
    await assert.rejects(callTool(context.tools, 'multi_repo_status', {}), /no usable repository roots/)
    await fiber.dispose()
  })
})

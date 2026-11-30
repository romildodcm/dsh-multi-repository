/**
 * Model-facing tools over the workspace repository registry.
 *
 * Three tools are registered:
 *
 * - `multi_repo_status` answers "what is going on across my repositories?" in one
 *   call: one compact row per repository with branch, tracking, ahead/behind,
 *   dirty/untracked counts and the access the configuration grants it. Results
 *   are cached until a repository index changes.
 * - `multi_repo_inspect` answers "tell me more about this one repository": recent
 *   commits plus a bounded diffstat of the working tree changes.
 * - `multi_repo_write` runs **one** explicit Git command (`status`, `commit` or
 *   `push`) on repositories whose access policy grants that verb. It never runs
 *   on its own, never runs a batch discovery, and every call names the verb and
 *   the repositories it touches.
 *
 * Every tool refuses a calling Session whose working directory lies outside the
 * workspace roots, so a Session opened elsewhere cannot read the repository set.
 *
 * @module @lattes/dsh-plugin-multi-repository/tools
 */

import { realpath } from 'node:fs/promises'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { Context } from '@deepseek-ai/cordis'
import type { CommandRunner } from './git.js'
import { runGit } from './git.js'
import type { WriteVerb } from './access.js'
import { readOnlyRefusal } from './access.js'
import { compare } from './paths.js'
import { firstLine, parseStatus } from './registry.js'
import type { RepositoryEntry, RepositoryRegistry, RepositorySnapshot } from './registry.js'

/** Services and host facts the tools need. */
export interface ToolDependencies {
  readonly registry: RepositoryRegistry
  readonly workingDirectory: {
    ensure(agent: unknown, signal: AbortSignal): Promise<string>
  }
  readonly subprocess: CommandRunner
  readonly gitCommand: string
  readonly defaultLogCount: number
  readonly maxLogCount: number
  /** Configured write paths that additionally allow `push` (the verb is opt-in twice). */
  readonly canPush?: ReadonlySet<string>
}

/** Maximum number of repositories a status row count reports individually. */
const REPORTED_CHANGE_FILES = 8

/**
 * Register both tools on a context that provides the tool registry.
 *
 * @param ctx - context owning `tools`; also used for the working-directory and file policy.
 * @param dependencies - registry and host facts.
 */
export function applyTools(ctx: Context, dependencies: ToolDependencies): void {
  const { registry } = dependencies

  /** Resolve the calling Session's directory and enforce the workspace boundary. */
  const callerDirectory = async (agent: unknown, signal: AbortSignal): Promise<string> => {
    if (agent === undefined) throw new Error('this tool requires a calling agent Session')
    // Resolve the workspace before comparing, so a first call both prepares the
    // roots and enforces the boundary (a root that vanished is reported here).
    await registry.prepare()
    const requested = await dependencies.workingDirectory.ensure(agent, signal)
    // Compare canonical paths: /var is a symlink to /private/var on macOS.
    const directory = await resolveSessionDirectory(requested, signal)
    if (!registry.containsDirectory(directory)) {
      throw new Error(
        `multi-repository: ${JSON.stringify(directory)} is outside this workspace (${registry.ownedRoots
          .map((root) => JSON.stringify(root.path))
          .join(', ')}); open a Session whose directory is inside the workspace to read its repositories`,
      )
    }
    return directory
  }

  ctx.tools.register(
    defineTool({
      name: 'multi_repo_status',
      description:
        'Summarize every repository of this multi-repository workspace in one call: branch, upstream tracking, commits ' +
        'ahead/behind, staged/unstaged/untracked counts, and why an entry could not be read. Use it before cross-repository ' +
        'work to see where changes live across all repositories; read a file or diff with the usual tools afterwards. ' +
        'Results are cached until a repository index or HEAD changes; pass refresh to force a new scan. A directory outside ' +
        'the workspace is refused.',
      parameters: {
        refresh: {
          type: 'boolean',
          description: 'Force a new scan instead of reusing the cached one.',
        },
        paths: {
          type: 'array',
          items: { type: 'string' },
          description: 'Restrict the answer to these repository names or directories.',
        },
        details: {
          type: 'boolean',
          description: 'Include the last commit subject and date for each repository.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            summary: { type: 'string', required: true },
            scannedAt: { type: 'string', required: true },
            total: { type: 'integer', required: true },
            dirty: { type: 'integer', required: true },
            failing: { type: 'integer', required: true },
            repositories: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  name: { type: 'string', required: true },
                  path: { type: 'string', required: true },
                  kind: { type: 'string', required: true },
                  branch: { type: 'string', required: true },
                  upstream: { type: 'string' },
                  ahead: { type: 'integer', required: true },
                  behind: { type: 'integer', required: true },
                  staged: { type: 'integer', required: true },
                  unstaged: { type: 'integer', required: true },
                  untracked: { type: 'integer', required: true },
                  conflicted: { type: 'integer', required: true },
                  detached: { type: 'boolean', required: true },
                  headLocked: { type: 'boolean', required: true },
                  clean: { type: 'boolean', required: true },
                  access: { type: 'string', required: true, enum: ['read', 'write'] },
                  verbs: { type: 'array', required: true, items: { type: 'string' } },
                  lastCommit: { type: 'string' },
                  lastCommitDate: { type: 'string' },
                  error: { type: 'string' },
                },
              },
            },
          },
        },
        render: (_args, value) => [{ type: 'text', text: value.summary }],
      },
      async execute(args, exec) {
        const directory = await callerDirectory(exec.agent, exec.signal)
        const scan = await registry.scan(exec.signal, { refresh: args.refresh === true })
        let rows = scan.repositories
        if (args.paths !== undefined && args.paths.length > 0) {
          const wanted = new Set<RepositoryEntry>()
          for (const reference of args.paths) {
            const entry = await registry.find(reference, directory, exec.signal)
            if (entry !== undefined) wanted.add(entry)
          }
          rows = rows.filter((row) => wanted.has(row.repository))
        }
        const detailed = args.details === true || args.paths !== undefined
        const enriched = detailed
          ? await mapLimit(rows, 4, async (row) => {
              if (row.error !== undefined) return row
              const detail = await registry.probe(row.repository, exec.signal, true)
              return { ...row, lastCommit: detail.lastCommit, lastCommitDate: detail.lastCommitDate }
            })
          : rows
        const repositories = enriched.map(toStatusRow)
        const dirty = repositories.filter((row) => !row.clean && row.error === undefined).length
        const failing = repositories.filter((row) => row.error !== undefined).length
        return {
          summary: renderStatusSummary(scan.scannedAt, repositories, dirty, failing),
          scannedAt: scan.scannedAt,
          total: repositories.length,
          dirty,
          failing,
          repositories,
        }
      },
      presentCall: (args) => ({
        card: 'generic',
        title: 'multi_repo_status',
        rawInput: args,
      }),
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'multi_repo_inspect',
      description:
        'Inspect one repository of this multi-repository workspace: recent commits and a diffstat of its working tree ' +
        'changes (staged and unstaged), with the full `git` command to run for the real diff. Name the repository by its ' +
        'folder name or by a directory inside the workspace. A directory outside the workspace is refused.',
      parameters: {
        repository: {
          type: 'string',
          required: true,
          description: 'Repository folder name, absolute path, or a directory inside the workspace.',
        },
        logCount: {
          type: 'integer',
          description: 'How many recent commits to list.',
        },
        withDiffstat: {
          type: 'boolean',
          description: 'Include the working-tree diffstat (default true).',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            summary: { type: 'string', required: true },
            name: { type: 'string', required: true },
            path: { type: 'string', required: true },
            branch: { type: 'string', required: true },
            ahead: { type: 'integer', required: true },
            behind: { type: 'integer', required: true },
            staged: { type: 'integer', required: true },
            unstaged: { type: 'integer', required: true },
            untracked: { type: 'integer', required: true },
            conflicted: { type: 'integer', required: true },
            access: { type: 'string', required: true, enum: ['read', 'write'] },
            verbs: { type: 'array', required: true, items: { type: 'string' } },
            commits: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  hash: { type: 'string', required: true },
                  subject: { type: 'string', required: true },
                  date: { type: 'string', required: true },
                },
              },
            },
            diffstat: { type: 'string' },
            diffCommand: { type: 'string', required: true },
            error: { type: 'string' },
          },
        },
        render: (_args, value) => [{ type: 'text', text: value.summary }],
      },
      async execute(args, exec) {
        const directory = await callerDirectory(exec.agent, exec.signal)
        const entry = await registry.find(args.repository, directory, exec.signal)
        if (entry === undefined) {
          throw new Error(
            `multi-repository: no repository matches ${JSON.stringify(args.repository)} in this workspace; run multi_repo_status to list them`,
          )
        }
        const snapshot = await registry.probe(entry, exec.signal)
        const count = Math.min(dependencies.maxLogCount, Math.max(1, args.logCount ?? dependencies.defaultLogCount))
        const diffCommand = `git -C ${JSON.stringify(entry.path)} diff HEAD --stat`
        if (snapshot.error !== undefined) {
          return {
            summary: `Could not read ${entry.name} (${entry.path}): ${snapshot.error}`,
            name: entry.name,
            path: entry.path,
            branch: 'unknown',
            ahead: 0,
            behind: 0,
            staged: 0,
            unstaged: 0,
            untracked: 0,
            conflicted: 0,
            access: entry.access.mode,
            verbs: [...entry.access.verbs],
            commits: [],
            diffCommand,
            error: snapshot.error,
          }
        }
        const commits: { hash: string; subject: string; date: string }[] = []
        try {
          const log = await runGit(dependencies.subprocess, {
            cwd: entry.path,
            args: ['log', `-${count}`, '--format=%h%x09%s%x09%cI'],
            signal: exec.signal,
            timeoutMs: 15_000,
            gitCommand: dependencies.gitCommand,
            acceptExitCodes: [0, 128],
          })
          if (log.exitCode === 0) {
            for (const line of log.stdout.split('\n')) {
              if (line.length === 0) continue
              const [hash = '', subject = '', date = ''] = line.split('\t')
              commits.push({ hash, subject, date })
            }
          }
        } catch (error) {
          if (exec.signal.aborted) throw error
        }
        let diffstat: string | undefined
        const changes = snapshot.changes ?? { staged: 0, unstaged: 0, untracked: 0, conflicted: 0 }
        const hasChanges = changes.staged + changes.unstaged + changes.untracked + changes.conflicted > 0
        if (hasChanges && args.withDiffstat !== false) {
          try {
            const diff = await runGit(dependencies.subprocess, {
              cwd: entry.path,
              args: ['-c', 'core.quotePath=false', 'diff', 'HEAD', '--stat', '--no-color'],
              signal: exec.signal,
              timeoutMs: 15_000,
              gitCommand: dependencies.gitCommand,
              maxBytes: 32 * 1024,
              acceptExitCodes: [0, 128],
            })
            if (diff.exitCode === 0 && diff.stdout.trim().length > 0) {
              diffstat = diff.stdout.split('\n').slice(-40).join('\n').trimEnd()
            }
          } catch (error) {
            if (exec.signal.aborted) throw error
          }
        }
        const row = toStatusRow(snapshot)
        return {
          summary: renderInspectSummary(entry, row, commits, diffstat, diffCommand),
          name: entry.name,
          path: entry.path,
          branch: row.branch,
          ahead: row.ahead,
          behind: row.behind,
          staged: row.staged,
          unstaged: row.unstaged,
          untracked: row.untracked,
          conflicted: row.conflicted,
          access: row.access,
          verbs: row.verbs,
          commits,
          ...(diffstat === undefined ? {} : { diffstat }),
          diffCommand,
        }
      },
      presentCall: (args) => ({
        card: 'generic',
        title: 'multi_repo_inspect',
        rawInput: args,
      }),
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'multi_repo_write',
      description:
        'Run ONE explicit Git command on repositories whose access policy grants it. Verbs: "status" (refresh the state), ' +
        '"commit" (stage every change, including untracked files, and commit with the given message; hooks run) and "push" ' +
        '(current branch to its upstream, or to the named remote). Nothing here runs automatically: every call names the ' +
        'verb and the repositories, and a repository that was not granted that verb in the profile configuration is refused ' +
        'by name. Read-only stays the default for everything else. Returns a short report per repository; any failure is ' +
        'reported with the Git diagnostic and the other repositories still run.',
      parameters: {
        verb: {
          type: 'string',
          required: true,
          enum: ['status', 'commit', 'push'],
          description: 'The single Git operation to run.',
        },
        repositories: {
          type: 'array',
          required: true,
          items: { type: 'string' },
          description: 'Repository names or directories. Exactly one recipient per verb.',
        },
        message: {
          type: 'string',
          description: 'Commit message; required by "commit" and ignored by the other verbs.',
        },
        remote: {
          type: 'string',
          description: 'Remote to push to; omitted means the branch upstream. Only for "push".',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            summary: { type: 'string', required: true },
            verb: { type: 'string', required: true },
            results: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  name: { type: 'string', required: true },
                  path: { type: 'string', required: true },
                  ok: { type: 'boolean', required: true },
                  output: { type: 'string' },
                  error: { type: 'string' },
                },
              },
            },
          },
        },
        render: (_args, value) => [{ type: 'text', text: value.summary }],
      },
      async execute(args, exec) {
        const directory = await callerDirectory(exec.agent, exec.signal)
        const verb = args.verb as WriteVerb
        // Rejections are collected per repository: one read-only repository must
        // not hide the state of the others, and nothing is written until every
        // named repository passed the policy.
        const targets: { entry: RepositoryEntry; snapshot?: RepositorySnapshot }[] = []
        const refused: { name: string; path: string; error: string }[] = []
        const seen = new Set<RepositoryEntry>()
        for (const reference of args.repositories) {
          const entry = await registry.find(reference, directory, exec.signal)
          if (entry === undefined) {
            refused.push({ name: reference, path: reference, error: 'no repository matches this workspace entry' })
            continue
          }
          if (seen.has(entry)) continue
          seen.add(entry)
          if (!isVerbAllowed(entry, verb, args, dependencies)) {
            const pushOnly = verb === 'push' && entry.access.mode === 'write' && entry.access.verbs.includes('push')
            refused.push({
              name: entry.name,
              path: entry.path,
              error: pushOnly
                ? 'push is disabled for this path: set canPush: true on its write row'
                : readOnlyRefusal(entry, verb),
            })
            continue
          }
          if (verb === 'push') {
            // A pushed commit must be the one the caller inspected: refuse when the
            // working tree has changes it did not see.
            const snapshot = await registry.probe(entry, exec.signal)
            const changes = snapshot.changes ?? { staged: 0, unstaged: 0, untracked: 0, conflicted: 0 }
            if (changes.staged + changes.unstaged + changes.untracked + changes.conflicted > 0) {
              refused.push({ name: entry.name, path: entry.path, error: 'working tree is not clean; commit or stash first so the pushed commit is the one you inspected' })
              continue
            }
            targets.push({ entry, snapshot })
            continue
          }
          targets.push({ entry })
        }
        if (args.verb === 'commit' && (typeof args.message !== 'string' || args.message.trim().length === 0)) {
          throw new Error('multi-repository: the commit verb requires a non-empty message')
        }
        registry.invalidate()
        const results: { name: string; path: string; ok: boolean; output?: string; error?: string }[] = []
        for (const { entry } of targets) {
          try {
            results.push({ name: entry.name, path: entry.path, ok: true, output: await runWrite(dependencies, entry, verb, args, exec.signal) })
          } catch (error) {
            if (exec.signal.aborted) throw error
            results.push({ name: entry.name, path: entry.path, ok: false, error: firstLine(error instanceof Error ? error.message : String(error)) })
          }
        }
        for (const item of refused) results.push({ ...item, ok: false })
        registry.invalidate()
        return {
          summary: renderWriteSummary(verb, results),
          verb,
          results,
        }
      },
      presentCall: (args) => ({
        card: 'generic',
        title: 'multi_repo_write',
        rawInput: args,
      }),
    }),
  )
}

/** Whether the policy grants a verb on an entry. */
function isVerbAllowed(entry: RepositoryEntry, verb: WriteVerb, _args: { remote?: string }, dependencies: ToolDependencies): boolean {
  if (!entry.access.verbs.includes(verb)) return false
  if (verb !== 'push') return true
  // Push is granted twice: the verb in the row and `canPush: true` on that row.
  return isPushAllowed(entry, dependencies)
}

/** Whether the write row that granted the entry also allows pushing. */
function isPushAllowed(entry: RepositoryEntry, dependencies: ToolDependencies): boolean {
  const grantedBy = entry.access.grantedBy
  if (grantedBy === undefined) return false
  return dependencies.canPush?.has(grantedBy) === true
}

/** Run one granted verb and render its short outcome. */
async function runWrite(
  dependencies: ToolDependencies,
  entry: RepositoryEntry,
  verb: WriteVerb,
  args: { message?: string },
  signal: AbortSignal,
): Promise<string> {
  const common = { cwd: entry.path, signal, timeoutMs: 60_000, gitCommand: dependencies.gitCommand, hooks: true }
  if (verb === 'status') {
    const outcome = await runGit(dependencies.subprocess, {
      ...common,
      args: ['status', '--porcelain=v2', '--branch', '--untracked-files=normal', '--no-renames'],
    })
    const parsed = parseStatus(outcome.stdout)
    const changes = parsed.changes
    const dirty = changes.staged + changes.unstaged + changes.untracked + changes.conflicted
    return `${parsed.branch} · ${dirty === 0 ? 'clean' : `${dirty} change(s)`} · ↑${parsed.ahead} ↓${parsed.behind}`
  }
  if (verb === 'commit') {
    const message = args.message ?? ''
    await runGit(dependencies.subprocess, { ...common, args: ['add', '-A'] })
    const staged = await runGit(dependencies.subprocess, { ...common, args: ['diff', '--cached', '--name-only'] })
    if (staged.stdout.trim().length === 0) {
      throw new Error('nothing to commit: the working tree has no changes')
    }
    // Hooks run, and a non-interactive identity keeps the commit attributable.
    const outcome = await runGit(dependencies.subprocess, {
      ...common,
      args: ['commit', '-F', '-'],
      stdin: message,
      env: {
        GIT_EDITOR: 'true',
        GIT_AUTHOR_NAME: 'DeepSeek Harness',
        GIT_AUTHOR_EMAIL: 'deepseek-harness@localhost',
      },
    })
    const head = await runGit(dependencies.subprocess, { ...common, args: ['log', '-1', '--format=%h %s'] })
    return `${head.stdout.trim()}\n${outcome.stdout.trim().split('\n').slice(0, 3).join('\n')}`
  }
  // push
  const branch = await runGit(dependencies.subprocess, { ...common, hooks: false, args: ['rev-parse', '--abbrev-ref', 'HEAD'] })
  const name = branch.stdout.trim()
  const upstream = await runGit(dependencies.subprocess, {
    ...common,
    hooks: false,
    args: ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'],
    acceptExitCodes: [0, 128],
  })
  if (upstream.exitCode !== 0 || name === 'HEAD') {
    throw new Error('push needs a branch with an upstream: create the tracking branch first (git push -u) in the terminal')
  }
  const outcome = await runGit(dependencies.subprocess, {
    ...common,
    hooks: false,
    args: ['push', '--no-verify', upstream.stdout.trim().split('/')[0] ?? 'origin', name],
  })
  return outcome.stdout.trim().length > 0 ? outcome.stdout.trim() : outcome.stderr.trim()
}

/** Compose the model-facing write report. */
function renderWriteSummary(verb: WriteVerb, results: readonly { name: string; ok: boolean; output?: string; error?: string }[]): string {
  const succeeded = results.filter((item) => item.ok).length
  const lines = [`multi_repo_write ${verb}: ${succeeded}/${results.length} succeeded`]
  for (const item of results) {
    if (!item.ok) {
      lines.push(`- ${item.name}: refused or failed — ${item.error ?? 'unknown error'}`)
      continue
    }
    const detail = (item.output ?? '').split('\n').filter((line) => line.length > 0).slice(0, 3)
    lines.push(`- ${item.name}: ok${detail.length > 0 ? ` — ${detail.join(' | ')}` : ''}`)
  }
  return lines.join('\n')
}

/**
 * Canonicalize the Session directory when it exists.
 *
 * @param directory - directory reported by the working-directory service.
 * @param signal - caller cancellation.
 * @returns the canonical directory, or the reported one when it cannot be resolved.
 */
async function resolveSessionDirectory(directory: string, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted()
  try {
    return await realpath(directory)
  } catch {
    return directory
  }
}

/** Wire shape of one status row. */
interface StatusRow {
  name: string
  path: string
  kind: string
  branch: string
  upstream?: string
  ahead: number
  behind: number
  staged: number
  unstaged: number
  untracked: number
  conflicted: number
  detached: boolean
  headLocked: boolean
  clean: boolean
  access: 'read' | 'write'
  verbs: string[]
  lastCommit?: string
  lastCommitDate?: string
  error?: string
}

/** Map a snapshot to the declared wire shape, dropping undeclared keys. */
function toStatusRow(snapshot: RepositorySnapshot): StatusRow {
  const changes = snapshot.changes ?? { staged: 0, unstaged: 0, untracked: 0, conflicted: 0 }
  const clean = changes.staged + changes.unstaged + changes.untracked + changes.conflicted === 0
  return {
    name: snapshot.repository.name,
    path: snapshot.repository.path,
    kind: snapshot.repository.kind,
    branch: snapshot.branch ?? 'unknown',
    ...(snapshot.upstream === undefined ? {} : { upstream: snapshot.upstream }),
    ahead: snapshot.ahead ?? 0,
    behind: snapshot.behind ?? 0,
    staged: changes.staged,
    unstaged: changes.unstaged,
    untracked: changes.untracked,
    conflicted: changes.conflicted,
    detached: snapshot.detached === true,
    headLocked: snapshot.headLocked === true,
    clean,
    access: snapshot.repository.access.mode,
    verbs: [...snapshot.repository.access.verbs],
    ...(snapshot.lastCommit === undefined ? {} : { lastCommit: snapshot.lastCommit }),
    ...(snapshot.lastCommitDate === undefined ? {} : { lastCommitDate: snapshot.lastCommitDate }),
    ...(snapshot.error === undefined ? {} : { error: snapshot.error }),
  }
}

/** Compose the model-facing status rendering. */
function renderStatusSummary(scannedAt: string, rows: readonly StatusRow[], dirty: number, failing: number): string {
  const lines: string[] = []
  const header =
    `${rows.length} repositories · ${dirty} with changes · ${failing} unreadable · scanned ${scannedAt}`
  lines.push(header)
  lines.push('')
  const sorted = [...rows].sort((a, b) => compare(a.name, b.name))
  for (const row of sorted) {
    if (row.error !== undefined) {
      lines.push(`- ${row.name}: ERROR ${row.error}`)
      continue
    }
    const parts: string[] = [row.branch]
    if (row.ahead > 0 || row.behind > 0) parts.push(`↑${row.ahead} ↓${row.behind}`)
    const changeBits: string[] = []
    if (row.staged > 0) changeBits.push(`staged ${row.staged}`)
    if (row.unstaged > 0) changeBits.push(`modified ${row.unstaged}`)
    if (row.untracked > 0) changeBits.push(`untracked ${row.untracked}`)
    if (row.conflicted > 0) changeBits.push(`conflicts ${row.conflicted}`)
    const state = changeBits.length === 0 ? 'clean' : changeBits.slice(0, REPORTED_CHANGE_FILES).join(', ')
    let line = `- ${row.name} [${state}]: ${parts.join(' ')}`
    line += accessTag(row)
    if (row.lastCommit !== undefined) line += ` — "${row.lastCommit}"${row.lastCommitDate === undefined ? '' : ` (${row.lastCommitDate.slice(0, 10)})`}`
    lines.push(line)
  }
  const aheadTotal = rows.reduce((sum, row) => sum + row.ahead, 0)
  const behindTotal = rows.reduce((sum, row) => sum + row.behind, 0)
  if (aheadTotal + behindTotal > 0) lines.push('', `Totals pending push/pull: ↑${aheadTotal} ↓${behindTotal}`)
  const writable = rows.filter((row) => row.access === 'write').length
  lines.push('', `Access: ${rows.length - writable} read-only, ${writable} writable (explicit commands only)`)
  return lines.join('\n')
}

/**
 * Access tag appended to a status row.
 *
 * @param row - one status row.
 * @returns `` (read-only) or the granted verbs.
 */
export function accessTag(row: { access: 'read' | 'write'; verbs: readonly string[] }): string {
  return row.access === 'read' ? ' (read)' : ` (write: ${row.verbs.join(', ')})`
}

/** Compose the model-facing single-repository rendering. */
function renderInspectSummary(
  entry: RepositoryEntry,
  row: StatusRow,
  commits: readonly { hash: string; subject: string; date: string }[],
  diffstat: string | undefined,
  diffCommand: string,
): string {
  const lines: string[] = []
  const changeBits: string[] = []
  if (row.staged > 0) changeBits.push(`staged ${row.staged}`)
  if (row.unstaged > 0) changeBits.push(`modified ${row.unstaged}`)
  if (row.untracked > 0) changeBits.push(`untracked ${row.untracked}`)
  if (row.conflicted > 0) changeBits.push(`conflicts ${row.conflicted}`)
  lines.push(`${entry.name} (${entry.path}) — ${row.branch}${row.ahead > 0 || row.behind > 0 ? ` ↑${row.ahead} ↓${row.behind}` : ''}`)
  lines.push(`Working tree: ${changeBits.length === 0 ? 'clean' : changeBits.join(', ')}`)
  lines.push(`Access: ${accessTag(row).trim()}`)
  if (commits.length > 0) {
    lines.push('', 'Recent commits:')
    for (const commit of commits) lines.push(`- ${commit.hash} ${commit.subject} (${commit.date.slice(0, 10)})`)
  }
  if (diffstat !== undefined) {
    lines.push('', 'Diffstat:', diffstat)
  }
  lines.push('', `Full diff: ${diffCommand}`)
  return lines.join('\n')
}

/** Map with bounded concurrency, preserving input order. */
async function mapLimit<T, R>(items: readonly T[], limit: number, mapper: (item: T) => Promise<R>): Promise<R[]> {
  const output: R[] = Array.from({ length: items.length })
  let cursor = 0
  const worker = async () => {
    while (cursor < items.length) {
      const index = cursor++
      const item = items[index]
      if (item === undefined) continue
      output[index] = await mapper(item)
    }
  }
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, worker))
  return output
}

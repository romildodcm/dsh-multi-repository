/**
 * Model-facing tools over the workspace repository registry.
 *
 * Two tools are registered:
 *
 * - `multi_repo_status` answers "what is going on across my repositories?" in one
 *   call: one compact row per repository with branch, tracking, ahead/behind and
 *   dirty/untracked counts. Results are cached until a repository index changes.
 * - `multi_repo_inspect` answers "tell me more about this one repository": recent
 *   commits plus a bounded diffstat of the working tree changes.
 *
 * Both tools refuse a calling Session whose working directory lies outside the
 * workspace roots, so a Session opened elsewhere cannot read the repository set.
 *
 * @module @lattes/dsh-plugin-multi-repository/tools
 */

import { realpath } from 'node:fs/promises'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { Context } from '@deepseek-ai/cordis'
import type { CommandRunner } from './git.js'
import { runGit } from './git.js'
import { compare } from './paths.js'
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
    if (row.lastCommit !== undefined) line += ` — "${row.lastCommit}"${row.lastCommitDate === undefined ? '' : ` (${row.lastCommitDate.slice(0, 10)})`}`
    lines.push(line)
  }
  const aheadTotal = rows.reduce((sum, row) => sum + row.ahead, 0)
  const behindTotal = rows.reduce((sum, row) => sum + row.behind, 0)
  if (aheadTotal + behindTotal > 0) lines.push('', `Totals pending push/pull: ↑${aheadTotal} ↓${behindTotal}`)
  return lines.join('\n')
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

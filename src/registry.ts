/**
 * Workspace repository registry: roots, per-root repository resolution, and the
 * cached workspace scan.
 *
 * The registry is owned by the `multi-repository` host plugin (see `index.ts`).
 * It answers two questions for the rest of the plugin:
 *
 * - which repositories belong to this workspace (explicit entries first, then the
 *   repository units found directly below each configured root) and what access
 *   policy each one carries (see `access.ts`), and
 * - what is their current Git situation (branch, tracking, ahead/behind, dirty
 *   counts, recent commits), computed with bounded concurrent `git` calls.
 *
 * @module @lattes/dsh-plugin-multi-repository/registry
 */

import { stat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import type { AccessRule, RepositoryAccess } from './access.js'
import { accessOf } from './access.js'
import type { CommandRunner } from './git.js'
import { runGit } from './git.js'
import {
  canonicalDirectory,
  compare,
  discoverRepositories,
  displayName,
  isInside,
} from './paths.js'

/** Kind of repository unit discovered in a root. */
export type RepositoryKind = 'git'

/** One repository unit of the workspace. */
export interface RepositoryEntry {
  /** Stable identity: the canonical absolute path. */
  readonly path: string
  /** Display name: the final path segment. */
  readonly name: string
  /** Kind of unit: a checkout or worktree (`git`), or a manifest-only pnpm workspace. */
  readonly kind: RepositoryKind
  /** Canonical root that owns the entry. */
  readonly root: string
  /** Whether the entry was named explicitly in the plugin configuration. */
  readonly explicit: boolean
  /** Access the plugin configuration grants on this repository. */
  readonly access: RepositoryAccess
}

/** Git state of one repository unit. */
export interface RepositorySnapshot {
  /** Entry the snapshot describes. */
  readonly repository: RepositoryEntry
  /** Git top level of the working tree, when the unit lives in one. */
  readonly repositoryRoot?: string
  /** Current branch, or a detached description. */
  readonly branch?: string
  /** Whether HEAD is detached. */
  readonly detached?: boolean
  /** Upstream branch, when configured. */
  readonly upstream?: string
  /** Commits ahead of the upstream. */
  readonly ahead?: number
  /** Commits behind the upstream. */
  readonly behind?: number
  /** Split counts of the working tree changes. */
  readonly changes?: { staged: number; unstaged: number; untracked: number; conflicted: number }
  /** Subject of the most recent commit. */
  readonly lastCommit?: string
  /** ISO-8601 date of the most recent commit. */
  readonly lastCommitDate?: string
  /** Another worktree (or a subdirectory rule) detached this checkout's HEAD. */
  readonly headLocked?: boolean
  /** Why the state could not be read, when it could not. */
  readonly error?: string
}

/** Result of one workspace scan. */
export interface WorkspaceScan {
  /** One snapshot per repository unit. */
  readonly repositories: readonly RepositorySnapshot[]
  /** Time the scan finished, as an ISO-8601 string. */
  readonly scannedAt: string
}

/** Configuration accepted by the registry service. */
export interface RepositoryRegistryConfig {
  /** Directories whose direct children are workspace repositories. */
  readonly roots: readonly string[]
  /** Additional repository directories named explicitly. */
  readonly include: readonly string[]
  /** Maximum concurrent Git probes. */
  readonly concurrency: number
  /** Deadline for one Git command. */
  readonly gitTimeoutMs: number
  /** Per-repository write grants; empty (or absent) makes every repository read-only. */
  readonly write?: readonly AccessRule[]
}

/** Dependencies the registry needs from its composing host. */
export interface RegistryDependencies {
  readonly subprocess: CommandRunner
  readonly gitCommand: string
  readonly log: (level: 'debug' | 'info' | 'warn', message: string) => void
}

/** A root prepared for use: canonical, existing, and carrying its repository entries. */
interface PreparedRoot {
  readonly path: string
  readonly label: string
}

/** Parse `git status --porcelain=v2 --branch` into a snapshot. */
export function parseStatus(porcelain: string): {
  branch: string
  detached: boolean
  upstream?: string
  ahead: number
  behind: number
  changes: { staged: number; unstaged: number; untracked: number; conflicted: number }
  headLocked: boolean
} {
  let branch = 'HEAD'
  let detached = false
  let headLocked = false
  let upstream: string | undefined
  let ahead = 0
  let behind = 0
  const changes = { staged: 0, unstaged: 0, untracked: 0, conflicted: 0 }
  for (const line of porcelain.split('\n')) {
    if (line.length === 0) continue
    if (line.startsWith('# branch.head ')) {
      const value = line.slice('# branch.head '.length)
      if (value === '(detached)') detached = true
      else branch = value
      continue
    }
    if (line.startsWith('# branch.upstream ')) {
      upstream = line.slice('# branch.upstream '.length)
      continue
    }
    if (line.startsWith('# branch.ab ')) {
      const match = /^\+(\d+) -(\d+)$/.exec(line.slice('# branch.ab '.length))
      if (match !== null) {
        ahead = Number(match[1])
        behind = Number(match[2])
      }
      continue
    }
    if (line.startsWith('# branch.head-locked')) {
      headLocked = true
      continue
    }
    if (line.startsWith('# ')) continue
    const kind = line[0]
    if (kind === '?') {
      changes.untracked += 1
      continue
    }
    if (kind === 'u') {
      changes.conflicted += 1
      continue
    }
    if (kind === '1' || kind === '2') {
      const xy = line.slice(2, 4)
      const staged = xy[0] !== '.' && xy[0] !== '?'
      const unstaged = xy[1] !== '.' && xy[1] !== '?'
      if (staged) changes.staged += 1
      if (unstaged) changes.unstaged += 1
      continue
    }
  }
  return { branch, detached, upstream, ahead, behind, changes, headLocked }
}

/**
 * Owns the workspace repository list and its Git probing.
 *
 * Construct one per composing host, call {@link dispose} when the host unloads.
 */
export class RepositoryRegistry {
  private readonly dependencies: RegistryDependencies
  private readonly config: RepositoryRegistryConfig
  private roots: readonly PreparedRoot[] = []
  private entries: readonly RepositoryEntry[] = []
  private prepared: Promise<void> | undefined
  private scanCache: { key: string; value: Promise<WorkspaceScan> } | undefined

  constructor(config: RepositoryRegistryConfig, dependencies: RegistryDependencies) {
    this.config = config
    this.dependencies = dependencies
  }

  /** Canonical roots this workspace grants access to. */
  get ownedRoots(): readonly PreparedRoot[] {
    return this.roots
  }

  /** Repository units of the workspace as of the last resolution. */
  get repositories(): readonly RepositoryEntry[] {
    return this.entries
  }

  /** Whether a directory lies inside one of the workspace roots. */
  containsDirectory(directory: string): boolean {
    return this.roots.some((root) => isInside(root.path, directory))
  }

  /** The root containing a directory, when the directory is inside the workspace. */
  rootOf(directory: string): PreparedRoot | undefined {
    return [...this.roots].sort((a, b) => b.path.length - a.path.length).find((root) => isInside(root.path, directory))
  }

  /** Resolve roots and entries; repeatable after a failure. */
  prepare(): Promise<void> {
    this.prepared ??= this.resolve()
    return this.prepared
  }

  private async resolve(): Promise<void> {
    const roots: PreparedRoot[] = []
    for (const configured of this.config.roots) {
      const resolved = await resolveRoot(configured)
      if (resolved === undefined) {
        this.dependencies.log('warn', `multi-repository: root ${JSON.stringify(configured)} does not exist and is ignored`)
        continue
      }
      if (roots.some((root) => root.path === resolved)) continue
      roots.push({ path: resolved, label: displayName(resolved) })
    }
    if (roots.length === 0) throw new Error('multi-repository: no usable repository roots; config.roots must name at least one existing directory')
    this.roots = Object.freeze(roots)

    const entries = new Map<string, RepositoryEntry>()
    const owners = new Map<string, string>()
    const explicitPaths: string[] = []
    for (const configured of this.config.include) {
      const resolved = await resolveRoot(configured)
      if (resolved === undefined) {
        this.dependencies.log('warn', `multi-repository: include ${JSON.stringify(configured)} does not exist and is ignored`)
        continue
      }
      explicitPaths.push(resolved)
    }
    for (const candidate of [...roots.map((root) => root.path), ...explicitPaths]) {
      const owner = this.rootOf(candidate) ?? roots.find((root) => root.path === candidate)
      if (owner === undefined) continue
      const explicit = explicitPaths.includes(candidate)
      for (const path of explicit ? [candidate] : await discoverRepositories(candidate)) {
        const holder = owners.get(path)
        if (holder !== undefined) continue
        // A symlinked entry is owned through the directory the caller names when
        // that directory is inside the workspace, even when the repository itself
        // lives elsewhere.
        if (this.rootOf(path) === undefined && !explicit && !isInside(candidate, path)) continue
        owners.set(path, owner.path)
        // The policy is resolved once, here: a repository that is not granted keeps
        // the default read-only access.
        const entry: RepositoryEntry = {
          path,
          name: displayName(path),
          kind: 'git',
          root: owner.path,
          explicit,
          access: accessOf(
            { path, name: displayName(path), kind: 'git', root: owner.path, explicit } as RepositoryEntry,
            this.config.write ?? [],
          ),
        }
        entries.set(path, entry)
      }
    }
    this.entries = Object.freeze(
      [...entries.values()].sort((a, b) => compare(pathKey(a, roots), pathKey(b, roots))),
    )
    this.dependencies.log('info', `multi-repository: ${this.entries.length} repositories under ${this.roots.length} root(s)`)
  }

  /** Invalidate the cached scan (called by tools after a mutation, or by a manual refresh). */
  invalidate(): void {
    this.scanCache = undefined
  }

  /**
   * Scan every workspace repository, reusing the answer while nothing changed on disk.
   *
   * @param signal - caller cancellation.
   * @param options - `refresh` forces a new scan.
   * @returns one snapshot per repository unit.
   */
  async scan(signal: AbortSignal, options: { refresh?: boolean } = {}): Promise<WorkspaceScan> {
    await this.prepare()
    const key = await this.fingerprint()
    if (!options.refresh && this.scanCache?.key === key) return this.scanCache.value
    const value = this.runScan(signal)
    this.scanCache = { key, value }
    try {
      return await value
    } catch (error) {
      this.scanCache = undefined
      throw error
    }
  }

  /** Cheap state change detector: the index stamp of every unit plus HEAD. */
  private async fingerprint(): Promise<string> {
    const parts = await Promise.all(
      this.entries.map(async (entry) => {
        const gitDirectory = join(entry.path, '.git')
        try {
          const index = await stat(join(gitDirectory, 'index'))
          const head = await stat(join(gitDirectory, 'HEAD'))
          return `${entry.path}:${index.mtimeMs}:${index.size}:${head.mtimeMs}`
        } catch {
          return `${entry.path}:none`
        }
      }),
    )
    return parts.join('|')
  }

  private async runScan(signal: AbortSignal): Promise<WorkspaceScan> {
    const entries = this.entries
    const limit = Math.max(1, this.config.concurrency)
    const output: RepositorySnapshot[] = Array.from({ length: entries.length })
    let cursor = 0
    const worker = async () => {
      while (cursor < entries.length) {
        const index = cursor++
        const entry = entries[index]
        if (entry === undefined) continue
        signal.throwIfAborted()
        output[index] = await this.probe(entry, signal)
      }
    }
    await Promise.all(Array.from({ length: Math.min(limit, entries.length) }, worker))
    return Object.freeze({ repositories: Object.freeze(output.filter((item): item is RepositorySnapshot => item !== undefined)), scannedAt: new Date().toISOString() })
  }

  /** Probe one repository unit without letting a failure abort the workspace scan. */
  async probe(entry: RepositoryEntry, signal: AbortSignal, detail = false): Promise<RepositorySnapshot> {
    try {
      const status = await runGit(this.dependencies.subprocess, {
        cwd: entry.path,
        args: ['status', '--porcelain=v2', '--branch', '--untracked-files=normal', '--no-renames'],
        signal,
        timeoutMs: this.config.gitTimeoutMs,
        gitCommand: this.dependencies.gitCommand,
      })
      const parsed = parseStatus(status.stdout)
      const repositoryRoot = await runGit(this.dependencies.subprocess, {
        cwd: entry.path,
        args: ['rev-parse', '--show-toplevel'],
        signal,
        timeoutMs: this.config.gitTimeoutMs,
        gitCommand: this.dependencies.gitCommand,
      })
      let lastCommit: string | undefined
      let lastCommitDate: string | undefined
      if (detail) {
        const log = await runGit(this.dependencies.subprocess, {
          cwd: entry.path,
          args: ['log', '-1', '--format=%s%x00%cI'],
          signal,
          timeoutMs: this.config.gitTimeoutMs,
          gitCommand: this.dependencies.gitCommand,
          acceptExitCodes: [0, 128],
        })
        if (log.exitCode === 0) {
          const [subject = '', date = ''] = log.stdout.replace(/\n$/, '').split('\u0000')
          lastCommit = subject
          lastCommitDate = date
        }
      }
      return {
        repository: entry,
        repositoryRoot: repositoryRoot.stdout.replace(/\n$/, ''),
        branch: parsed.detached ? `detached at ${parsed.branch === 'HEAD' ? 'HEAD' : parsed.branch}` : parsed.branch,
        detached: parsed.detached,
        ...(parsed.upstream === undefined ? {} : { upstream: parsed.upstream }),
        ahead: parsed.ahead,
        behind: parsed.behind,
        changes: parsed.changes,
        ...(parsed.headLocked ? { headLocked: true } : {}),
        ...(lastCommit === undefined ? {} : { lastCommit }),
        ...(lastCommitDate === undefined ? {} : { lastCommitDate }),
      }
    } catch (error) {
      if (signal.aborted) throw error
      const message = error instanceof Error ? error.message : String(error)
      return { repository: entry, error: firstLine(message) }
    }
  }

  /** Resolve one repository by name or path inside the workspace. */
  async find(reference: string, cwd: string, signal: AbortSignal): Promise<RepositoryEntry | undefined> {
    await this.prepare()
    signal.throwIfAborted()
    const wanted = reference.trim()
    if (wanted.length === 0) return undefined
    const byPath = await this.resolveReference(wanted, cwd)
    if (byPath !== undefined) {
      const exact = this.entries.find((entry) => entry.path === byPath)
      if (exact !== undefined) return exact
      // A path inside a repository selects the repository unit that owns it.
      return this.entries.find((entry) => isInside(entry.path, byPath))
    }
    const matches = this.entries.filter((entry) => entry.name === wanted || entry.path.endsWith(`/${wanted}`))
    return matches.length === 1 ? matches[0] : undefined
  }

  private async resolveReference(reference: string, cwd: string): Promise<string | undefined> {
    const candidate = isAbsolute(reference) ? reference : join(cwd, reference)
    try {
      return await canonicalDirectory(candidate)
    } catch {
      return undefined
    }
  }

  /** Drop cached work when the owning plugin unloads. */
  dispose(): void {
    this.scanCache = undefined
  }
}

/** Ordered sort key: root order first, then name. */
function pathKey(entry: RepositoryEntry, roots: readonly PreparedRoot[]): string {
  const rootIndex = roots.findIndex((root) => root.path === entry.root)
  return `${String(rootIndex).padStart(3, '0')}/${entry.name.toLowerCase()}/${entry.path}`
}

/** Classify a repository unit from what is on disk. */
/** Canonicalize a configured root, expanding `~`. */
async function resolveRoot(configured: string): Promise<string | undefined> {
  const expanded = expandHome(configured)
  if (!isAbsolute(expanded)) return undefined
  try {
    return await canonicalDirectory(expanded)
  } catch {
    return undefined
  }
}

/** Expand a leading `~` against the home directory. */
export function expandHome(path: string): string {
  if (path === '~') return process.env.HOME ?? path
  if (path.startsWith('~/')) return join(process.env.HOME ?? '', path.slice(2))
  return path
}

/** First line of a multi-line message, capped for display. */
export function firstLine(message: string): string {
  const line = message.split('\n')[0] ?? message
  return line.length > 300 ? `${line.slice(0, 297)}...` : line
}


/**
 * Canonical path and containment helpers.
 *
 * The plugin never guesses paths: every directory a caller names is resolved with
 * `fs.realpath` before it is compared, so symlinks, `..` segments and
 * case-insensitive filesystems cannot smuggle a directory past the workspace
 * boundary check.
 *
 * @module @lattes/dsh-plugin-multi-repository/paths
 */

import { readdir, realpath, stat } from 'node:fs/promises'
import { basename, isAbsolute, join, relative, sep } from 'node:path'
import { isRepositoryUnit } from './detect.js'

/**
 * Canonicalize an absolute directory path.
 *
 * @param path - path to canonicalize; relative paths are rejected.
 * @returns the canonical absolute path.
 * @throws when the path is not absolute or does not exist.
 */
export async function canonicalDirectory(path: string): Promise<string> {
  if (!isAbsolute(path)) throw new Error(`not an absolute path: ${JSON.stringify(path)}`)
  const resolved = await realpath(path)
  const info = await stat(resolved)
  if (!info.isDirectory()) throw new Error(`not a directory: ${JSON.stringify(path)}`)
  return resolved
}

/**
 * Test whether `child` equals `parent` or lies below it.
 *
 * Both arguments must already be canonical absolute paths; comparison uses the
 * platform rules (case-insensitive where the filesystem is).
 *
 * @param parent - candidate containing directory.
 * @param child - candidate contained path.
 * @returns `true` when `child` is inside `parent`.
 */
export function isInside(parent: string, child: string): boolean {
  const relation = relative(parent, child)
  if (relation === '') return true
  if (relation.startsWith('..') || isAbsolute(relation)) return false
  return !relation.split(sep).includes('..')
}

/**
 * Test whether a directory is the top level of a working tree.
 *
 * A directory is a repository root when it holds a `.git` entry — a directory for a
 * normal checkout, a file for a `git worktree` or submodule checkout. Nothing else
 * qualifies: a workspace manifest alone is not a repository, and neither is a plain
 * directory that happens to sit below a checkout.
 *
 * @param path - absolute directory to test.
 * @returns `true` when the directory is the top level of a Git working tree.
 */
export async function looksLikeRepositoryRoot(path: string): Promise<boolean> {
  return isRepositoryUnit(await existsKind(join(path, '.git')))
}

/**
 * Discover repository units directly below a root directory.
 *
 * Discovery never recurses past a repository, so nested repositories such as
 * `node_modules` checkouts stay out unless they sit directly in the root. The walk
 * stops after {@link MAX_DISCOVERED} entries to keep one call bounded.
 *
 * @param root - canonical absolute root directory.
 * @returns one `path` per repository unit, canonicalized, sorted.
 */
export async function discoverRepositories(root: string): Promise<string[]> {
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch (error) {
    throw new Error(`cannot list ${JSON.stringify(root)}: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (await looksLikeRepositoryRoot(root)) return [root]
  const found: string[] = []
  for (const entry of entries) {
    if (found.length >= MAX_DISCOVERED) break
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
    let isDirectory = entry.isDirectory()
    if (entry.isSymbolicLink()) {
      try {
        isDirectory = (await stat(join(root, entry.name))).isDirectory()
      } catch {
        continue
      }
    }
    if (!isDirectory) continue
    const candidate = join(root, entry.name)
    if (await looksLikeRepositoryRoot(candidate)) {
      // The entry keeps the canonical root's path, not the link target: that is
      // the directory a Session inside the workspace can reach. Git itself still
      // reports the link target as the repository's top level.
      found.push(candidate)
    }
  }
  return found.sort((a, b) => compare(basename(a), basename(b)))
}

/** Upper bound on repository units discovered by a single call. */
export const MAX_DISCOVERED = 500

/**
 * Natural comparison: case-insensitive first, then case-sensitive for stability.
 *
 * @param left - first name.
 * @param right - second name.
 * @returns negative, zero or positive like a comparator.
 */
export function compare(left: string, right: string): number {
  const folded = left.toLowerCase().localeCompare(right.toLowerCase())
  return folded !== 0 ? folded : left.localeCompare(right)
}

/**
 * Display name of a path: its final segment, or the path itself for a filesystem root.
 *
 * @param path - absolute path.
 * @returns the final path segment.
 */
export function displayName(path: string): string {
  const name = basename(path)
  return name.length === 0 ? path : name
}

/** Stat a path and answer its kind, or `undefined` when it is absent. */
async function existsKind(path: string): Promise<'directory' | 'file' | undefined> {
  try {
    const info = await stat(path)
    return info.isDirectory() ? 'directory' : info.isFile() ? 'file' : undefined
  } catch {
    return undefined
  }
}


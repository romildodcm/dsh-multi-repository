/**
 * Which directories count as workspace repository units.
 *
 * The rule is deliberately narrow and pure: a directory belongs to the workspace
 * only when something inside it proves it is a Git working tree. A `package.json`
 * or a `pnpm-workspace.yaml` alone proves nothing — plenty of plain folders hold
 * those — so neither is accepted as proof.
 *
 * @module @lattes/dsh-plugin-multi-repository/detect
 */

/** Kind of repository unit discovered in a root. */
export type RepositoryKind = 'git'

/**
 * Test whether a directory is the top level of a Git working tree.
 *
 * @param gitEntryKind - what the directory's `.git` entry is (`'directory'`,
 *   `'file'`, or `undefined` when absent).
 * @returns `true` when the directory is a Git working tree top level.
 */
export function isRepositoryUnit(gitEntryKind: 'directory' | 'file' | undefined): boolean {
  return gitEntryKind === 'directory' || gitEntryKind === 'file'
}

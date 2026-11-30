/**
 * Per-repository access policy: which repositories are read-only and which accept
 * explicit commands from the agent.
 *
 * The policy is **deny by default**. A repository that is not named in
 * `config.write` is read-only, and even an allowed repository accepts only the
 * verbs listed for it. Nothing here runs automatically: the policy only answers
 * "may this explicit call proceed?", the calling tool still has to name the
 * repository and the verb.
 *
 * Matching uses canonical paths (the same relation as the workspace boundary):
 * a configured path covers the repository whose canonical root equals it or lies
 * inside it, so `roots: [~/Documents/GitHub]` plus a `write` row for
 * `~/Documents/GitHub` makes every repository of that root writable.
 *
 * @module @lattes/dsh-plugin-multi-repository/access
 */

import { isInside } from './paths.js'
import type { RepositoryEntry } from './registry.js'

/** Access mode of a repository. */
export type AccessMode = 'read' | 'write'

/** Git verbs a repository may be granted. */
export const writeVerbList = ['status', 'commit', 'push'] as const

/** Git verb granted to a repository. */
export type WriteVerb = (typeof writeVerbList)[number]

/** Default access mode of a repository that is not named in `config.write`. */
export const DEFAULT_ACCESS: AccessMode = 'read'

/** Access policy of one repository, as reported to the model. */
export interface RepositoryAccess {
  /** `read` when writes are refused, `write` when at least one verb is accepted. */
  readonly mode: AccessMode
  /** Verbs the agent may run explicitly; empty for a read-only repository. */
  readonly verbs: readonly WriteVerb[]
  /** Configured path that granted the access, absent for the default. */
  readonly grantedBy?: string
}

/** One `config.write` row: a folder of repositories and the verbs it grants. */
export interface AccessRule {
  /** Canonical folder the rule covers. */
  readonly path: string
  /** Verbs granted to the repositories under that folder. */
  readonly verbs: readonly string[]
}

/**
 * Find the rule owning a repository, most specific folder first.
 *
 * @param path - canonical repository path.
 * @param rules - canonical `config.write` rows.
 * @returns the matching rule, when one covers the repository.
 */
export function ruleFor(path: string, rules: readonly AccessRule[]): AccessRule | undefined {
  const inside = rules.filter((rule) => isInside(rule.path, path))
  if (inside.length === 0) return undefined
  return [...inside].sort((left, right) => right.path.length - left.path.length)[0]
}

/**
 * Resolve the access of one repository.
 *
 * @param entry - repository being addressed.
 * @param rules - canonical `config.write` rows.
 * @returns the access the agent may use on this repository.
 * @throws when a configured verb is not a supported verb (a typo must fail loudly).
 */
export function accessOf(entry: RepositoryEntry, rules: readonly AccessRule[]): RepositoryAccess {
  const rule = ruleFor(entry.path, rules)
  if (rule === undefined) return { mode: DEFAULT_ACCESS, verbs: [] }
  const verbs = rule.verbs.map((verb) => {
    if (!(writeVerbList as readonly string[]).includes(verb)) {
      throw new Error(
        `multi-repository: write verb ${JSON.stringify(verb)} for ${JSON.stringify(rule.path)} is not supported (supported: ${writeVerbList.join(', ')})`,
      )
    }
    return verb as WriteVerb
  })
  const unique = [...new Set(verbs)]
  return { mode: unique.length === 0 ? 'read' : 'write', verbs: unique, grantedBy: rule.path }
}

/**
 * Refusal message for a repository the policy keeps read-only.
 *
 * @param entry - repository the caller tried to write.
 * @param verb - verb the caller asked for.
 * @returns the message shown to the model.
 */
export function readOnlyRefusal(entry: RepositoryEntry, verb: WriteVerb): string {
  return (
    `multi-repository: ${JSON.stringify(entry.name)} is read-only and does not accept ${JSON.stringify(verb)}; ` +
    `grant it in the profile's cordis.patch.yml under write, e.g. write: [{ path: ${JSON.stringify(entry.path)}, verbs: [${verb}] }]`
  )
}

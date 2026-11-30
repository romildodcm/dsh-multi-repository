/**
 * `multi-repository` host plugin: one workspace composed of several repositories.
 *
 * Mounting this plugin (through its `cordis.patch.yml` bundle patch) registers the
 * `multi_repo_status` and `multi_repo_inspect` model tools, and publishes the
 * `multiRepo` service so other workspace plugins can reuse the registry.
 *
 * Configuration (profile `cordis.patch.yml`, entry id `multi-repository`):
 *
 * ```yaml
 * - id: multi-repository
 *   name: '@lattes/dsh-plugin-multi-repository'
 *   config:
 *     roots:
 *       - ~/Documents/GitHub
 * ```
 *
 * @module @lattes/dsh-plugin-multi-repository
 */

import { Service } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { AccessRule, WriteVerb } from './access.js'
import { writeVerbList } from './access.js'
import type { CommandRunner } from './git.js'
import { expandHome } from './registry.js'
import { RepositoryRegistry } from './registry.js'
import { applyTools } from './tools.js'

/** Cordis plugin name shown in the loader and plugin inventory. */
export const name = 'multi-repository'

/** Services required before the plugin starts. */
export const inject = ['tools', 'workingDirectory', 'subprocess', 'sandboxPolicy']

/** Configuration schema; cordis validates it before the plugin starts. */
export const Config = z.object({
  roots: z.array(z.string()).default(['~/Documents/GitHub']),
  include: z.array(z.string()).default([]),
  concurrency: z.number().min(1).max(16).default(6),
  gitTimeoutMs: z.number().min(1000).max(120_000).default(20_000),
  gitCommand: z.string().default('git'),
  logCount: z.number().min(1).max(50).default(10),
  // Access is deny-by-default: a repository not named here is read-only, and an
  // allowed one accepts only the verbs listed for it. Nothing runs on its own.
  write: z
    .array(
      z.object({
        path: z.string().required(),
        verbs: z.array(z.union(writeVerbList.map((verb) => z.const(verb)))).default(['status']),
        canPush: z.boolean().default(false),
      }),
    )
    .default([]),
})

/** Validated configuration type. */
export interface ConfigType {
  roots: string[]
  include: string[]
  concurrency: number
  gitTimeoutMs: number
  gitCommand: string
  logCount: number
  write: { path: string; verbs: WriteVerb[]; canPush: boolean }[]
}

/**
 * Turn the configured write rows into canonical access rules.
 *
 * Paths are expanded (`~`) and removed when duplicated, keeping the first row so
 * a stale copy later in the list cannot silently re-grant a verb.
 *
 * @param rows - validated `config.write` rows.
 * @returns rules keyed by canonical path, plus whether each one may push.
 */
export function toAccessRules(rows: readonly { path: string; verbs: readonly string[]; canPush: boolean }[]): {
  rules: AccessRule[]
  canPush: ReadonlySet<string>
} {
  const rules: AccessRule[] = []
  const canPush = new Set<string>()
  for (const row of rows) {
    const path = expandHome(row.path)
    if (!path.startsWith('/')) throw new Error(`multi-repository: write path ${JSON.stringify(row.path)} must be absolute or start with ~`)
    if (rules.some((rule) => rule.path === path)) continue
    rules.push({ path, verbs: [...row.verbs] })
    if (row.canPush) canPush.add(path)
  }
  return { rules, canPush }
}

/** Structural views of the services the plugin consumes. */
interface WorkingDirectoryLike {
  ensure(agent: unknown, signal: AbortSignal): Promise<string>
}

/** Host service published as `ctx.multiRepo` for other workspace plugins. */
export class MultiRepositoryService extends Service {
  readonly registry: RepositoryRegistry

  constructor(ctx: Context, config: ConfigType) {
    super(ctx, 'multiRepo')
    const subprocess = ctx.get('subprocess') as unknown as CommandRunner
    this.registry = new RepositoryRegistry(
      {
        roots: config.roots,
        include: config.include,
        concurrency: config.concurrency,
        gitTimeoutMs: config.gitTimeoutMs,
        write: toAccessRules(config.write).rules,
      },
      {
        subprocess,
        gitCommand: config.gitCommand,
        log: (level, message) => {
          try {
            ctx.logger[level]?.(message)
          } catch {
            // Logging is best-effort; a missing logger must not fail the plugin.
          }
        },
      },
    )
    ctx.effect(() => () => this.registry.dispose(), 'multi-repository: registry disposal')
  }
}

/**
 * Plugin body: mount the registry service and its tools.
 *
 * @param ctx - composing ctx carrying the declared services.
 * @param config - validated plugin configuration.
 */
export function apply(ctx: Context, config: ConfigType): void {
  const service = new MultiRepositoryService(ctx, config)
  const { canPush } = toAccessRules(config.write)
  applyTools(ctx, {
    registry: service.registry,
    canPush,
    workingDirectory: ctx.get('workingDirectory') as unknown as WorkingDirectoryLike,
    subprocess: ctx.get('subprocess') as unknown as CommandRunner,
    gitCommand: config.gitCommand,
    defaultLogCount: config.logCount,
    maxLogCount: 50,
  })
}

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
import type { CommandRunner } from './git.js'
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
})

/** Validated configuration type. */
export interface ConfigType {
  roots: string[]
  include: string[]
  concurrency: number
  gitTimeoutMs: number
  gitCommand: string
  logCount: number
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
  applyTools(ctx, {
    registry: service.registry,
    workingDirectory: ctx.get('workingDirectory') as unknown as WorkingDirectoryLike,
    subprocess: ctx.get('subprocess') as unknown as CommandRunner,
    gitCommand: config.gitCommand,
    defaultLogCount: config.logCount,
    maxLogCount: 50,
  })
}

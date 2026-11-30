/**
 * Git probing through the harness subprocess service.
 *
 * Every command is an explicitly resolved executable plus literal argv, run with the
 * calling Session's own file policy, a hard timeout and cancellation, and Git's
 * interactive prompts disabled. Untrusted configuration from the probed repository
 * cannot make the user run hooks or pagers: hooks are disabled, the pager is `cat`,
 * and lazy fetch/smudge are skipped.
 *
 * @module @lattes/dsh-plugin-multi-repository/git
 */

/** Subset of the subprocess service this module needs (structural, so no package import). */
export interface CommandRunner {
  resolveExecutable(command: string, env: Record<string, string> | undefined, signal: AbortSignal): Promise<string>
  spawn(spec: SpawnSpec): SpawnedProcess
}

/** Spawn request shape accepted by the subprocess service. */
export interface SpawnSpec {
  argv: string[]
  cwd: string
  env: Record<string, string | undefined>
  stdio: { stdin: 'ignore' | 'pipe'; stdout: { maxBytes: number }; stderr: { maxBytes: number } }
  graceMs: number
  signal?: AbortSignal
}

/** Live child process handle returned by the subprocess service. */
export interface SpawnedProcess {
  readonly done: Promise<{ exitCode: number | null; signal: string | null }>
  readonly collected: {
    stdout: { readFrom(offset: number): { text: string; lossy: boolean } }
    stderr: { readFrom(offset: number): { text: string; lossy: boolean } }
  }
  /** Write to the child's stdin; requires `stdio.stdin: 'pipe'`. */
  write?(data: string): void
  /** Close the child's stdin. */
  end?(): void
  terminate(): void
  waitForExit(): Promise<void>
}

/** Environment that isolates Git from inherited repository selectors and prompts. */
const GIT_ENV: Record<string, string | undefined> = {
  GIT_DIR: undefined,
  GIT_WORK_TREE: undefined,
  GIT_COMMON_DIR: undefined,
  GIT_INDEX_FILE: undefined,
  GIT_OBJECT_DIRECTORY: undefined,
  GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
  GIT_TERMINAL_PROMPT: '0',
  GIT_OPTIONAL_LOCKS: '0',
  GIT_PAGER: 'cat',
  GIT_LFS_SKIP_SMUDGE: '1',
  GIT_NO_LAZY_FETCH: '1',
  LC_ALL: 'C',
  LANGUAGE: 'C',
}

/** Result of one bounded git invocation. */
export interface GitOutcome {
  /** Exit code, or `null` when Git was terminated by a signal. */
  exitCode: number | null
  /** Terminating signal, when the exit code is `null`. */
  signal: string | null
  /** Captured standard output. */
  stdout: string
  /** Captured standard error. */
  stderr: string
}

/**
 * Run one git command in a directory.
 *
 * @param runner - subprocess service of the composing host.
 * @param options - directory, arguments, deadline, cancellation and accepted exit codes.
 * @returns the captured outcome; a timeout or cancellation rejects.
 * @throws on a missing executable, a timeout, cancellation, or an unaccepted exit code.
 */
export async function runGit(
  runner: CommandRunner,
  options: {
    cwd: string
    args: string[]
    signal: AbortSignal
    timeoutMs: number
    gitCommand?: string
    maxBytes?: number
    acceptExitCodes?: readonly number[]
    /** Run local repository hooks (default false: probes never execute repository code). */
    hooks?: boolean
    /** Data written to the child's stdin, then stdin is closed. */
    stdin?: string
    /** Extra environment variables layered over the Git isolation environment. */
    env?: Record<string, string | undefined>
  },
): Promise<GitOutcome> {
  const { cwd, args, signal, timeoutMs, stdin } = options
  const gitCommand = options.gitCommand ?? 'git'
  const maxBytes = options.maxBytes ?? 256 * 1024
  const accepted = options.acceptExitCodes ?? [0]
  if (signal.aborted) throw new Error('cancelled before starting git')
  const executable = await runner.resolveExecutable(gitCommand, undefined, signal)
  let timedOut = false
  const timeout = new AbortController()
  const timer = setTimeout(() => {
    timedOut = true
    timeout.abort(new Error('timeout'))
  }, timeoutMs)
  timer.unref?.()
  const combined = AbortSignal.any([signal, timeout.signal])
  try {
    // Hooks run only for an explicit write on a repository the policy granted: a
    // read probe must never execute repository code, while a commit must respect
    // the project's own pre-commit/husky checks.
    const hooksPath = options.hooks === true ? [] : ['-c', 'core.hooksPath=/dev/null']
    const child = runner.spawn({
      argv: [executable, ...hooksPath, '-c', 'core.pager=cat', ...args],
      cwd,
      env: { ...GIT_ENV, ...options.env },
      stdio: { stdin: stdin === undefined ? 'ignore' : 'pipe', stdout: { maxBytes }, stderr: { maxBytes } },
      graceMs: 2000,
      signal: combined,
    })
    if (stdin !== undefined) {
      child.write?.(stdin)
      child.end?.()
    }
    const outcome = await child.done
    const stdout = child.collected.stdout.readFrom(0)
    const stderr = child.collected.stderr.readFrom(0)
    await child.waitForExit().catch(() => {})
    if (timedOut) throw new Error(`git ${args[0] ?? ''} timed out after ${timeoutMs} ms in ${JSON.stringify(cwd)}`)
    if (signal.aborted) throw new Error('cancelled')
    if (outcome.exitCode === null || !accepted.includes(outcome.exitCode)) {
      const detail = stderr.text.trim().split('\n').slice(0, 3).join(' ')
      throw new Error(diagnosticGit(args, outcome, detail))
    }
    return { exitCode: outcome.exitCode, signal: outcome.signal, stdout: stdout.text, stderr: stderr.text }
  } finally {
    clearTimeout(timer)
  }
}

/** Compose a short one-line diagnostic for a failed git command. */
function diagnosticGit(args: string[], outcome: { exitCode: number | null; signal: string | null }, detail: string): string {
  const status = outcome.signal === null ? `exit ${String(outcome.exitCode)}` : `signal ${outcome.signal}`
  return `git ${args.slice(0, 2).join(' ')} failed (${status})${detail.length > 0 ? `: ${detail}` : ''}`
}

// src/index.ts
import { Service } from "@deepseek-ai/cordis";
import z from "@deepseek-ai/schemastery";

// src/registry.ts
import { stat as stat2 } from "node:fs/promises";
import { isAbsolute as isAbsolute2, join as join2 } from "node:path";

// src/git.ts
var GIT_ENV = {
  GIT_DIR: void 0,
  GIT_WORK_TREE: void 0,
  GIT_COMMON_DIR: void 0,
  GIT_INDEX_FILE: void 0,
  GIT_OBJECT_DIRECTORY: void 0,
  GIT_ALTERNATE_OBJECT_DIRECTORIES: void 0,
  GIT_TERMINAL_PROMPT: "0",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_PAGER: "cat",
  GIT_LFS_SKIP_SMUDGE: "1",
  GIT_NO_LAZY_FETCH: "1",
  LC_ALL: "C",
  LANGUAGE: "C"
};
async function runGit(runner, options) {
  const { cwd, args, signal, timeoutMs } = options;
  const gitCommand = options.gitCommand ?? "git";
  const maxBytes = options.maxBytes ?? 256 * 1024;
  const accepted = options.acceptExitCodes ?? [0];
  if (signal.aborted) throw new Error("cancelled before starting git");
  const executable = await runner.resolveExecutable(gitCommand, void 0, signal);
  let timedOut = false;
  const timeout = new AbortController();
  const timer = setTimeout(() => {
    timedOut = true;
    timeout.abort(new Error("timeout"));
  }, timeoutMs);
  timer.unref?.();
  const combined = AbortSignal.any([signal, timeout.signal]);
  try {
    const child = runner.spawn({
      argv: [executable, "-c", "core.hooksPath=/dev/null", "-c", "core.pager=cat", ...args],
      cwd,
      env: GIT_ENV,
      stdio: { stdin: "ignore", stdout: { maxBytes }, stderr: { maxBytes } },
      graceMs: 2e3,
      signal: combined
    });
    const outcome = await child.done;
    const stdout = child.collected.stdout.readFrom(0);
    const stderr = child.collected.stderr.readFrom(0);
    await child.waitForExit().catch(() => {
    });
    if (timedOut) throw new Error(`git ${args[0] ?? ""} timed out after ${timeoutMs} ms in ${JSON.stringify(cwd)}`);
    if (signal.aborted) throw new Error("cancelled");
    if (outcome.exitCode === null || !accepted.includes(outcome.exitCode)) {
      const detail = stderr.text.trim().split("\n").slice(0, 3).join(" ");
      throw new Error(diagnosticGit(args, outcome, detail));
    }
    return { exitCode: outcome.exitCode, signal: outcome.signal, stdout: stdout.text, stderr: stderr.text };
  } finally {
    clearTimeout(timer);
  }
}
function diagnosticGit(args, outcome, detail) {
  const status = outcome.signal === null ? `exit ${String(outcome.exitCode)}` : `signal ${outcome.signal}`;
  return `git ${args.slice(0, 2).join(" ")} failed (${status})${detail.length > 0 ? `: ${detail}` : ""}`;
}

// src/paths.ts
import { readdir, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, join, relative, sep } from "node:path";

// src/detect.ts
function isRepositoryUnit(gitEntryKind) {
  return gitEntryKind === "directory" || gitEntryKind === "file";
}

// src/paths.ts
async function canonicalDirectory(path) {
  if (!isAbsolute(path)) throw new Error(`not an absolute path: ${JSON.stringify(path)}`);
  const resolved = await realpath(path);
  const info = await stat(resolved);
  if (!info.isDirectory()) throw new Error(`not a directory: ${JSON.stringify(path)}`);
  return resolved;
}
function isInside(parent, child) {
  const relation = relative(parent, child);
  if (relation === "") return true;
  if (relation.startsWith("..") || isAbsolute(relation)) return false;
  return !relation.split(sep).includes("..");
}
async function looksLikeRepositoryRoot(path) {
  return isRepositoryUnit(await existsKind(join(path, ".git")));
}
async function discoverRepositories(root) {
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    throw new Error(`cannot list ${JSON.stringify(root)}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (await looksLikeRepositoryRoot(root)) return [root];
  const found = [];
  for (const entry of entries) {
    if (found.length >= MAX_DISCOVERED) break;
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    let isDirectory = entry.isDirectory();
    if (entry.isSymbolicLink()) {
      try {
        isDirectory = (await stat(join(root, entry.name))).isDirectory();
      } catch {
        continue;
      }
    }
    if (!isDirectory) continue;
    const candidate = join(root, entry.name);
    if (await looksLikeRepositoryRoot(candidate)) {
      found.push(candidate);
    }
  }
  return found.sort((a, b) => compare(basename(a), basename(b)));
}
var MAX_DISCOVERED = 500;
function compare(left, right) {
  const folded = left.toLowerCase().localeCompare(right.toLowerCase());
  return folded !== 0 ? folded : left.localeCompare(right);
}
function displayName(path) {
  const name2 = basename(path);
  return name2.length === 0 ? path : name2;
}
async function existsKind(path) {
  try {
    const info = await stat(path);
    return info.isDirectory() ? "directory" : info.isFile() ? "file" : void 0;
  } catch {
    return void 0;
  }
}

// src/registry.ts
function parseStatus(porcelain) {
  let branch = "HEAD";
  let detached = false;
  let headLocked = false;
  let upstream;
  let ahead = 0;
  let behind = 0;
  const changes = { staged: 0, unstaged: 0, untracked: 0, conflicted: 0 };
  for (const line of porcelain.split("\n")) {
    if (line.length === 0) continue;
    if (line.startsWith("# branch.head ")) {
      const value = line.slice("# branch.head ".length);
      if (value === "(detached)") detached = true;
      else branch = value;
      continue;
    }
    if (line.startsWith("# branch.upstream ")) {
      upstream = line.slice("# branch.upstream ".length);
      continue;
    }
    if (line.startsWith("# branch.ab ")) {
      const match = /^\+(\d+) -(\d+)$/.exec(line.slice("# branch.ab ".length));
      if (match !== null) {
        ahead = Number(match[1]);
        behind = Number(match[2]);
      }
      continue;
    }
    if (line.startsWith("# branch.head-locked")) {
      headLocked = true;
      continue;
    }
    if (line.startsWith("# ")) continue;
    const kind = line[0];
    if (kind === "?") {
      changes.untracked += 1;
      continue;
    }
    if (kind === "u") {
      changes.conflicted += 1;
      continue;
    }
    if (kind === "1" || kind === "2") {
      const xy = line.slice(2, 4);
      const staged = xy[0] !== "." && xy[0] !== "?";
      const unstaged = xy[1] !== "." && xy[1] !== "?";
      if (staged) changes.staged += 1;
      if (unstaged) changes.unstaged += 1;
      continue;
    }
  }
  return { branch, detached, upstream, ahead, behind, changes, headLocked };
}
var RepositoryRegistry = class {
  dependencies;
  config;
  roots = [];
  entries = [];
  prepared;
  scanCache;
  constructor(config, dependencies) {
    this.config = config;
    this.dependencies = dependencies;
  }
  /** Canonical roots this workspace grants access to. */
  get ownedRoots() {
    return this.roots;
  }
  /** Repository units of the workspace as of the last resolution. */
  get repositories() {
    return this.entries;
  }
  /** Whether a directory lies inside one of the workspace roots. */
  containsDirectory(directory) {
    return this.roots.some((root) => isInside(root.path, directory));
  }
  /** The root containing a directory, when the directory is inside the workspace. */
  rootOf(directory) {
    return [...this.roots].sort((a, b) => b.path.length - a.path.length).find((root) => isInside(root.path, directory));
  }
  /** Resolve roots and entries; repeatable after a failure. */
  prepare() {
    this.prepared ??= this.resolve();
    return this.prepared;
  }
  async resolve() {
    const roots = [];
    for (const configured of this.config.roots) {
      const resolved = await resolveRoot(configured);
      if (resolved === void 0) {
        this.dependencies.log("warn", `multi-repository: root ${JSON.stringify(configured)} does not exist and is ignored`);
        continue;
      }
      if (roots.some((root) => root.path === resolved)) continue;
      roots.push({ path: resolved, label: displayName(resolved) });
    }
    if (roots.length === 0) throw new Error("multi-repository: no usable repository roots; config.roots must name at least one existing directory");
    this.roots = Object.freeze(roots);
    const entries = /* @__PURE__ */ new Map();
    const owners = /* @__PURE__ */ new Map();
    const explicitPaths = [];
    for (const configured of this.config.include) {
      const resolved = await resolveRoot(configured);
      if (resolved === void 0) {
        this.dependencies.log("warn", `multi-repository: include ${JSON.stringify(configured)} does not exist and is ignored`);
        continue;
      }
      explicitPaths.push(resolved);
    }
    for (const candidate of [...roots.map((root) => root.path), ...explicitPaths]) {
      const owner = this.rootOf(candidate) ?? roots.find((root) => root.path === candidate);
      if (owner === void 0) continue;
      const explicit = explicitPaths.includes(candidate);
      for (const path of explicit ? [candidate] : await discoverRepositories(candidate)) {
        const holder = owners.get(path);
        if (holder !== void 0) continue;
        if (this.rootOf(path) === void 0 && !explicit && !isInside(candidate, path)) continue;
        owners.set(path, owner.path);
        entries.set(path, {
          path,
          name: displayName(path),
          kind: "git",
          root: owner.path,
          explicit
        });
      }
    }
    this.entries = Object.freeze(
      [...entries.values()].sort((a, b) => compare(pathKey(a, roots), pathKey(b, roots)))
    );
    this.dependencies.log("info", `multi-repository: ${this.entries.length} repositories under ${this.roots.length} root(s)`);
  }
  /** Invalidate the cached scan (called by tools after a mutation, or by a manual refresh). */
  invalidate() {
    this.scanCache = void 0;
  }
  /**
   * Scan every workspace repository, reusing the answer while nothing changed on disk.
   *
   * @param signal - caller cancellation.
   * @param options - `refresh` forces a new scan.
   * @returns one snapshot per repository unit.
   */
  async scan(signal, options = {}) {
    await this.prepare();
    const key = await this.fingerprint();
    if (!options.refresh && this.scanCache?.key === key) return this.scanCache.value;
    const value = this.runScan(signal);
    this.scanCache = { key, value };
    try {
      return await value;
    } catch (error) {
      this.scanCache = void 0;
      throw error;
    }
  }
  /** Cheap state change detector: the index stamp of every unit plus HEAD. */
  async fingerprint() {
    const parts = await Promise.all(
      this.entries.map(async (entry) => {
        const gitDirectory = join2(entry.path, ".git");
        try {
          const index = await stat2(join2(gitDirectory, "index"));
          const head = await stat2(join2(gitDirectory, "HEAD"));
          return `${entry.path}:${index.mtimeMs}:${index.size}:${head.mtimeMs}`;
        } catch {
          return `${entry.path}:none`;
        }
      })
    );
    return parts.join("|");
  }
  async runScan(signal) {
    const entries = this.entries;
    const limit = Math.max(1, this.config.concurrency);
    const output = Array.from({ length: entries.length });
    let cursor = 0;
    const worker = async () => {
      while (cursor < entries.length) {
        const index = cursor++;
        const entry = entries[index];
        if (entry === void 0) continue;
        signal.throwIfAborted();
        output[index] = await this.probe(entry, signal);
      }
    };
    await Promise.all(Array.from({ length: Math.min(limit, entries.length) }, worker));
    return Object.freeze({ repositories: Object.freeze(output.filter((item) => item !== void 0)), scannedAt: (/* @__PURE__ */ new Date()).toISOString() });
  }
  /** Probe one repository unit without letting a failure abort the workspace scan. */
  async probe(entry, signal, detail = false) {
    try {
      const status = await runGit(this.dependencies.subprocess, {
        cwd: entry.path,
        args: ["status", "--porcelain=v2", "--branch", "--untracked-files=normal", "--no-renames"],
        signal,
        timeoutMs: this.config.gitTimeoutMs,
        gitCommand: this.dependencies.gitCommand
      });
      const parsed = parseStatus(status.stdout);
      const repositoryRoot = await runGit(this.dependencies.subprocess, {
        cwd: entry.path,
        args: ["rev-parse", "--show-toplevel"],
        signal,
        timeoutMs: this.config.gitTimeoutMs,
        gitCommand: this.dependencies.gitCommand
      });
      let lastCommit;
      let lastCommitDate;
      if (detail) {
        const log = await runGit(this.dependencies.subprocess, {
          cwd: entry.path,
          args: ["log", "-1", "--format=%s%x00%cI"],
          signal,
          timeoutMs: this.config.gitTimeoutMs,
          gitCommand: this.dependencies.gitCommand,
          acceptExitCodes: [0, 128]
        });
        if (log.exitCode === 0) {
          const [subject = "", date = ""] = log.stdout.replace(/\n$/, "").split("\0");
          lastCommit = subject;
          lastCommitDate = date;
        }
      }
      return {
        repository: entry,
        repositoryRoot: repositoryRoot.stdout.replace(/\n$/, ""),
        branch: parsed.detached ? `detached at ${parsed.branch === "HEAD" ? "HEAD" : parsed.branch}` : parsed.branch,
        detached: parsed.detached,
        ...parsed.upstream === void 0 ? {} : { upstream: parsed.upstream },
        ahead: parsed.ahead,
        behind: parsed.behind,
        changes: parsed.changes,
        ...parsed.headLocked ? { headLocked: true } : {},
        ...lastCommit === void 0 ? {} : { lastCommit },
        ...lastCommitDate === void 0 ? {} : { lastCommitDate }
      };
    } catch (error) {
      if (signal.aborted) throw error;
      const message = error instanceof Error ? error.message : String(error);
      return { repository: entry, error: firstLine(message) };
    }
  }
  /** Resolve one repository by name or path inside the workspace. */
  async find(reference, cwd, signal) {
    await this.prepare();
    signal.throwIfAborted();
    const wanted = reference.trim();
    if (wanted.length === 0) return void 0;
    const byPath = await this.resolveReference(wanted, cwd);
    if (byPath !== void 0) {
      const exact = this.entries.find((entry) => entry.path === byPath);
      if (exact !== void 0) return exact;
      return this.entries.find((entry) => isInside(entry.path, byPath));
    }
    const matches = this.entries.filter((entry) => entry.name === wanted || entry.path.endsWith(`/${wanted}`));
    return matches.length === 1 ? matches[0] : void 0;
  }
  async resolveReference(reference, cwd) {
    const candidate = isAbsolute2(reference) ? reference : join2(cwd, reference);
    try {
      return await canonicalDirectory(candidate);
    } catch {
      return void 0;
    }
  }
  /** Drop cached work when the owning plugin unloads. */
  dispose() {
    this.scanCache = void 0;
  }
};
function pathKey(entry, roots) {
  const rootIndex = roots.findIndex((root) => root.path === entry.root);
  return `${String(rootIndex).padStart(3, "0")}/${entry.name.toLowerCase()}/${entry.path}`;
}
async function resolveRoot(configured) {
  const expanded = expandHome(configured);
  if (!isAbsolute2(expanded)) return void 0;
  try {
    return await canonicalDirectory(expanded);
  } catch {
    return void 0;
  }
}
function expandHome(path) {
  if (path === "~") return process.env.HOME ?? path;
  if (path.startsWith("~/")) return join2(process.env.HOME ?? "", path.slice(2));
  return path;
}
function firstLine(message) {
  const line = message.split("\n")[0] ?? message;
  return line.length > 300 ? `${line.slice(0, 297)}...` : line;
}

// src/tools.ts
import { realpath as realpath2 } from "node:fs/promises";
import { defineTool } from "@deepseek-ai/dsh-tools";
var REPORTED_CHANGE_FILES = 8;
function applyTools(ctx, dependencies) {
  const { registry } = dependencies;
  const callerDirectory = async (agent, signal) => {
    if (agent === void 0) throw new Error("this tool requires a calling agent Session");
    await registry.prepare();
    const requested = await dependencies.workingDirectory.ensure(agent, signal);
    const directory = await resolveSessionDirectory(requested, signal);
    if (!registry.containsDirectory(directory)) {
      throw new Error(
        `multi-repository: ${JSON.stringify(directory)} is outside this workspace (${registry.ownedRoots.map((root) => JSON.stringify(root.path)).join(", ")}); open a Session whose directory is inside the workspace to read its repositories`
      );
    }
    return directory;
  };
  ctx.tools.register(
    defineTool({
      name: "multi_repo_status",
      description: "Summarize every repository of this multi-repository workspace in one call: branch, upstream tracking, commits ahead/behind, staged/unstaged/untracked counts, and why an entry could not be read. Use it before cross-repository work to see where changes live across all repositories; read a file or diff with the usual tools afterwards. Results are cached until a repository index or HEAD changes; pass refresh to force a new scan. A directory outside the workspace is refused.",
      parameters: {
        refresh: {
          type: "boolean",
          description: "Force a new scan instead of reusing the cached one."
        },
        paths: {
          type: "array",
          items: { type: "string" },
          description: "Restrict the answer to these repository names or directories."
        },
        details: {
          type: "boolean",
          description: "Include the last commit subject and date for each repository."
        }
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          properties: {
            summary: { type: "string", required: true },
            scannedAt: { type: "string", required: true },
            total: { type: "integer", required: true },
            dirty: { type: "integer", required: true },
            failing: { type: "integer", required: true },
            repositories: {
              type: "array",
              required: true,
              items: {
                type: "object",
                additionalProperties: false,
                properties: {
                  name: { type: "string", required: true },
                  path: { type: "string", required: true },
                  kind: { type: "string", required: true },
                  branch: { type: "string", required: true },
                  upstream: { type: "string" },
                  ahead: { type: "integer", required: true },
                  behind: { type: "integer", required: true },
                  staged: { type: "integer", required: true },
                  unstaged: { type: "integer", required: true },
                  untracked: { type: "integer", required: true },
                  conflicted: { type: "integer", required: true },
                  detached: { type: "boolean", required: true },
                  headLocked: { type: "boolean", required: true },
                  clean: { type: "boolean", required: true },
                  lastCommit: { type: "string" },
                  lastCommitDate: { type: "string" },
                  error: { type: "string" }
                }
              }
            }
          }
        },
        render: (_args, value) => [{ type: "text", text: value.summary }]
      },
      async execute(args, exec) {
        const directory = await callerDirectory(exec.agent, exec.signal);
        const scan = await registry.scan(exec.signal, { refresh: args.refresh === true });
        let rows = scan.repositories;
        if (args.paths !== void 0 && args.paths.length > 0) {
          const wanted = /* @__PURE__ */ new Set();
          for (const reference of args.paths) {
            const entry = await registry.find(reference, directory, exec.signal);
            if (entry !== void 0) wanted.add(entry);
          }
          rows = rows.filter((row) => wanted.has(row.repository));
        }
        const detailed = args.details === true || args.paths !== void 0;
        const enriched = detailed ? await mapLimit(rows, 4, async (row) => {
          if (row.error !== void 0) return row;
          const detail = await registry.probe(row.repository, exec.signal, true);
          return { ...row, lastCommit: detail.lastCommit, lastCommitDate: detail.lastCommitDate };
        }) : rows;
        const repositories = enriched.map(toStatusRow);
        const dirty = repositories.filter((row) => !row.clean && row.error === void 0).length;
        const failing = repositories.filter((row) => row.error !== void 0).length;
        return {
          summary: renderStatusSummary(scan.scannedAt, repositories, dirty, failing),
          scannedAt: scan.scannedAt,
          total: repositories.length,
          dirty,
          failing,
          repositories
        };
      },
      presentCall: (args) => ({
        card: "generic",
        title: "multi_repo_status",
        rawInput: args
      })
    })
  );
  ctx.tools.register(
    defineTool({
      name: "multi_repo_inspect",
      description: "Inspect one repository of this multi-repository workspace: recent commits and a diffstat of its working tree changes (staged and unstaged), with the full `git` command to run for the real diff. Name the repository by its folder name or by a directory inside the workspace. A directory outside the workspace is refused.",
      parameters: {
        repository: {
          type: "string",
          required: true,
          description: "Repository folder name, absolute path, or a directory inside the workspace."
        },
        logCount: {
          type: "integer",
          description: "How many recent commits to list."
        },
        withDiffstat: {
          type: "boolean",
          description: "Include the working-tree diffstat (default true)."
        }
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          properties: {
            summary: { type: "string", required: true },
            name: { type: "string", required: true },
            path: { type: "string", required: true },
            branch: { type: "string", required: true },
            ahead: { type: "integer", required: true },
            behind: { type: "integer", required: true },
            staged: { type: "integer", required: true },
            unstaged: { type: "integer", required: true },
            untracked: { type: "integer", required: true },
            conflicted: { type: "integer", required: true },
            commits: {
              type: "array",
              required: true,
              items: {
                type: "object",
                additionalProperties: false,
                properties: {
                  hash: { type: "string", required: true },
                  subject: { type: "string", required: true },
                  date: { type: "string", required: true }
                }
              }
            },
            diffstat: { type: "string" },
            diffCommand: { type: "string", required: true },
            error: { type: "string" }
          }
        },
        render: (_args, value) => [{ type: "text", text: value.summary }]
      },
      async execute(args, exec) {
        const directory = await callerDirectory(exec.agent, exec.signal);
        const entry = await registry.find(args.repository, directory, exec.signal);
        if (entry === void 0) {
          throw new Error(
            `multi-repository: no repository matches ${JSON.stringify(args.repository)} in this workspace; run multi_repo_status to list them`
          );
        }
        const snapshot = await registry.probe(entry, exec.signal);
        const count = Math.min(dependencies.maxLogCount, Math.max(1, args.logCount ?? dependencies.defaultLogCount));
        const diffCommand = `git -C ${JSON.stringify(entry.path)} diff HEAD --stat`;
        if (snapshot.error !== void 0) {
          return {
            summary: `Could not read ${entry.name} (${entry.path}): ${snapshot.error}`,
            name: entry.name,
            path: entry.path,
            branch: "unknown",
            ahead: 0,
            behind: 0,
            staged: 0,
            unstaged: 0,
            untracked: 0,
            conflicted: 0,
            commits: [],
            diffCommand,
            error: snapshot.error
          };
        }
        const commits = [];
        try {
          const log = await runGit(dependencies.subprocess, {
            cwd: entry.path,
            args: ["log", `-${count}`, "--format=%h%x09%s%x09%cI"],
            signal: exec.signal,
            timeoutMs: 15e3,
            gitCommand: dependencies.gitCommand,
            acceptExitCodes: [0, 128]
          });
          if (log.exitCode === 0) {
            for (const line of log.stdout.split("\n")) {
              if (line.length === 0) continue;
              const [hash = "", subject = "", date = ""] = line.split("	");
              commits.push({ hash, subject, date });
            }
          }
        } catch (error) {
          if (exec.signal.aborted) throw error;
        }
        let diffstat;
        const changes = snapshot.changes ?? { staged: 0, unstaged: 0, untracked: 0, conflicted: 0 };
        const hasChanges = changes.staged + changes.unstaged + changes.untracked + changes.conflicted > 0;
        if (hasChanges && args.withDiffstat !== false) {
          try {
            const diff = await runGit(dependencies.subprocess, {
              cwd: entry.path,
              args: ["-c", "core.quotePath=false", "diff", "HEAD", "--stat", "--no-color"],
              signal: exec.signal,
              timeoutMs: 15e3,
              gitCommand: dependencies.gitCommand,
              maxBytes: 32 * 1024,
              acceptExitCodes: [0, 128]
            });
            if (diff.exitCode === 0 && diff.stdout.trim().length > 0) {
              diffstat = diff.stdout.split("\n").slice(-40).join("\n").trimEnd();
            }
          } catch (error) {
            if (exec.signal.aborted) throw error;
          }
        }
        const row = toStatusRow(snapshot);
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
          ...diffstat === void 0 ? {} : { diffstat },
          diffCommand
        };
      },
      presentCall: (args) => ({
        card: "generic",
        title: "multi_repo_inspect",
        rawInput: args
      })
    })
  );
}
async function resolveSessionDirectory(directory, signal) {
  signal.throwIfAborted();
  try {
    return await realpath2(directory);
  } catch {
    return directory;
  }
}
function toStatusRow(snapshot) {
  const changes = snapshot.changes ?? { staged: 0, unstaged: 0, untracked: 0, conflicted: 0 };
  const clean = changes.staged + changes.unstaged + changes.untracked + changes.conflicted === 0;
  return {
    name: snapshot.repository.name,
    path: snapshot.repository.path,
    kind: snapshot.repository.kind,
    branch: snapshot.branch ?? "unknown",
    ...snapshot.upstream === void 0 ? {} : { upstream: snapshot.upstream },
    ahead: snapshot.ahead ?? 0,
    behind: snapshot.behind ?? 0,
    staged: changes.staged,
    unstaged: changes.unstaged,
    untracked: changes.untracked,
    conflicted: changes.conflicted,
    detached: snapshot.detached === true,
    headLocked: snapshot.headLocked === true,
    clean,
    ...snapshot.lastCommit === void 0 ? {} : { lastCommit: snapshot.lastCommit },
    ...snapshot.lastCommitDate === void 0 ? {} : { lastCommitDate: snapshot.lastCommitDate },
    ...snapshot.error === void 0 ? {} : { error: snapshot.error }
  };
}
function renderStatusSummary(scannedAt, rows, dirty, failing) {
  const lines = [];
  const header = `${rows.length} repositories \xB7 ${dirty} with changes \xB7 ${failing} unreadable \xB7 scanned ${scannedAt}`;
  lines.push(header);
  lines.push("");
  const sorted = [...rows].sort((a, b) => compare(a.name, b.name));
  for (const row of sorted) {
    if (row.error !== void 0) {
      lines.push(`- ${row.name}: ERROR ${row.error}`);
      continue;
    }
    const parts = [row.branch];
    if (row.ahead > 0 || row.behind > 0) parts.push(`\u2191${row.ahead} \u2193${row.behind}`);
    const changeBits = [];
    if (row.staged > 0) changeBits.push(`staged ${row.staged}`);
    if (row.unstaged > 0) changeBits.push(`modified ${row.unstaged}`);
    if (row.untracked > 0) changeBits.push(`untracked ${row.untracked}`);
    if (row.conflicted > 0) changeBits.push(`conflicts ${row.conflicted}`);
    const state = changeBits.length === 0 ? "clean" : changeBits.slice(0, REPORTED_CHANGE_FILES).join(", ");
    let line = `- ${row.name} [${state}]: ${parts.join(" ")}`;
    if (row.lastCommit !== void 0) line += ` \u2014 "${row.lastCommit}"${row.lastCommitDate === void 0 ? "" : ` (${row.lastCommitDate.slice(0, 10)})`}`;
    lines.push(line);
  }
  const aheadTotal = rows.reduce((sum, row) => sum + row.ahead, 0);
  const behindTotal = rows.reduce((sum, row) => sum + row.behind, 0);
  if (aheadTotal + behindTotal > 0) lines.push("", `Totals pending push/pull: \u2191${aheadTotal} \u2193${behindTotal}`);
  return lines.join("\n");
}
function renderInspectSummary(entry, row, commits, diffstat, diffCommand) {
  const lines = [];
  const changeBits = [];
  if (row.staged > 0) changeBits.push(`staged ${row.staged}`);
  if (row.unstaged > 0) changeBits.push(`modified ${row.unstaged}`);
  if (row.untracked > 0) changeBits.push(`untracked ${row.untracked}`);
  if (row.conflicted > 0) changeBits.push(`conflicts ${row.conflicted}`);
  lines.push(`${entry.name} (${entry.path}) \u2014 ${row.branch}${row.ahead > 0 || row.behind > 0 ? ` \u2191${row.ahead} \u2193${row.behind}` : ""}`);
  lines.push(`Working tree: ${changeBits.length === 0 ? "clean" : changeBits.join(", ")}`);
  if (commits.length > 0) {
    lines.push("", "Recent commits:");
    for (const commit of commits) lines.push(`- ${commit.hash} ${commit.subject} (${commit.date.slice(0, 10)})`);
  }
  if (diffstat !== void 0) {
    lines.push("", "Diffstat:", diffstat);
  }
  lines.push("", `Full diff: ${diffCommand}`);
  return lines.join("\n");
}
async function mapLimit(items, limit, mapper) {
  const output = Array.from({ length: items.length });
  let cursor = 0;
  const worker = async () => {
    while (cursor < items.length) {
      const index = cursor++;
      const item = items[index];
      if (item === void 0) continue;
      output[index] = await mapper(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, worker));
  return output;
}

// src/index.ts
var name = "multi-repository";
var inject = ["tools", "workingDirectory", "subprocess", "sandboxPolicy"];
var Config = z.object({
  roots: z.array(z.string()).default(["~/Documents/GitHub"]),
  include: z.array(z.string()).default([]),
  concurrency: z.number().min(1).max(16).default(6),
  gitTimeoutMs: z.number().min(1e3).max(12e4).default(2e4),
  gitCommand: z.string().default("git"),
  logCount: z.number().min(1).max(50).default(10)
});
var MultiRepositoryService = class extends Service {
  registry;
  constructor(ctx, config) {
    super(ctx, "multiRepo");
    const subprocess = ctx.get("subprocess");
    this.registry = new RepositoryRegistry(
      {
        roots: config.roots,
        include: config.include,
        concurrency: config.concurrency,
        gitTimeoutMs: config.gitTimeoutMs
      },
      {
        subprocess,
        gitCommand: config.gitCommand,
        log: (level, message) => {
          try {
            ctx.logger[level]?.(message);
          } catch {
          }
        }
      }
    );
    ctx.effect(() => () => this.registry.dispose(), "multi-repository: registry disposal");
  }
};
function apply(ctx, config) {
  const service = new MultiRepositoryService(ctx, config);
  applyTools(ctx, {
    registry: service.registry,
    workingDirectory: ctx.get("workingDirectory"),
    subprocess: ctx.get("subprocess"),
    gitCommand: config.gitCommand,
    defaultLogCount: config.logCount,
    maxLogCount: 50
  });
}
export {
  Config,
  MultiRepositoryService,
  apply,
  inject,
  name
};

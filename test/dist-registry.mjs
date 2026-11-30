// src/registry.ts
import { stat as stat2 } from "node:fs/promises";
import { isAbsolute as isAbsolute2, join as join2 } from "node:path";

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
  const name = basename(path);
  return name.length === 0 ? path : name;
}
async function existsKind(path) {
  try {
    const info = await stat(path);
    return info.isDirectory() ? "directory" : info.isFile() ? "file" : void 0;
  } catch {
    return void 0;
  }
}

// src/access.ts
var writeVerbList = ["status", "commit", "push"];
var DEFAULT_ACCESS = "read";
function ruleFor(path, rules) {
  const inside = rules.filter((rule) => isInside(rule.path, path));
  if (inside.length === 0) return void 0;
  return [...inside].sort((left, right) => right.path.length - left.path.length)[0];
}
function accessOf(entry, rules) {
  const rule = ruleFor(entry.path, rules);
  if (rule === void 0) return { mode: DEFAULT_ACCESS, verbs: [] };
  const verbs = rule.verbs.map((verb) => {
    if (!writeVerbList.includes(verb)) {
      throw new Error(
        `multi-repository: write verb ${JSON.stringify(verb)} for ${JSON.stringify(rule.path)} is not supported (supported: ${writeVerbList.join(", ")})`
      );
    }
    return verb;
  });
  const unique = [...new Set(verbs)];
  return { mode: unique.length === 0 ? "read" : "write", verbs: unique, grantedBy: rule.path };
}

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
  const { cwd, args, signal, timeoutMs, stdin } = options;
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
    const hooksPath = options.hooks === true ? [] : ["-c", "core.hooksPath=/dev/null"];
    const child = runner.spawn({
      argv: [executable, ...hooksPath, "-c", "core.pager=cat", ...args],
      cwd,
      env: { ...GIT_ENV, ...options.env },
      stdio: { stdin: stdin === void 0 ? "ignore" : "pipe", stdout: { maxBytes }, stderr: { maxBytes } },
      graceMs: 2e3,
      signal: combined
    });
    if (stdin !== void 0) {
      child.write?.(stdin);
      child.end?.();
    }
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
        const entry = {
          path,
          name: displayName(path),
          kind: "git",
          root: owner.path,
          explicit,
          access: accessOf(
            { path, name: displayName(path), kind: "git", root: owner.path, explicit },
            this.config.write ?? []
          )
        };
        entries.set(path, entry);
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
export {
  RepositoryRegistry,
  expandHome,
  firstLine,
  parseStatus
};

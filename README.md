[![DeepSeek Harness](https://img.shields.io/badge/DeepSeek%20Harness-plugin-4D6BFE)](https://github.com/topics/deepseek-harness)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](#license)
[![Node.js](https://img.shields.io/badge/node-%3E%3D24-brightgreen)](https://nodejs.org)

# dsh-multi-repository: multi-repo workspace for DeepSeek Harness

A **DeepSeek Harness** plugin (Cordis bundle) that turns a folder full of Git checkouts —
say `~/Documents/GitHub` with 50 clones — into a single workspace the agent can see all
at once. Ask *"where did I change something this week across my projects?"* or *"which
repos are behind origin?"* and get one answer instead of opening every folder by hand.

It registers three model tools:

| Tool | Answer |
|---|---|
| `multi_repo_status` | One call: **every** repository in the workspace with branch, upstream, `↑ahead ↓behind`, change counts (staged / modified / untracked / conflicts) and its access (`read` or `write: …`). Cache invalidated when a repo's index or HEAD changes. |
| `multi_repo_inspect` | One repository in detail: recent commits, working-tree diffstat and the exact `git` command for the full diff. |
| `multi_repo_write` | **One explicit Git command** — `status`, `commit` or `push` — on the repositories whose profile configuration grants that verb. Read-only is the default; nothing runs automatically. |

Works with any locally cloned repository — GitHub, GitLab, Bitbucket or plain folders —
as long as they are direct children of a configured root and contain a `.git`.

> Status: **0.2.0** — local multi-repo discovery, Git status and per-repository write
> access (`status`, `commit`, `push`), always on an explicit command. Listing/cloning
> remote GitHub repos (`gh repo list` / `gh repo clone`) is not included yet.

**If you are looking for:** a git multi-repo manager for coding agents, a way to give an
LLM agent an overview of many Git repositories at once, one-shot "which of my repos are
dirty / behind" summaries inside DeepSeek Harness, or a small, read-only alternative to
scripting `find ~/Documents/GitHub -name .git` yourself — this plugin is that. When you
decide a repository may be written, it gives the agent one explicit, allow-listed way to
commit or push there instead of a free-form terminal.

---

## Installation

The package ships with `lib/index.js` already built, so there is no build step on your
machine.

### From GitHub (Plugin Manager)

1. Open **Plugins → Add plugin** in DeepSeek Harness.
2. Paste `github:romildodcm/dsh-multi-repository` and confirm.
3. Enable the **Multi-repository** bundle under **Installed**.

> Verified on 2026-11-30 against the published repository: a fresh `git clone` of
> `romildodcm/dsh-multi-repository` already contains `lib/index.js`, `cordis.patch.yml`
> and `package.json`, so a `github:` install needs no build step.

Without configuration the plugin scans `~/Documents/GitHub`. For another path, see
[Configuration](#configuration) and [EXEMPLO-config.md](EXEMPLO-config.md).

### From the command line

```bash
dsh plugin --profile desktop add "github:romildodcm/dsh-multi-repository"
```

### Developer install (this checkout, via `link:`)

To edit the code and see the effect without publishing:

```bash
pnpm install
pnpm build                                  # writes lib/index.js
node scripts/install-desktop-profile.mjs    # link: in the profile + config row (with backup)
# restart DeepSeek Harness Desktop
```

The installer makes three changes in the profile (`~/.dsh/profiles/desktop/`):

1. adds `"<package>": "link:<this directory>"` to `dependencies` in `package.json` and
   adds the name to `dsh.profile.bundles`;
2. appends the row that defines the roots to `cordis.patch.yml`:

   ```yaml
   - id: multi-repository
     name: "@lattes/dsh-plugin-multi-repository"
     config:
       roots:
         - ~/Documents/GitHub
   ```

3. runs the Harness runtime's own pnpm inside the profile to materialize the link.

Another profile: `node scripts/install-desktop-profile.mjs --profile ~/.dsh/profiles/<name>`.

Without `--profile` the installer uses `DSH_PROFILE_DIR` (the profile directory) and, when
unset, `$DSH_HOME/profiles/desktop`. `DSH_PROFILE` is **not** a path: it holds the profile
*name* (`desktop`), and the old installer treated it as one — run from inside the app it
read `DSH_PROFILE=desktop` and looked for `<cwd>/desktop`. Fixed and covered by
`pnpm test` (30/30).

### Uninstall

In the UI: **Plugins → Installed → disable or remove**. Or:

```bash
node scripts/install-desktop-profile.mjs --uninstall   # undoes the three changes
```

The backup of the original files stays in `.multi-repository-backup/` inside the profile.

> **Maintainers:** the root `package.json` has `private: true` on purpose — what is
> distributed is the `dist/` produced by `pnpm pack` (`private: false`, no
> `dependencies`, `@deepseek-ai/dsh-tools` as a *peer*). See [Publishing](#publishing).

---

## Configuration

Every field is optional; a profile patch replaces the row's **entire** config, so repeat
the fields you want to keep.

| Field | Default | Meaning |
|---|---|---|
| `roots` | `['~/Documents/GitHub']` | Folders whose direct children are the workspace repositories. `~` is expanded. Only `.git` counts as a repository. |
| `include` | `[]` | Extra repositories outside the roots, listed explicitly (must point to a checkout). |
| `concurrency` | `6` | Parallel `git` probes (1–16). |
| `gitTimeoutMs` | `20000` | Maximum time per `git` command (1s–120s). |
| `gitCommand` | `git` | Git executable (resolved from the host PATH). |
| `logCount` | `10` | Commits listed by default in `multi_repo_inspect`. |
| `write` | `[]` | Repositories the agent may run explicit Git commands on. **Empty means every repository is read-only.** See [Write access](#write-access). |

Example with two roots and one extra repo:

```yaml
- id: multi-repository
  name: "@lattes/dsh-plugin-multi-repository"
  config:
    roots:
      - ~/Documents/GitHub
      - ~/work
    include:
      - ~/src/tools/dotfiles
    concurrency: 8
```

---

## Write access

Access is chosen **per repository**, and it is deny-by-default: a repository that is not
named under `write` is read-only, and an allowed one accepts only the verbs listed for
it. The agent never writes on its own — every change is one explicit `multi_repo_write`
call that names the verb and the repositories. Several repositories can be written in one
call when each one was granted that verb.

```yaml
- id: multi-repository
  name: "@lattes/dsh-plugin-multi-repository"
  config:
    roots:
      - ~/Documents/GitHub
    write:
      # This one repository may be committed and pushed, but only explicitly.
      - path: ~/Documents/GitHub/dsh-multi-repository
        verbs: [status, commit, push]
        canPush: true
      # A whole folder of repositories: status and commit, never push.
      - path: ~/Documents/GitHub/work
        verbs: [status, commit]
```

| Field | Default | Meaning |
|---|---|---|
| `path` | — | Repository directory, or a folder whose repositories are covered. Matched by canonical path, most specific row first. |
| `verbs` | `[status]` | Verbs allowed there: `status` (refresh the state), `commit` (stage everything incl. untracked and commit with a message) and `push` (current branch to its upstream). |
| `canPush` | `false` | Push is granted twice on purpose: the row must list `push` **and** set this. A typo cannot enable a push by accident. |

What `multi_repo_write` guarantees:

- **One verb per call**, and every named repository is checked against the policy first;
  a repository that lacks the verb is refused **by name** while the others still run.
- **Commit** stages with `git add -A`, commits with `GIT_EDITOR=true` and a fixed author
  (`DeepSeek Harness <deepseek-harness@localhost>`), and **runs the repository's hooks**
  (pre-commit, husky, commit-msg). It refuses an empty message and a tree with nothing to
  commit, so an empty "chore: update" cannot be produced without changes.
- **Push** never accepts `--force`, only pushes a branch that already has an upstream
  (`git push -u` stays a deliberate terminal step), and refuses when the working tree is
  dirty, so the pushed commit is exactly the one the agent inspected.
- **Reads stay inert**: `multi_repo_status` and `multi_repo_inspect` keep running with
  hooks disabled, so merely listing repositories never executes repository code.
- Destructive verbs (`reset --hard`, `clean -fd`, `stash drop`, `branch -D`, `worktree`)
  are not implemented and are not planned as tools.

`multi_repo_status` shows the access of every repository, so the prompt "commit the fix in
core-api" fails loudly instead of guessing:

```text
- core-api [clean]: main (write: status, commit)
- billing [clean]: main (read)
Access: 3 read-only, 1 writable (explicit commands only)
```

---

## What the agent sees

`multi_repo_status` returns, for example:

```text
51 repositories · 33 with changes · 0 unreadable · scanned 2026-11-23T13:32:22.563Z

- ADR [clean]: develop ↑0 ↓2 (read)
- core-api [modified 15]: development ↑0 ↓7 (write: status, commit)
- sync-engine [modified 49]: main ↑0 ↓16 (read)
- billing [clean]: detached at HEAD (read)
...
Totals pending push/pull: ↑3 ↓664
Access: 49 read-only, 2 writable (explicit commands only)
```

`multi_repo_inspect` adds recent commits, the diffstat and the diff command:

```text
core-api (/Users/you/Documents/GitHub/core-api) — development ↓7
Working tree: modified 15

Recent commits:
- 4f1c2ab Fix payload parser — (2026-11-21)
...

Diffstat:
 src/... | 12 +++++++-----
...
Full diff: git -C "..." diff HEAD --stat
```

Prompts that work well:

- "Use multi_repo_status and tell me which repositories have uncommitted changes."
- "Which repositories are behind origin? Use multi_repo_status."
- "With multi_repo_inspect on core-api, show me what changed and what the last commits did."
- "Run multi_repo_write verb=commit with message 'fix: parser' on sync-engine and adr."
- "With multi_repo_write verb=push, push dsh-multi-repository."

### Security boundary

The tools only act on repositories of sessions whose working directory is **inside** one
of the `roots` (canonical path comparison with `realpath`). A session opened elsewhere
gets an explicit refusal — the plugin does not become a global disk reader or writer.
Every `git` call runs with pager `cat`, prompts off, a timeout, and no shell; hooks are
disabled for read probes and enabled only for an explicit commit on a granted repository.

---

## What has been verified

Run on 2026-11-30 against the **DeepSeek Harness 0.2.2-rc.5** already installed (the app
was updated after the first version of this plugin, validated on 0.2.1-rc.5):

| Check | How | Result |
|---|---|---|
| Types (npm) | `pnpm typecheck` — strict TS against the `node_modules` copies | clean |
| Types (installation) | `pnpm typecheck:runtime` — compiles `src/` against sources **exported from the installed app** (TS cannot read inside `app.asar`, so the script exports to `typings/dsh-runtime/`) | 0 diagnostics in the plugin |
| Tests | `pnpm test` — real Git repositories in a temp dir, a bare remote, a pre-commit hook and the installer | 30/30 |
| Bundle | `pnpm verify:composition` — patch parsed with the loader's real YAML dialect and applied with `applyEntryPatches`; `lib/index.js` imported | ok |
| Real services | `.dsh-deps/smoke.mjs` — bundle mounted in a real Cordis `Context` with the real `ToolRuntime`, running `multi_repo_status` on `~/Documents/GitHub` | 52 repositories, 0 unreadable |

The installation typecheck exists because the normal one **would not have caught**
anything: it compares against the npm copies, not the code the app actually runs.

The smoke test found and fixed a real false positive: a folder with only `package.json` +
`pnpm-workspace.yaml` was treated as a repository. The rule is strict now — only a
`.git` (checkout directory or worktree/submodule file) is a repository.

> **Local status (2026-11-30):** registered in the `desktop` profile via `link:`. This
> repository is the plugin's own checkout; `~/Documents/GitHub` is just the workspace it
> scans.

---

## Development

```bash
pnpm build                 # src/ -> lib/index.js (esbuild, dependencies external)
pnpm typecheck             # tsc --noEmit against the npm copies
pnpm typecheck:runtime     # against the running installation (recommended)
pnpm test                  # node:test — real Cordis Context + faithful service fakes
pnpm verify:composition
pnpm check:runtime         # installation typecheck + tests
```

`pnpm typecheck:runtime` exports the DSH package sources it needs from inside `app.asar`
to `typings/dsh-runtime/` and compiles `src/` against them. It fails when the plugin uses
an API the installation does not have, and warns when an upgrade changes a dependency
signature (`typings/dsh-runtime-baseline.json`; regenerate with
`node scripts/typecheck-runtime.mjs --update-baseline` only after reading the new
diagnostics).

### Pitfalls already found (and closed)

- **`tsc` emitting next to the sources.** An accidental `tsc` produced CommonJS
  `src/*.js`; because imports use `./registry.js`, esbuild resolved those wrong `.js`
  files and the bundle mixed CJS into ESM (`exports is not defined`). The build now
  rejects any non-`.ts` file in `src/` and refuses CommonJS output.
- **TypeScript `paths` cannot see `app.asar`.** Pointing `paths` at the asar makes TS
  fall back silently to `node_modules`; hence the export-to-files approach.
- **Generated file that looks like source.** The output directory name (the package
  name) made TypeScript read the *first* file of the previous directory; the pin clears
  the directory before exporting.

### Layout

| File | Role |
|---|---|
| `src/index.ts` | Plugin entry: `name`, `inject`, `Config` (Schemastery) and `apply`. Publishes the `ctx.multiRepo` service. |
| `src/registry.ts` | Workspace registry: roots, repository discovery, cache and concurrent Git scan. |
| `src/git.ts` | `git` execution through the host `subprocess` service (literal argv, timeout, cancellation, isolated environment). |
| `src/paths.ts` | Canonical paths, containment and discovery of the direct children of a root. |
| `src/detect.ts` | Pure "what is a repository" rule (testable without `fs`). |
| `src/access.ts` | Per-repository access policy: which repositories are read-only, which verbs each may run, most specific row wins. |
| `src/tools.ts` | The three model tools. |
| `cordis.patch.yml` | The bundle patch: one `insert` line that mounts the plugin. |

### Why `lib/index.js` is a bundle

The Harness loader imports each plugin row by a module specifier. The plugin bundle is
emitted with `--packages=external`: `@deepseek-ai/cordis`, `@deepseek-ai/dsh-tools` and
`@deepseek-ai/schemastery` resolve from the profile's `node_modules`, so there are never
two copies of cordis (which would break service injection) nor two tool-runtime versions.

### Testing against real services

The `test/` suites use a real Cordis `Context` with faithful service fakes. For a smoke
test against the real `ToolRuntime` and the machine's Git:

```bash
cd .dsh-deps && pnpm install && node smoke.mjs            # default root: ~/Documents/GitHub
node smoke.mjs ~/work                                     # or explicit roots
```

`.dsh-deps/` only holds Desktop dependencies (it is not part of the published bundle).

---

## Publishing

The repository is set up for both usual channels. Nothing here has been executed yet —
it is the runbook.

### To GitHub (the `github:` install)

```bash
git init -b main
git add -A
git commit -m "feat: multi-repository bundle for DeepSeek Harness"
gh repo create romildodcm/dsh-multi-repository --public --source=. --remote=origin --push
```

`github:user/repo` installs through the Plugin Manager; `package.json` already points
`repository`/`homepage`/`bugs` at that address. Override `romildodcm` if the owner
changes, and update those three fields too.

### To npm (the by-name install)

```bash
pnpm pack                # build + dist/ (private: false, no devDependencies)
cd dist && npm publish   # publishes the assembled package, not the root
```

The published name is `@lattes/dsh-plugin-multi-repository`; adjust the scope if you
publish under another account (`publishConfig.access: public` is already set).

### Checklist

- `pnpm check:runtime` passes (compiles against the running installation) and `pnpm test`
  passes (30 tests).
- `pnpm pack` works and, in `dist/`, the isolated load works.
- The README describes only what has been verified; **Known limitations** lists what the
  plugin does **not** do.
- Bump `version` on every change (`0.1.0` was the read-only release, `0.2.0` adds
  per-repository write access).

---

## Known limitations

- **Writes are opt-in and narrow.** Only `status`, `commit` and `push` exist, only on
  repositories granted that verb, and only on an explicit call. There is no `fetch`,
  `pull`, `pull --ff-only`, branch switching, staging of a subset of files or pushing a
  branch without an upstream; those stay terminal work. A `pull`/`sync` verb for clean,
  granted repositories is the natural next step.
- **Deny by default without configuration.** Upgrading to 0.2.0 adds no write on its own:
  every repository keeps read-only access until a `write` row names it.
- **One root at a time for the agent.** The agent still has one working directory per
  session; the plugin gives the overview, it does not run commands in every repo. To work
  *inside* a specific repo there is the native `working_directory` tool and the
  experimental **Git Worktrees** bundle.
- **Cache window.** `multi_repo_status` reuses the scan while each repo's index/HEAD files
  are unchanged; pass `refresh: true` after operations that change state without touching
  the index (e.g. `git commit --amend` does touch it; `git fetch` does not).
- **UI.** This slice has no client panel. The sidebar with the state of every repository
  is the natural slice 3 (it needs a `client.js` compiled for the browser and a typed
  `Remote` for the host).

## License

MIT — see [LICENSE](LICENSE).

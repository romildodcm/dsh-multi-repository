# Renaming the folder and repository: `multi-repository` → `dsh-multi-repository`

The project folder is now a Git repository (initial commit only, nothing published), so
renaming is safe — **as long as** the folder moves *and* the Harness profile learns the new
path. The profile installs the plugin via `link:` with an **absolute path**
(`link:/Users/.../GitHub/multi-repository`), so moving the folder alone breaks the plugin
on the next profile `pnpm install`.

## Steps (in order)

```bash
cd ~/Documents/GitHub

# 1. Move the folder. This document travels with the project.
mv multi-repository dsh-multi-repository

# 2. Repoint the installed plugin at the new path.
cd dsh-multi-repository
node scripts/rename-profile-link.mjs

# 3. Check before the first push.
grep -n "dsh-multi-repository" ~/.dsh/profiles/desktop/package.json
ls -l ~/.dsh/profiles/desktop/node_modules/@lattes/
```

Step 2 is **mandatory**. Without it the profile symlink points at a folder that no longer
exists and the bundle fails to load on the next restart.

The script was tested on a full copy (renamed folder + copied profile): it rewrites the
path, runs the runtime's pnpm in the profile and confirms with `realpath` that the symlink
lands on the new checkout. If the check fails it exits with an error instead of pretending
to succeed.

If you would rather not use the script, reinstalling from the new path is equivalent:

```bash
# alternatives to the script
# (a) in the UI: Plugins → Installed → remove, then Add plugin with the new path
# (b) through the agent's plugin_manager:
#     install_bundle  target: link:/Users/<you>/Documents/GitHub/dsh-multi-repository
```

## Already updated in this repository

- `package.json`: `repository`, `homepage` and `bugs` already point at
  `github.com/romildodcm/dsh-multi-repository`.
- README: install instructions use `github:romildodcm/dsh-multi-repository`.

## What changes and what does not

| Item | Changes? |
|---|---|
| npm package name (`@lattes/dsh-plugin-multi-repository`) | **No** — the repo name is independent of the package name. |
| Folder and repository URL | Yes: `dsh-multi-repository`. |
| Install command for users | Yes: `github:romildodcm/dsh-multi-repository`. |
| Install format (`git init` … `gh repo create`) | **No** — the new folder is a normal directory, as before. |

## After the rename: first push

```bash
cd ~/Documents/GitHub/dsh-multi-repository
git init -b main
git add -A && git commit -m "feat: multi-repository bundle for DeepSeek Harness"
gh repo create romildodcm/dsh-multi-repository --public --source=. --remote=origin --push
```

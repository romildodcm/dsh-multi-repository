# Configuration example: multi-repository

The plugin already runs with the defaults: the workspace root is `~/Documents/GitHub`.
To change roots or tune the behaviour, append the block below to the profile's
`cordis.patch.yml` (`~/.dsh/profiles/desktop/cordis.patch.yml`). The YAML is live — copy
and paste as is:

```yaml
- id: multi-repository
  name: "@lattes/dsh-plugin-multi-repository"
  config:
    roots:
      - ~/Documents/GitHub
      - ~/work
    include:
      - ~/src/dotfiles
    concurrency: 8
```

## Rules

- A patch replaces the row's **entire** config: repeat every field you want to keep;
  fields left out fall back to their defaults.
- `roots` takes absolute paths or paths starting with `~`. Only a `.git` (checkout
  directory or worktree/submodule file) counts as a repository, and **only direct
  children** of a root are scanned.
- `include` lists standalone repositories that live outside the roots.
- `write` chooses which repositories accept explicit commands. Without it every
  repository is read-only. See **Write access** in the [README](README.md#write-access).
- The patch is applied live (HMR), without restarting the app.
- Full field table: **Configuration** section of the [README](README.md#configuration).

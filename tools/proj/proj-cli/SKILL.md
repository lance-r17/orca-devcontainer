---
name: proj-cli
description: Manage projects, agent skills, declarative manifests, environment bot charters, and the Orca server in this devcontainer through the `proj` CLI. Use when cloning GitHub repos into /workspaces/projects (categories work/personal/oss/experiments/learning/tools), listing or installing agent skills from configured sources (mattpocock, pstack), exporting or applying declarative manifests, syncing declared environment-level bot SOUL.md and skills/, auditing skill hygiene with doctor, or checking the Orca server or creating a pairing link. For machine parsing pass --json to read, manifest, and bot-sync commands.
---

# proj CLI

`proj` manages this devcontainer: project clones under `/workspaces/projects`, agent-skill
sources and installs, and the Orca server. Run `proj` with no arguments for the interactive
TUI (humans only — it needs a TTY). Everything below is non-interactive and headless-safe.

## Projects

Projects live in `/workspaces/projects/<category>/<name>`. Categories:
`work`, `personal`, `oss`, `experiments`, `learning`, `tools`.

```bash
proj project list [--json]          # name, category, branch, changes, sync, last, remote
proj project categories [--json]    # name + description of each category
proj project clone <category> <owner/repo|url>   # gh-authenticated for GitHub
proj project move <category/name> <target|root>  # re-categorize; rewrites skill paths
proj project fetch-all              # refresh all remotes (never hangs on auth prompts)
proj web list [--json]              # discovered listening services (port/process/URLs)
proj web url <port> [--local|--tailnet]   # one URL; tailnet = iPhone via Tailscale
proj web qr <port> [--png <path>]   # ASCII QR of the tailnet URL, or PNG file for bots
proj web registered [--json]        # managed services (name/port/status/command)
proj web start <name> <port> -- <cmd>   # register + daemonize; auto-restarts on container start
proj web stop|restart <name>        # lifecycle; restart re-runs the registered command
proj web logs <name>                # print the service log
proj web rm <name> --yes            # stop + drop the registration
proj project delete <category/name> --yes        # DESTRUCTIVE, see rules below
```

## Skills

Skill sources are git repos of Agent Skills (`<skill>/SKILL.md`), cached locally;
installed skills are copied to `~/.agents/skills` (user scope) or a project's
`.agents/skills` (project scope). Configured sources: `proj skill sources`.

```bash
proj skill sources [--json]
proj skill list <source> [--json]      # path, category, skill, installed, description
proj skill sync <source>               # pull the cached source repo
proj skill preset <source>             # the source's recommended starter set
proj skill installed [--json]          # + staleness status: current/outdated/unknown
proj skill install <source> <skill> [--scope user|project] [--project <cat/name>]
proj skill upgrade                     # re-install outdated skills from sources
proj skill doctor [--json]             # untracked dirs, missing files, category hygiene warnings
proj skill remove <skill> --yes        # DESTRUCTIVE, see rules below
```

`proj skill doctor` emits non-fatal `category-skill-warning` rows (exit 0) if untracked `.agents/skills/*` directories exist directly inside a non-git **Category** directory (for example `/workspaces/projects/learning/.agents/skills/<skill>`).

After installing or upgrading skills, tell the user to run `/reload` in active pi
sessions to pick them up.

## Manifests

Export and idempotently apply declarative devcontainer state (project clones, skill **Sources**, skill **Installs**, and optionally `proj web` registrations) for fresh-volume recovery:

```bash
proj manifest export <dir> [--include-web] [--json]
proj manifest apply <dir> [--dry-run] [--include-web] [--force] [--json]
```

- `manifest export` atomically writes `LC_ALL=C`-sorted, secret-free TSV snapshots into `<dir>/`:
  - `projects.tsv` (`<category>\t<origin-url>`, skipping repos without `origin` with a warning)
  - `skills-sources.tsv` (from `$PROJ_SOURCES_FILE`)
  - `skills-installed.tsv` (from `$PROJ_MANIFEST`, with portable `~/` user **Scope** and `$PROJ_ROOT`-relative project **Scope** paths)
  - `web.tsv` (only with `--include-web`, command credentials/secret env/flags scrubbed)
  - Never reads `.env`, SSH keys, tokens, or `.git` internals beyond `git remote get-url origin`.
- `manifest apply` rejects unsafe paths (`..`, leading `/`, NUL/control characters) before touching disk, runs with `GIT_TERMINAL_PROMPT=0`, adds and syncs missing **Sources**, clones missing repos into their **Category** folders (never modifying existing dirty worktrees or remotes), installs/upgrades missing or outdated `user` and `project` **Scope** skills (preserving newer/local installs unless `--force`), and registers missing `proj web` entries only when `--include-web` is passed (never starting or restarting daemons).
- Pass `--dry-run --json` to preview planned changes with zero filesystem mutations.

## Bot sync

Back up or restore `SOUL.md` and `skills/` for explicitly declared environment-level Orca bots between `<dir>/bots/<bot-id>/` and `${ORCA_BOTS_DIR:-$HOME/.orca/bots}/<bot-id>/`:

```bash
proj bot-sync [apply|export] <dir> [--bots csv] [--exclude csv] [--mode apply|export] [--dry-run] [--json]
```

- Default mode is `apply`; pass `export` (subcommand) or `--mode export` to back up from `$ORCA_BOTS_DIR`.
- Bot list MUST be explicitly declared via `--bots` (for example `--bots env-bot,notes-bot`), `$PROJ_BOT_SYNC_BOTS`, `<dir>/bots.tsv`, or `<dir>/bots/bots.txt`. Empty or undeclared bot sets fail cleanly.
- Syncs **only** `SOUL.md` and `skills/` (excluding `.env`, `.git`, and secret files). Never touches `AGENTS.md`, `CLAUDE.md`, `bot.json`, `MEMORY.md`, `memory/`, or `~/.config/orca`.
- Safety fences against repo-owned bots: validates `<bot-id>` against `^[A-Za-z0-9][A-Za-z0-9._-]*$`, refuses/skips bots matching `--exclude` / `$PROJ_BOT_SYNC_EXCLUDE` / `<dir>/bots/exclude.txt` globs (for example `repo-*`), refuses/skips symlinks pointing outside `$ORCA_BOTS_DIR` or `<dir>/bots`, and refuses/skips bots with `.repo-managed` / `.proj-bot-ignore` marker files or repo-managed headers/metadata in `SOUL.md` or `bot.json`.

## Orca server

```bash
proj server status [--json]            # running, endpoint, pairing_url
proj server pair-url [address]         # fresh link from the running server, no restart
proj server restart --yes              # disconnects clients briefly
```

## Rules for agents

- Parse output with `--json` on read commands, `manifest`, `bot-sync`, and `skill doctor`.
- Preview `manifest apply` and `bot-sync` with `--dry-run --json` before applying changes, and only pass `--force` or `--include-web` when explicitly intended.
- Never bypass `bot-sync` repo-owned bot exclusions or sync repo-managed bot directories.
- Never run `project delete`, `skill remove`, or `server restart` unless the user
  explicitly asked for that operation in this conversation.
- `project clone` picks the category by intent (see `proj project categories` for
  each one's description): `experiments` for spikes and throwaways, `learning` for
  tutorials/reference clones, `oss` for upstreams you contribute to,
  `work`/`personal`/`tools` otherwise. Ask the user when unclear.
- Do not run `skill upgrade` in the middle of a task that depends on a skill's
  current wording; report that skills are outdated instead.
- Errors exit non-zero with a message on stderr; stop and report rather than retrying
  in a loop.
- If you pulled or edited changes to `tools/proj/` in the devcontainer repo, refresh
  this skill and the CLI cache with `proj self install-skill`; it also runs
  automatically on every container start.

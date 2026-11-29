---
name: proj-cli
description: Manage projects and agent skills in this devcontainer through the `proj` CLI. Use when cloning GitHub repos into /workspaces/projects (categories work/personal/oss/experiments/learning/tools), listing or installing agent skills from configured sources (mattpocock, pstack), upgrading or auditing installed skills, or checking the Orca server or creating a pairing link. For machine parsing pass --json to read commands.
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
proj skill doctor [--json]             # untracked dirs, missing files
proj skill remove <skill> --yes        # DESTRUCTIVE, see rules below
```

After installing or upgrading skills, tell the user to run `/reload` in active pi
sessions to pick them up.

## Orca server

```bash
proj server status [--json]            # running, endpoint, pairing_url
proj server pair-url [address]         # fresh link from the running server, no restart
proj server restart --yes              # disconnects clients briefly
```

## Rules for agents

- Parse output with `--json` on read commands; write commands print human lines.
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

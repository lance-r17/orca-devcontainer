---
name: proj-cli
description: Manage projects, agent skills, recovery snapshots, environment bot charters, unified LLM quota visibility, and the Orca server in this devcontainer through the `proj` CLI. Use when cloning GitHub repos into /workspaces/projects (categories work/personal/oss/experiments/learning/tools), listing or installing agent skills from configured sources (mattpocock, pstack, humanlayer), exporting or applying recovery snapshots, syncing declared environment bot SOUL.md and skills/, auditing skill hygiene with doctor, inspecting LLM quota pools with quota, or checking the Orca server or creating a pairing link. For machine parsing pass --json to read, manifest, bot-sync, and quota commands.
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
proj web registered [--json]        # managed services (name/port/status/pid/command)
proj web status [<name>] [--json]   # single or all managed service status
proj web start <name> <port> -- <cmd>   # register + daemonize under supervisor; auto-restarts on container start
proj web ensure <name> <port> [--reload] [--respect-stopped] [--json] -- <cmd>  # atomic single-owner start/reload
proj web stop|restart <name>        # lifecycle; verifies PID/identity before signaling
proj web logs <name>                # print the service log
proj web rm <name> --yes            # stop + drop the registration
proj web autostart                  # replay web.tsv (0=ok, 2=port-conflict only, 1=hard error)
proj web launcher <status|start|stop> [--allow-non-pid1] [--json]  # PID-1 launcher daemon
proj web doctor [--json]            # read-only runtime smoke probes (<2s, zero state mutations)
proj project delete <category/name> --yes        # DESTRUCTIVE, see rules below
```

`proj web doctor [--json]` performs fast (`< 2s`), strictly read-only runtime smoke verification with zero upstream LLM requests and zero `$PROJ_STATE` mutations (exiting `0` when `ok: true`, `1` on any failure, `2` on invalid flags). `.devcontainer/post-start.sh` starts the PID-1 **Web launcher** (`.devcontainer/start-proj-web-launcher.sh`) before `proj web autostart` / `kb setup` / `quota setup` and runs `proj web doctor` as its final startup check, requiring all active (non-`.stopped`) registered **Managed services** to serve HTTP `200` on `/health` and turning a previously warning-only `proj web autostart` port-conflict into a non-zero startup hook exit if unresolved:
- **Launcher Check (`checks.launcher`)**: Strictly read-only inspection verifying `$PROJ_WEB_RUN/.launcher/` (exact `0700` non-symlink owner dir), `$PROJ_WEB_RUN/.launcher/launcher.sock` (non-symlink exact `0600` socket owned by the current UID), `.launcher/launcher.meta` (exact `0600`) + `pidfd` + `/proc/<pid>/stat` + `cmdline` identity, `{"action":"ping"}` liveness, and whether `launcher_ppid == 1` (`detached_to_pid1: true`). Fails `ok: false` on symlinked/unsafe dirs/sockets (`unsafe_launcher_dir`, `launcher_socket_unsafe_permissions`), corrupt metadata, or ping/identity mismatch; emits non-fatal `warn` when the launcher is stale, absent while active services exist, or running with `ppid != 1`.
- **Check A — Managed Service Supervisor & `/health` Liveness**: Inspects every registered **Managed service** in `$PROJ_WEB_REGISTRY`. Services carrying a regular non-symlink `.stopped` marker (checked with `O_NOFOLLOW`) are reported as `stopped` (`stopped_intentionally: true`) without failing `ok`; active services must have `supervised: true`, `supervisor_state: "running"`, verified supervisor & child `/proc/<pid>/stat` + `cmdline` identity (zero unrelated `/environ` reads), `/proc` socket-inode listener ownership scoped to `child_pid`'s tree (`port-conflict` fails), and loopback `GET http://127.0.0.1:<port>/health` returning HTTP `200` status line without reading bodies under a shared `< 2s` wall-clock deadline (`deadline_exceeded` on expiry). Each active item also reports `supervisor_ppid`, `detached_to_pid1`, `subreaper_captured`, `launcher_used`, `warnings`, and `remediation` when a supervisor's `PPID != 1` (subreaper-captured).
- **Check B — Allowed-Host Header Regression Probe (`quota-mcp`)**: When `quota-mcp` is active and `${QUOTA_STATE:-$HOME/.config/quota}/http.env` (opened strictly via dirfd-anchored `O_NOFOLLOW` with `fstat` validating regular file, owner UID, `<= 16 KiB` size, and `0600`/`0400` permissions before reading) sets both `QUOTA_ALLOWED_HOSTS` and `QUOTA_HTTP_TOKEN`, probes loopback `GET /health` with `Host: <first-allowed-host>:<port>` and asserts HTTP `200` status line (catching `403 Forbidden host` regressions) while strictly redacting hostnames, tokens, and raw exception strings across stdout, stderr, and JSON. Reports `skip` cleanly when `quota-mcp` is absent/stopped or `http.env` is absent/incomplete.
- **Check C — Unauthenticated `/mcp` Write-Fence Probe (`kb-mcp`)**: When `kb-mcp` is active, sends an unauthenticated JSON-RPC `POST http://127.0.0.1:<port>/mcp` `tools/list` request (`Accept: application/json, text/event-stream`) bounded by the shared wall-clock deadline and response cap, asserting `HTTP 200` with a non-empty `result.tools` list where all mutating tools (`kb_save_draft`, `kb_promote`, `kb_delete_draft`, `kb_ingest_youtube`) remain excluded without `Bearer KB_MCP_TOKEN`. Reports `skip` cleanly when `kb-mcp` is absent or `.stopped`.

Managed `proj web` **Managed services** run behind a zero-dependency Python 3 per-service supervisor (`tools/proj/web-supervisor.py`) that performs double-fork detachment (`setsid`, non-leader `setpgid(0, 0)`, `/dev/null` stdin, UID-verified regular `0600` log stdout/stderr via `O_NOFOLLOW` + `fchmod`, closes inherited FDs including lock FDs, ignores `SIGHUP`, and strips transient launch-session/IPC variables matching prefixes `ANTIGRAVITY_*`, `TMUX*`, `VSCODE_*`, `ORCA_AGENT_*`, `ORCA_TERMINAL_*`, `ORCA_CHAT_*`, `ORCA_STRUCTURED_*`, `ORCA_SESSION_*`, `ORCA_WORKTREE_*`, `ORCA_DISPATCH_*` and exact names `ORCA_PAIRING_CODE`, `TERM_SESSION_ID`, `STY`, `WINDOW`, `WT_SESSION`, `ITERM_SESSION_ID`, `SSH_TTY`, `GPG_TTY`, `_PROJ_WEB_LOCK_BASHPID`, `_PROJ_WEB_LOCK_FD`), logs timestamped supervisor/child lifecycle events (start, PID, unexpected exit code or signal name/number, bounded `1s..30s` exponential backoff resetting after `60s` healthy uptime, and explicit stop), persists distinct supervisor identity (`pid`, `pgid`, `/proc/<pid>/stat` start time, random `instance_id`, canonical `$PROJ_STATE`, `launcher_used`, and `supervised: true`) under `$PROJ_STATE/web-run/<name>.meta` alongside child identity (`child_pid`, `child_starttime`, restarts, and supervisor state) in `$PROJ_WEB_RUN/<name>.supervisor.json`, and serializes registry updates and `start`/`ensure`/`stop`/`restart`/`rm`/`autostart` operations under an exclusive lock (`$PROJ_STATE/web.lock`).

To prevent `orca-provider-exec` (`PR_SET_CHILD_SUBREAPER`) from capturing double-forked supervisors started by Orca agent sessions and `SIGKILL`ing them on session teardown, `.devcontainer/start-proj-web-launcher.sh` (invoked in `.devcontainer/post-start.sh` outside `orca-provider-exec`) starts the single-instance PID-1 **Web launcher** daemon (`tools/proj/web-launcher.py`) under an exclusive lifetime `flock(2)` (`$PROJ_WEB_RUN/.launcher/launcher.lock` inside exact `0700` `$PROJ_WEB_RUN/.launcher/`, keeping service name `launcher` unreserved). `web-launcher.py` binds `.launcher/launcher.sock` strictly `0600`, enforces exact `0700` on `.launcher/` and `0600` on `.launcher/launcher.meta`, holds the exclusive `launcher.lock` flock across `stop` artifact cleanup/live-owner re-verification, refuses to start outside PID 1 unless `--allow-non-pid1` is passed for hermetic tests, never sets `PR_SET_CHILD_SUBREAPER` (so stopping or restarting `web-launcher` never affects already-running services), authenticates same-UID peers via `SO_PEERCRED` (`uid == os.geteuid()`), enforces monotonic deadlines per protocol phase, verifies read-only via `/proc/self/fdinfo` (`FLOCK ADVISORY WRITE`, never calling `flock()` on the client FD) that an `SCM_RIGHTS` `$PROJ_STATE/web.lock` FD is already exclusively locked (`LOCK_EX`, rejecting unlocked or `LOCK_SH` FDs) and retains that `web.lock` FD open across the entire transaction (`launch` -> `ready` -> `go` / `abort`), verifies committed `0600` `<name>.meta` before unlinking `.stopped`/`.supervisor.json` and writing `go_fd` (else aborts via verified `pidfd` without clearing `.stopped`), pins `web-supervisor.py` and canonical `$PROJ_STATE` paths internally (never accepting arbitrary client paths, env maps, or secrets; `quota setup` and `kb setup` always pass non-secret `--state-dir` / `--root` so `0600`/`0400` `http.env` works cleanly under stripped launcher env), logs strictly allowlisted zero-secret UTC events to `0600` `.launcher/launcher.log`, and executes the synchronous `ready` -> `.meta` -> `go` / fail-closed `abort` handshake. When `_web_launch_daemon` detects a healthy exact-`0600` `.launcher/launcher.sock` inside exact-`0700` `.launcher/`, it delegates spawning to the PID-1 launcher so the resulting `web-supervisor.py` reparents directly to PID 1 (`docker-init`); it fails closed on symlinked/non-exact-mode/foreign-owned dirs or sockets and falls back cleanly to direct double-fork spawn only when `.launcher/` / `.launcher/launcher.sock` is absent or stale (`launcher.lock` unheld), warning on stderr if the launched supervisor is captured by a non-PID-1 subreaper. `proj web launcher <status|start|stop> [--allow-non-pid1] [--json]` manages the launcher daemon directly. `proj web start`, `restart`, and `ensure` verify socket-inode listener ownership under the supervised tree (`PROJ_WEB_START_WAIT_MS` default `2000`, `0` skips for non-listening test commands) and fail closed without reporting `running` if bind-wait fails; on readiness timeout or registry-write failure rollback, runtime `.meta`/`.supervisor.json` files and newly added registrations are deleted only when `pidfd` stop positively confirms termination (`rc == 0`), preserving metadata and registration with a distinct cleanup-refusal diagnostic whenever stop verification is denied or unconfirmed. `proj web ensure` honors `$PROJ_WEB_RUN/<name>.stopped` under `--respect-stopped` regardless of port changes or old-port occupation, rejects or waits on `restarting`/`stopping` states rather than spoofing `running`, and cleanly transitions pre-upgrade `legacy` or surviving `unsupervised` managed processes to a verified supervised instance. `proj web stop <name>` and `proj web rm <name> --yes` also inspect and verify orphaned `$PROJ_WEB_RUN/<name>.meta`/`.supervisor.json` metadata even when no `web.tsv` row exists, validating required primary `.meta` identity fields (`pid`, `pgid`, `starttime`, `instance_id`, `state_dir`, optional boolean `supervised`) and reconciling both `.meta` and `.supervisor.json` before suppressing fallback, deleting runtime files and registration only after `pidfd` stop confirms termination (`0`) or zero live managed processes with coherent/absent `.meta` (`10`); zero verified handles never authorize cleanup when a primary `<name>.meta` record is present but invalid/unverifiable or contradicts live `<name>.supervisor.json` identity, failing closed preserving metadata and any registration row whenever stop verification is refused or unconfirmed. `proj web stop <name>` terminates both the supervisor and its child/descendant processes via kernel-bound `pidfd`s and records `$PROJ_WEB_RUN/<name>.stopped` honored by the supervisor, `proj web autostart`, and `proj web ensure --respect-stopped` until `proj web restart <name>` or `proj web rm <name> --yes`. `proj web status <name> --json` preserves string fields (`name`, `port`, `status`, `pid`, `command`, reporting `running`, `restarting`, `stopping`, `legacy`, `unsupervised`, `stopped`, `port-conflict`, or `unverifiable`) plus additive supervision fields (`supervised`, `stopped_intentionally`, `starttime`, `child_pid`, `child_starttime`, `restarts`, `supervisor_state`, `last_exit_code`, `last_exit_signal`, `supervisor_ppid`, `detached_to_pid1`, `launcher_used`). Lifecycle commands and `web-supervisor.py` preflight `pidfd_open` + `pidfd_send_signal` + `/proc/self`, pin direct children via `pidfd_open` before `waitpid` reaping so PGIDs remain pinned and un-reusable during stop/descendant cleanup, and deliver signals strictly via kernel-bound `pidfd` handles (`pidfd_open` + `/proc` verification + `pidfd_send_signal`, zero bare-PID `kill` or post-reap `killpg`). Whenever verification is unavailable or denied (e.g. `EPERM`/`EACCES`/`ENOSYS`), `status`/`registered` report `unverifiable` while preserving `web-run/<name>.meta`, and lifecycle mutations fail closed without signaling or removing metadata or affecting unrelated **Discovered listeners** on **Port conflict** (`port-conflict`). `proj web autostart` returns `0` when all services are running/started/transitioned, `2` when only **Port conflict** (`port-conflict`) occurred (so container `post-start.sh` warns and continues remaining setup steps, while any unresolved **Port conflict** still causes the final `proj web doctor` hook to exit `post-start.sh` non-zero), and `1` on hard registry, lock, verification (`unverifiable`), or launch failures. `$PROJ_STATE` and `$PROJ_CACHE` must reside on trusted user-owned storage.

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
proj skill install-preset <source> [--scope user|project] [--project <cat/name>]
proj skill upgrade                     # re-install outdated skills from sources
proj skill doctor [--json]             # untracked dirs, missing files, category hygiene warnings
proj skill remove <skill> --yes        # DESTRUCTIVE, see rules below
proj skill source-add <name> <url>     # register a validated skill source repo
proj skill source-remove <name> --yes  # DESTRUCTIVE, validates source + cache containment
```

Fresh initialization (`proj_init`) seeds three curated **Sources** (`mattpocock`, `pstack`, and `humanlayer` at `https://github.com/humanlayer/skills.git`) when creating a fresh/empty `sources.tsv`, and seeds `$PROJ_STATE/presets/humanlayer.txt` with five daily skills (`show-me`, `rpi`, `visual-pr`, `improve-claude-md`, `narrow-react-prop-types`; workflow scaffolding skills `design-control-loop` and `build-iterated-agentic-loop` remain opt-in via `proj skill install humanlayer <skill>`). Nested layouts such as `plugins/<plugin>/skills/<skill>/SKILL.md` are discovered recursively, and skill lookups fall back to exact YAML frontmatter `name:` matching when no directory basename matches.

`proj skill source-add <name> <url>` validates the **Source** identifier, rejects URLs with userinfo/tokens/traversal/query/fragment, and refuses duplicates. `proj skill install-preset <source>` reads non-comment lines from `$PROJ_STATE/presets/<source>.txt` and installs each skill non-interactively via `skill_install` under `--scope user` (default) or `--scope project --project <cat/name>`, failing non-zero if the source or preset is missing/empty or any install fails.

`proj skill source-remove` requires a valid **Source** identifier, exact column-1 membership in `sources.tsv`, and canonical `realpath` containment under `$PROJ_CACHE/sources/` before removing cached directories.

`proj skill doctor` emits non-fatal `category-skill-warning` rows (exit 0) if untracked `.agents/skills/*` directories exist directly inside a non-git **Category** directory (for example `/workspaces/projects/learning/.agents/skills/<skill>`).

After installing or upgrading skills, tell the user to run `/reload` in active pi
sessions to pick them up.

## Recovery snapshots

Export and idempotently apply a portable **Recovery snapshot** (project clones, skill **Sources**, skill **Installs**, and optionally executable `proj web` registrations) for fresh-volume recovery:

```bash
proj manifest export <dir> [--include-web] [--json]
proj manifest apply <dir> [--dry-run] [--include-web] [--trust-web-commands] [--force] [--json]
```

- `manifest export` validates target paths and URLs before committing, then atomically writes `LC_ALL=C`-sorted TSV files into `<dir>/`:
  - `projects.tsv` (`<category>\t<origin-url>`, skipping repos without `origin` with a warning)
  - `skills-sources.tsv` (from `$PROJ_SOURCES_FILE`)
  - `skills-installed.tsv` (from the live **Manifest** `$PROJ_MANIFEST`, with portable `~/` user **Scope** and `$PROJ_ROOT`-relative project **Scope** paths)
  - `web.tsv` (only with `--include-web`; **executable autostart configuration** — fails closed if obvious secret assignments/tokens appear, includes a review header, and is never claimed to be secret-free)
  - Never reads `.env`, SSH keys, tokens, or `.git` internals beyond `git remote get-url origin`.
- URL validation fails closed on query strings (`?...`), fragments (`#...`), unsupported/ambiguous schemes, whitespace/control characters, SSH password userinfo, or known token patterns (`ghp_`, `gho_`, `github_pat_`, `glpat-`, `sk-`, `orca://pair`, `x-access-token`, `oauth2:`). Clean `http(s)://` userinfo is stripped with a warning; passwordless `git@host:...` SSH URLs are preserved.
- `manifest apply` rejects unsafe paths (`..`, leading `/`, NUL/control characters, and symlink escapes on snapshot TSVs, source caches, clone targets, or skill install paths) before touching disk, runs with `GIT_TERMINAL_PROMPT=0`, adds/refreshes **Sources** (reporting `updated` when cache `HEAD` advances), clones missing repos into their **Category** folders (never modifying existing dirty worktrees or remotes), installs/upgrades missing or outdated `user` and `project` **Scope** skills (preserving newer/local installs unless `--force`), and registers missing `proj web` entries only when both `--include-web` and `--trust-web-commands` are passed (never starting or restarting daemons).
- **Snapshot stability**: `manifest apply` preflights the recovery snapshot directory and its TSV files before parsing; keep the snapshot directory and TSV files stable (not concurrently modified or replaced) for the duration of `manifest apply`.
- Pass `--dry-run --json` (including with `--include-web`) to preview planned changes safely with zero filesystem mutations.

## Bot sync

Back up or restore `SOUL.md` and `skills/` for explicitly declared **Environment bots** between `<dir>/bots/<bot-id>/` and `${ORCA_BOTS_DIR:-$HOME/.orca/bots}/<bot-id>/`:

```bash
proj bot-sync [apply|export] <dir> [--bots csv] [--exclude csv] [--mode apply|export] [--adopt] [--dry-run] [--json]
```

- Default mode is `apply`; pass `export` (subcommand) or `--mode export` to back up from `$ORCA_BOTS_DIR`.
- Bot list MUST be explicitly declared via `--bots` (for example `--bots env-bot,notes-bot`), `$PROJ_BOT_SYNC_BOTS`, `<dir>/bots.tsv`, or `<dir>/bots/bots.txt`. Empty or undeclared bot sets fail closed.
- Syncs **only** `SOUL.md` and `skills/` (excluding `.env`, `.git`, and secret files) plus the `.env-bot-managed` ownership marker. Never touches `AGENTS.md`, `CLAUDE.md`, `bot.json`, `MEMORY.md`, `memory/`, or `~/.config/orca`.
- **Fail-closed ownership & containment**:
  - Negative **Repo-managed bot** fences are ALWAYS active (even with `--adopt`): refuses bots matching `--exclude` / `$PROJ_BOT_SYNC_EXCLUDE` / `<dir>/bots/exclude.txt` / `$PROJ_STATE/bot-sync-exclude.txt` globs (for example `repo-*`), refuses symlinked `<dir>/bots`, refuses any bot where `<bot-id>`, `SOUL.md`, `bot.json`, `.env-bot-managed`, `.repo-managed`, `.proj-bot-ignore`, `.git`, `skills/`, or any entry inside `skills/` is a symlink (including same-bot or cross-bot links) or unexpected file type, refuses Git-tracked bot directories, and refuses `SOUL.md` / `bot.json` repo provenance headers/metadata.
  - Positive **Environment bot** ownership is required fail-closed in both directions (`.env-bot-managed`, `<!-- env-bot-managed -->` / `proj-bot-owner: environment` in `SOUL.md`, `"managedBy": "environment"` in `bot.json`, or `<bot-id>\tenvironment` in `<dir>/bots.tsv` for fresh-volume restore). Unmarked bots without any negative fence are refused as `unverified-ownership` unless `--adopt` is explicitly passed.
  - `--adopt` can stamp `.env-bot-managed` on **both** the live bot directory and the backup bot directory (mutating the **backup source** during `apply --adopt` and the **live source** during `export --adopt`), so neither `apply --adopt` nor `export --adopt` leaves its source read-only. Passing `--dry-run` remains strictly read-only on both live and backup directories, even with `--adopt`.
  - Skill scan or copy failures (`rsync` errors) fail closed and propagate in both human and `--json` output; skill sync uses symlink-free `rsync` flags (`--no-links`, omitting device/special files).

## Bot team scaffolding

Inspect the 5 canonical universal Orca Bot topologies (`a`..`e`) and render deterministic **Bot team bundles** (`SOUL.md` charters, `bots.tsv` or repo-managed `docs/factory/bots/` provenance, plus reviewable `offer-bots.sh`, `labels.sh`, and 0-token `--precheck` `automations.sh` scripts):

```bash
proj bot-team list [--json]
proj bot-team render --pattern <a|b|c|d|e> --repo <owner/repo|cat/name> --out <dir> [--builder-agent <id>] [--auditor-agent <id>] [--fence-a <paths>] [--fence-b <paths>] [--allow-same-engine] [--dry-run] [--json]
```

- **Cross-engine guard**: Defaults to `--builder-agent antigravity` and `--auditor-agent pi`. Patterns `b` and `c` fail closed (zero writes) if `--builder-agent` equals `--auditor-agent` unless `--allow-same-engine` is passed.
- **Repository, path & publish safety**: `--repo` accepts either a safe `<owner>/<repo>` slug or an existing `<category>/<name>` clone under `$PROJ_ROOT` whose `origin` resolves strictly to `github.com` (`https://github.com/...`, `ssh://git@github.com/...`, or `git@github.com:...`; non-`github.com` hosts, ports, and credentials fail closed). `--out` must be a fresh non-existent target (including under `--dry-run`): ancestor paths are traversed strictly via `dir_fd` (`O_NOFOLLOW | O_DIRECTORY | O_CLOEXEC`), rejecting `..` traversal, control characters, NUL bytes, symlinks, and existing paths, then published atomically via `renameat2(RENAME_NOREPLACE)`.
- **Dual-track output & 0-token precheck**: Environment patterns (`a`, `b`, `d`, `e`) emit `<out>/bots.tsv` + `<out>/bots/<bot-id>/SOUL.md` (`<!-- env-bot-managed -->`, ready for `proj bot-sync apply <out> --adopt --dry-run --json`). Pattern `c` emits `<out>/docs/factory/bots/<bot-id>/SOUL.md` carrying `<!-- repo-managed -->`, `repo_managed: true`, and `.repo-managed` so `proj bot-sync` fail-closed refuses overwriting them. Generated `labels.sh` and `automations.sh` target `--hostname github.com` / `github.com/<owner>/<repo>`, resolve `quota` defensively in `--precheck` (`PATH` via `command -v quota` -> `$HOME/.local/bin/quota` -> `${QUOTA_SYS_BIN-/usr/local/bin/quota}`, rejecting bare non-path matches, normalizing relative paths, treating explicit empty `QUOTA_SYS_BIN=""` as disabling the system fallback, and failing closed before creating `$PROJ_STATE/bot-team-locks/` or making GitHub calls, as well as failing closed when `PROJ_STATE`, `XDG_STATE_HOME`, and `HOME` are all unset/empty), enforce a strict `quota recommend` allowlist (`proceed`/`downgrade`/`overflow_api`), serialize locally under `0700` `flock` in `$PROJ_STATE/bot-team-locks/`, and enforce shared GitHub single-flight ownership via REST CAS (`DELETE agent%3Aqueued`), monotonic claim-comment election (`<!-- bot-team-claim ... -->`), and live cross-issue revalidation/rollback.

## Orca server

```bash
proj server status [--json]            # running, endpoint, pairing_url
proj server pair-url [address]         # fresh link from the running server, no restart
proj server restart --yes              # disconnects clients briefly
```

## Quota

Inspect container-local LLM subscription and API **Quota pools** and sync local JSONL session telemetry into the SQLite **Quota ledger** via `tools/quota/quota`:

```bash
proj quota status [--fresh] [--provider <p>] [--json]
proj quota sync-logs [--json]
```

- `proj quota ...` delegates directly to the sibling `tools/quota/quota` executable, preserving arguments and exit codes without mutating `$PROJ_STATE`.
- `status` queries `antigravity`, `codex`, `copilot`, and opt-in `deepseek` / `openrouter` (only when `DEEPSEEK_API_KEY` / `OPENROUTER_API_KEY` is set) using an atomic single-flight lock (`${QUOTA_STATE:-$HOME/.config/quota}/collect.lock`), a 60s TTL cache in `${QUOTA_STATE:-$HOME/.config/quota}/quota.sqlite`, and strict `Retry-After` cooldown windows (`--fresh` never bypasses an active `retry_at_ms` cooldown).
- `sync-logs` incrementally scans `~/.pi/agent/sessions/**/*.jsonl`, `~/.codex/sessions/**/*.jsonl`, and `~/.claude/projects/**/*.jsonl` using byte offsets in `log_cursors`, discarding prompts/contents/tool calls immediately and storing strictly numeric telemetry (`session_telemetry`).
- `tools/quota` itself never directly opens, reads, parses, copies, or prints agent credential files (`~/.codex/auth.json`, `~/.claude/.credentials.json`, `~/.pi/agent/auth.json`, `.env`, or `~/.config/orca`). Live `quota status` probes delegate authentication to each installed official provider CLI (`agy`, `codex app-server`, `gh`), which reads its own local CLI auth state; dev/test runs isolate `HOME`, `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `PI_CODING_AGENT_DIR`, `GH_CONFIG_DIR`, and `QUOTA_STATE` inside fresh `mktemp -d` directories with offline mocks so no live credentials are touched.

## Interactive TUI

Running `proj` with no arguments launches the interactive TUI (humans only; requires a TTY). On startup it renders the `24×11` **5-Layer Translucent Stack** launch banner with a ~0.6s bottom-to-top ignition intro animation when the selected layout fits vertically (otherwise rendering the settled final frame statically) before handing control to `gum choose`, summarizing **Orca server**, Tailnet, **Manifest** skills, and **Category** project counts. Non-interactive CLI subcommands remain completely untouched and zero-delay.

- **Color & width fallbacks**: Automatically selects 24-bit TrueColor (`COLORTERM=truecolor`/`24bit` or TrueColor `TERM`) or xterm-256 fallback, switches from side-by-side to stacked layout on narrow terminals, and emits plain text with zero ANSI escapes when `NO_COLOR` is nonempty, `TERM=dumb`, or terminal width is below `36` columns.
- `PROJ_NO_ANIM=1`: Skip the ~0.6s ignition intro animation and render the settled final translucent stack frame immediately.
- `PROJ_LOGO=orca`: Select the legacy static `34×11` Cargo Carrier whale banner instead of the 5-layer stack.

## PR Risk & Pre-Audit

Classify branch blast radius and run pre-handoff open-source safety + CLI documentation parity checks (`tools/proj/pr-audit.py`):

```bash
proj pr-audit [--repo <dir>] [--base <ref>] [--head <ref>] [--pr-body <file>] [--require-pr-body] [--json]
```

- **Deterministic risk tiers (`LOW | MEDIUM | HIGH`)**:
  - **`LOW`**: Docs/tests-only diffs `<= 150` changed lines with zero touches to scripts, `.devcontainer/`, auth/host config, or supervisor code.
  - **`MEDIUM`**: Scoped `tools/proj/`, `tools/kb/`, or `tools/quota/` changes `<= 400` changed lines without high-risk triggers.
  - **`HIGH`**: Touches `.devcontainer/*`, `tools/proj/web-supervisor.py`, `tools/proj/web-launcher.py`, HTTP auth/host-allowlist/credential modules (`http.mjs`, `http-env.mjs`, `youtube.mjs`, `tools/quota/lib/adapters/*`, `claude-statusline-hook.sh`, `Dockerfile`), `.github/workflows/`, OR `> 400` changed lines.
- **Pre-audit checks**:
  - `rollback_plan`: `HIGH` risk requires a non-empty `## Blast Radius & Rollback Plan` section in `--pr-body <file>` (pass `--require-pr-body` to fail when `--pr-body` is omitted). For `MEDIUM` and `HIGH` PR bodies, include a concise `<= 25`-line `## Structural Sketch` summarizing the call-tree, module tree, or diff shape.
  - `public_safety`: Deterministic regex pre-audit scan over added diff lines (and `--pr-body` if provided) for private knowledge repo URLs, embedded URL credentials, non-placeholder `*.ts.net` hostnames, concrete `orca://pair?...` links, private keys, personal `/Users/<name>/` and `C:\Users\<name>\` home paths, and API/Bearer tokens without printing raw leaked values. This is a deterministic pre-audit aid, not a complete privacy gate replacing manual review.
  - `skill_parity`: Reads CLI scripts and `SKILL.md` blobs directly from `--head` commit history (never the working tree) and verifies CLI subcommands and `--flag` options in `tools/proj/proj`, `tools/quota/bin/quota.mjs`, and `tools/kb/bin/kb.mjs` stay synced with their `SKILL.md` docs.
  - `oxlint`: Runs standalone `oxlint` (using `--head` `.oxlintrc.json` when present) against committed `.mjs` blobs under `tools/kb/` and `tools/quota/`, failing `pr-audit` on lint errors/warnings. When `oxlint` is absent on `PATH`, records a non-fatal `skipped_missing_binary` diagnostic instead of failing.
- Exits `0` when `ok: true`, `1` on failed check, and `2` on invalid flags, Git errors, or unsafe `--pr-body` paths.

## Maintenance

```bash
proj self install-skill   # install/refresh built-in skills (proj-cli, orca-bot-playbook) into ~/.agents/skills
proj self update          # pull devcontainer repo (--ff-only) and refresh skills
```

## Rules for agents

- Parse output with `--json` on read commands, `manifest`, `bot-sync`, `bot-team`, `quota`, `web doctor`, `pr-audit`, and `skill doctor`.
- Preview `manifest apply` and `bot-sync` with `--dry-run --json` before applying changes; inspect `web.tsv` before passing `--include-web --trust-web-commands`, remember `bot-sync --adopt` (without `--dry-run`) stamps `.env-bot-managed` on both the live and backup bot directories (including the backup source during `apply --adopt` and the live source during `export --adopt`), and only pass `--force` or `--adopt` when explicitly intended.
- Never bypass `bot-sync` **Repo-managed bot** exclusions or sync unverified bots without explicit adoption.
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

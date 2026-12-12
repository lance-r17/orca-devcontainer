# Glossary

Canonical terms for this repo (the devcontainer + `proj` tool).

## proj

- **Category** — a subfolder of `/workspaces/projects` that groups cloned repos
  (`work`, `personal`, `oss`, `experiments`, `learning`, `tools`). Purely a filesystem
  convention; repos at the top level are category `root`.
- **Source** — a git repository of Agent Skills (`<skill>/SKILL.md`), registered in
  `~/.config/proj/sources.tsv` and cached under `~/.cache/proj/sources/`.
  Currently: `mattpocock`, `pstack`, `humanlayer`.
- **Preset** — a per-source recommended starter set of skills,
  `~/.config/proj/presets/<source>.txt`. User-editable; seeded once, never overwritten.
- **Scope** — where a skill is installed: `user` (`~/.agents/skills`, visible to every
  agent on this machine) or `project` (`<project>/.agents/skills`, travels with the repo).
- **Install** — copying a skill directory from a source cache into a scope, recorded in
  the manifest with the last source commit touching that skill (used for staleness).
- **Manifest** — `~/.config/proj/installed.tsv`, the record of proj-managed installs.
  Skills present in `~/.agents/skills` but absent from the manifest are *untracked*
  (e.g. Orca-bundled skills) and left alone.
- **Recovery snapshot** — the portable declarative directory exported and applied by
  `proj manifest export|apply` (`projects.tsv`, `skills-sources.tsv`,
  `skills-installed.tsv`, and optional executable `web.tsv`).
- **Environment bot** — a machine-local Orca bot under
  `${ORCA_BOTS_DIR:-$HOME/.orca/bots}/<bot-id>/` carrying positive environment
  ownership (`.env-bot-managed`, `<!-- env-bot-managed -->` /
  `proj-bot-owner: environment`, `"managedBy": "environment"`, or an explicit
  `environment` column in `bots.tsv`), whose `SOUL.md` and `skills/` are eligible
  for `proj bot-sync`.
- **Repo-managed bot** — a project-owned bot whose parity is governed by a
  repository (`.repo-managed`, `.proj-bot-ignore`, Git tracking, `SOUL.md`/`bot.json`
  repo provenance, or exclude globs) and always refused by `proj bot-sync`.
- **`orca-bot-playbook`** — the built-in Agent Skill bundled under
  `tools/proj/skills/orca-bot-playbook/` (installed alongside `proj-cli` into
  `~/.agents/skills/` via `proj self install-skill`) documenting Orca execution
  primitives, `Expected Pain` sizing, the 5 universal repo-agnostic topologies
  (`a`..`e`), the 4-step HITL onboarding workflow, the 10 Software Factory
  guardrails (`G1`–`G10`), and the 9 anti-patterns matrix.
- **Bot team bundle** — the deterministic directory scaffold rendered by
  `proj bot-team render`, containing either **Environment bot** charters
  (`bots.tsv` + `bots/<bot-id>/SOUL.md` with `<!-- env-bot-managed -->` ready for
  `proj bot-sync apply`) for patterns `a`, `b`, `d`, `e` or **Repo-managed bot**
  charters (`docs/factory/bots/<bot-id>/SOUL.md` with `<!-- repo-managed -->`
  and `.repo-managed`) for pattern `c`, plus reviewable `offer-bots.sh`,
  `labels.sh`, and `0`-token `--precheck` `automations.sh` scripts.
- **Managed service** — a daemonized command registered in
  `${PROJ_STATE}/web.tsv` (`proj web start` or `proj web ensure`) running
  under `tools/proj/web-supervisor.py`, with distinct **supervisor identity**
  (`pid`, `pgid`, `/proc/<pid>/stat` start time, random `instance_id`, canonical
  `$PROJ_STATE`, `launcher_used`, and `supervised: true` in
  `${PROJ_STATE}/web-run/<name>.meta`) and **child identity** (`child_pid`,
  `child_starttime`, restart counters, and `state` in
  `${PROJ_STATE}/web-run/<name>.supervisor.json`), verified via kernel
  `pidfd` before signaling across explicit states (`running`, `restarting`,
  `stopping`, `legacy`, `unsupervised`, `stopped` with optional `.stopped`
  marker, `port-conflict`, `unverifiable`).
- **Web launcher** — the single-instance PID-1-rooted Unix-domain-socket daemon
  (`tools/proj/web-launcher.py`) started by `.devcontainer/start-proj-web-launcher.sh`
  in `post-start.sh` before `proj web autostart`, holding an exclusive lifetime
  `flock` (`${PROJ_STATE}/web-run/.launcher/launcher.lock` inside exact `0700`
  `${PROJ_STATE}/web-run/.launcher/`, keeping service name `launcher` unreserved),
  authenticating same-UID peers via `SO_PEERCRED`, verifying read-only via
  `/proc/self/fdinfo` (`FLOCK ADVISORY WRITE`, without calling `flock()`) and
  retaining an `SCM_RIGHTS` `web.lock` FD across the full launch transaction
  over exact `0600` `.launcher/launcher.sock`, verifying committed `0600`
  `<name>.meta` before `go`, never setting `PR_SET_CHILD_SUBREAPER`, and
  delegating `web-supervisor.py` spawns outside `orca-provider-exec` subreaper
  subtrees so double-forked supervisors reparent directly to PID 1 (`docker-init`).
- **Discovered listener** — an active TCP listening socket reported by
  `proj web list` (live socket inspection via `ss`), independent of whether it
  was launched by `proj web`.
- **Port conflict** (`port-conflict`) — the status reported when a **Managed service**'s
  configured port is currently bound by an unmanaged **Discovered listener**;
  `proj web` refuses to signal or hijack the unrelated process and surfaces the
  conflict cleanly.

## Orca

- **Orca server** — the `orca-ide serve` runtime started by `postStartCommand`,
  bound to port 6768, state in `~/.config/orca` (persisted volume).
- **Pairing link** — the `orca://pair?...` URL a client uses to pair with the server.
  Fresh links come from `orca-ide pair` (no restart); treat them like passwords.

## kb & researcher

- **Knowledge vault** — the personal Git repository of Markdown notes at
  `/workspaces/projects/personal/knowledge` (`$KB_ROOT`), housing canonical notes
  under `notes/<domain>/<slug>.md`, temporary `drafts/`, generated `INDEX.md`,
  and disposable `.kb/index.sqlite`.
- **Draft** — an unapproved, in-progress research file at `drafts/<slug>.md`
  (gitignored and excluded from default KB search) refined across review rounds.
- **Topic note** — a canonical, citation-backed living Markdown note at
  `notes/<domain>/<slug>.md`, updated in place on re-research with a `## Changelog`
  and `verified_at` / optional `review_after` staleness metadata.
- **`kb`** — the CLI, SQLite FTS5 indexer, dual-transport (`stdio` + Streamable
  HTTP `/mcp`) MCP server, and read-only Web Knowledge Reader in `tools/kb/`.
- **`researcher`** — the iterative multi-round research skill installed from
  `tools/kb/skills/researcher/` that enforces KB-first lookup, draft staging,
  concise round briefs, and explicit promotion gating.

## quota

- **Quota pool** — a normalized billing/rate-limit bucket (`<provider>:<pool>`)
  exposing remaining percentages and reset timestamps across canonical `5h`, `7d`,
  and `30d` windows with a provenance precision tag (`exact`, `estimated`, or
  `telemetry_only`).
- **Quota ledger** — the container-local SQLite WAL database at
  `${QUOTA_STATE:-$HOME/.config/quota}/quota.sqlite` storing collected
  **Quota pool** snapshots (`quota_snapshots`), per-provider backoff state
  (`collector_state`), incremental JSONL byte cursors (`log_cursors`), and
  numeric-only token/cost counters (`session_telemetry`, `task_runs`).
- **Exhaustion latch** — a zero-PII enforcement override persisted in
  `pool_latches` inside the **Quota ledger** (driven passively by local JSONL
  session logs as `session_log` or actively by `quota record finish` /
  `quota_record_run` as `task_run`) and applied post-collection with nested
  envelope clamping (`5h ⊆ 7d ⊆ 30d`) so blind-spot monthly or weekly limits
  keep affected **Quota pools** gated (`quota_latched`) across clean `200 OK`
  polls until cleared by newer successful inference
  (`pool_activity.last_success_at_ms`), window expiry anchored to
  `first_latched_at_ms`, explicit Tier-1 `w5`/`w7` recovery, or
  `quota latch clear`.
- **`quota`** — the zero-dependency Node ESM CLI (`tools/quota/quota`, also
  invoked via `proj quota`) that collects **Quota pool** state under a
  kernel-held `flock(2)` single-flight lock (delegating live probe auth to each
  official provider CLI without directly reading credential files) and syncs
  local session telemetry into the **Quota ledger** without retaining prompt text.
- **`quota-broker`** — the agent skill installed from
  `tools/quota/skills/quota-broker/` into `~/.agents/skills/quota-broker` (and
  recorded in the **Manifest**) that documents `S/M/L/XL` `P75` empirical-shrinkage
  calibration, Hard Headroom Gate checks, expiry-aware anti-waste routing,
  3-level degradation (`downgrade` / opt-in `overflow_api` / `defer`), and
  before/after run recording via `quota` CLI or stdio MCP.

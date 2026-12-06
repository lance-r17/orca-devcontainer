# AGENTS.md

## Agent skills

### Issue tracker

Issues are tracked as GitHub issues on `lance-r17/orca-devcontainer`, managed with the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Domain docs

Single-context layout: `GLOSSARY.md` and `docs/adr/` at the repo root, created lazily. See `docs/agents/domain.md`.

### Tooling: the proj CLI

This repo provides `proj`, a project/skill/server manager for the devcontainer. Agents should drive it through its non-interactive CLI (`proj project|skill|server …`, `--json` on read commands) — see the `proj-cli` skill (`~/.agents/skills/proj-cli`) for the command reference and safety rules. The interactive TUI (`proj` with no arguments) is for humans only.

### Knowledge Base: `kb` & the `researcher` skill

This environment maintains a shared Markdown Knowledge Base at `/workspaces/projects/personal/knowledge` (`KB_ROOT`), indexed with SQLite FTS5 and exposed via `kb` CLI and the `kb` MCP server (`kb_search`, `kb_get`, `kb_list_topics`, `kb_status`, plus write tools for approved promotions).

- **Proactive recall**: Before researching external APIs, infra quirks, protocols, or architecture decisions from scratch on non-trivial tasks, query `kb_search` (or `kb search "<query>" --json`). Skip KB lookups on routine local code edits. If a returned note carries `[STALE]`, re-verify volatile claims before trusting them.
- **Conducting iterative research**: When the user asks to research a topic deeply until satisfied and save it to the KB (`/researcher`), follow the `researcher` skill (`~/.agents/skills/researcher`) — iterate in `drafts/<slug>.md` and call `kb_promote` **only** after explicit user approval.
- After editing files under `tools/kb/`, re-run `bash tools/kb/kb setup` (also runs automatically via `postStartCommand`).

### Quota Broker: `quota` & the `quota-broker` skill

This environment provides `quota` (`tools/quota/quota`, also reachable via `proj quota` and the `quota mcp` stdio server) backed by the SQLite WAL **Quota ledger** at `${QUOTA_STATE:-$HOME/.config/quota}/quota.sqlite` and documented by the `quota-broker` skill (`tools/quota/skills/quota-broker/SKILL.md`, installed to `~/.agents/skills/quota-broker`).

- **Pre-flight routing & calibration**: Before launching substantial coding, reasoning, audit, or design work, run `quota recommend --size S|M|L|XL --role coding|reasoning|audit|design|fast --json` (or `quota_recommend` via MCP) to pass the Hard Headroom Gate and expiry-aware anti-waste scoring; wrap runs with `quota record start|finish` (`quota_record_run`) so non-crossed `P75` empirical shrinkage stays calibrated, and inspect trends via `quota history` (`quota_history`) or `quota status` (`quota_status`).
- **Provider-CLI auth boundary**: Official provider CLIs (`agy`, `codex app-server`, `gh`) read their own local auth during live probes. Code under `tools/quota/` must **never** directly open, parse, copy, or print credential files (`~/.codex/auth.json`, `~/.claude/.credentials.json`, `~/.pi/agent/auth.json`, `.devcontainer/.env`, `~/.config/orca`), and `quota config` refuses secret keys or token values.
- **Hermetic testing**: Every automated test and manual CLI sanity run MUST isolate `HOME`, `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `PI_CODING_AGENT_DIR`, `GH_CONFIG_DIR`, `QUOTA_STATE`, `QUOTA_SYS_BIN`, `PROJ_ROOT`, `PROJ_STATE`, `PROJ_CACHE`, `KB_ROOT`, and `GIT_TERMINAL_PROMPT=0` inside fresh `mktemp -d` directories without touching live `~/.config/` state or restarting live daemons.
- After editing files under `tools/quota/`, re-run `bash tools/quota/quota setup --skip-web` (or `bash tools/quota/quota setup`, which also runs via `postStartCommand`).

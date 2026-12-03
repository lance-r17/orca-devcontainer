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

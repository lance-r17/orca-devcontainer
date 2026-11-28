# AGENTS.md

## Agent skills

### Issue tracker

Issues are tracked as GitHub issues on `lance-r17/orca-devcontainer`, managed with the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Domain docs

Single-context layout: `GLOSSARY.md` and `docs/adr/` at the repo root, created lazily. See `docs/agents/domain.md`.

### Tooling: the proj CLI

This repo provides `proj`, a project/skill/server manager for the devcontainer. Agents should drive it through its non-interactive CLI (`proj project|skill|server …`, `--json` on read commands) — see the `proj-cli` skill (`~/.agents/skills/proj-cli`) for the command reference and safety rules. The interactive TUI (`proj` with no arguments) is for humans only.

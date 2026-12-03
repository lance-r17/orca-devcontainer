# Glossary

Canonical terms for this repo (the devcontainer + `proj` tool).

## proj

- **Category** — a subfolder of `/workspaces/projects` that groups cloned repos
  (`work`, `personal`, `oss`, `experiments`, `learning`, `tools`). Purely a filesystem
  convention; repos at the top level are category `root`.
- **Source** — a git repository of Agent Skills (`<skill>/SKILL.md`), registered in
  `~/.config/proj/sources.tsv` and cached under `~/.cache/proj/sources/`.
  Currently: `mattpocock`, `pstack`.
- **Preset** — a per-source recommended starter set of skills,
  `~/.config/proj/presets/<source>.txt`. User-editable; seeded once, never overwritten.
- **Scope** — where a skill is installed: `user` (`~/.agents/skills`, visible to every
  agent on this machine) or `project` (`<project>/.agents/skills`, travels with the repo).
- **Install** — copying a skill directory from a source cache into a scope, recorded in
  the manifest with the last source commit touching that skill (used for staleness).
- **Manifest** — `~/.config/proj/installed.tsv`, the record of proj-managed installs.
  Skills present in `~/.agents/skills` but absent from the manifest are *untracked*
  (e.g. Orca-bundled skills) and left alone.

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

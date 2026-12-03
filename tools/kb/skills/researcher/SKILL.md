---
name: researcher
description: >-
  Conduct iterative, primary-source research with the user until they are
  satisfied, stage drafts in drafts/<slug>.md, and record verified findings into
  the environment Knowledge Base (kb) so all agents and MCP clients can reuse
  them. Use for /researcher, "research <topic> for my KB", multi-round
  investigations, or updating/refreshing existing Knowledge Base topics. (Keep
  using `research` for one-shot repo-local Markdown notes inside a single repo.)
---

# Researcher — Iterative Deep Research & Environment Knowledge Base

Use this workflow when the user wants to research a topic deeply across rounds
until they are satisfied and promote verified findings into the environment-wide
Knowledge Base (`/workspaces/projects/personal/knowledge`, served via `kb` CLI
and `kb_*` MCP tools).

## Rules

1. **Check the Knowledge Base first.** Never start from zero if canonical notes
   already cover part of the topic.
2. **Primary sources only for claims.** Prefer official docs, specifications,
   upstream source code, GitHub API/repos (`gh`), and local codebases under
   `/workspaces/projects` over secondary blog summaries. Cite every source.
3. **Never pollute canonical `notes/` with unapproved drafts.** Stage active
   research in `drafts/<slug>.md` via `kb_save_draft` (or `kb save-draft`).
4. **Never promote without explicit user approval.** Only call `kb_promote`
   (or `kb promote`) after the user confirms they are satisfied with the result.
5. **Re-research updates living topic notes in place.** When refreshing an
   existing `<domain>/<slug>`, promote with `target_slug` matching the
   existing topic and a concise `changelog_note`.

---

## 4-Stage Workflow

### Stage 1 — Check Existing Knowledge & Scope
1. Query `kb_search` (and `kb_list_topics` if helpful) for the requested topic
   and related keywords. If MCP tools are unavailable in the current runtime,
   fall back to `kb search "<query>" --json` and `kb get <id> --json`.
2. Also check `kb_search` with `include_drafts: true` (or `kb drafts --json`)
   to resume an in-progress draft rather than duplicating it.
3. If an existing canonical note matches:
   - Read it completely with `kb_get`.
   - Flag whether it is marked `[STALE]` (`review_after` has passed).
   - Tell the user what is already recorded so they can confirm whether to
     extend/refresh it or open a new topic.
4. Ask brief scoping questions **only** if the research target is genuinely
   ambiguous; otherwise start Round 1 immediately.

### Stage 2 — Primary-Source Investigation -> Staged Draft (`drafts/<slug>.md`)
1. Identify the concrete questions and source targets (official docs/RFCs,
   installed CLIs/runtimes, `gh` / GitHub repositories, local clones under
   `/workspaces/projects`).
2. Dispatch parallel read-only subagents (`research`) across distinct source
   angles whenever a topic spans multiple APIs, specs, or repos. Require each
   subagent to return verified facts with exact file paths, URLs, commands, or
   version numbers.
3. Synthesize findings into structured Markdown and save via `kb_save_draft`:
   - **`slug`**: kebab-case identifier (e.g., `mcp-streamable-http`).
   - **`domain`**: broad kebab-case bucket (e.g., `architecture`, `tooling`,
     `agents`, `infra`, `protocols`, `languages`).
   - **`summary`**: crisp 1–2 sentence takeaway optimized for future search hits.
   - **`confidence`**: `high` (verified directly in primary source/code/live test),
     `medium` (official docs without live verification), or `low` (partial/uncertain).
   - **`review_after`**: set `YYYY-MM-DD` (typically +90 to +180 days) for
     fast-moving versions, CLI flags, or SDK APIs; omit for timeless concepts.
   - **`sources`**: list every verified primary URL, repo commit, or file path.
   - **`open_questions`**: explicitly track unresolved edge cases or weak areas.
   - **`target_slug`**: set when updating an existing canonical note in place.

### Stage 3 — Concise Round Brief & Iterative Refinement
After each investigation round, reply to the user with a tight, decision-ready
brief (do **not** dump the entire raw draft verbatim into chat unless asked):

- **Draft**: `drafts/<slug>.md` (target `notes/<domain>/<target>.md`) + confidence
- **Executive Synthesis**: 3–6 bullet points covering the core answer/conclusions
- **Verified Evidence & Sources**: key verified claims paired with primary citations
- **Confidence, Gaps & Tradeoffs**: what remains uncertain or needs deeper probing
- **Suggested Next Step**: concrete follow-up angles to explore *or* ask if ready
  to approve and record into the KB

When the user asks follow-up questions, corrections, comparisons, or deeper dives:
- Investigate those specific deltas using subagents/primary sources.
- Update `drafts/<slug>.md` in place via `kb_save_draft` (`open_questions` trimmed
  as resolved).
- Present the updated delta brief. Repeat until the user explicitly signs off.

### Stage 4 — Explicit Approval Gate & Promotion
1. Wait for explicit confirmation (e.g., *"looks good, record it"*, *"save to KB"*,
   *"approved"*). Never promote preemptively.
2. Call `kb_promote` (with `changelog_note` if updating an existing note).
   This validates citations and metadata, writes `notes/<domain>/<slug>.md`,
   deletes `drafts/<slug>.md`, rebuilds `INDEX.md` + SQLite FTS5, and commits the
   change cleanly to the vault Git repository.
3. Report the recorded canonical ID (`<domain>/<slug>`), file path, and Git commit
   SHA, plus remind the user if they want to push to a GitHub remote via `kb remote push`.

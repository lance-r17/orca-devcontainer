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

---

## YouTube Technical Video Ingestion (`kb ingest-youtube` / `kb_ingest_youtube`)

When a research source is a public technical YouTube talk, demo, or conference
session, use the zero-scrape multimodal Two-Pass Zoom-In pipeline instead of
external video scrapers:

- **CLI**: `kb ingest-youtube <url> [--focus "..."] [--focus-file <path>] [--clip <start..end>] [--max-zooms N] [--model M] [--json]`
- **MCP**: `kb_ingest_youtube` (write-gated inside `WRITE_TOOL_DEFS`: exposed over
  `kb mcp` stdio and `POST /mcp` with `Bearer KB_MCP_TOKEN`; hidden from
  unauthenticated HTTP `tools/list` and rejected with JSON-RPC `-32001`).

### Two-Pass Zoom-In & Free-Tier Pacing
1. **Pass 0 (Metadata & Vault Dedupe)**: Queries YouTube Data API v3 (`videos.list`,
   falling back automatically to zero-auth `oembed` when `YOUTUBE_API_KEY` /
   `GEMINI_API_KEY` is missing or restricted) to extract duration, chapters, and
   non-YouTube `outboundLinks` (`github.com/*`, `arxiv.org/*`, docs/RFCs), then
   checks the local **Knowledge vault** (canonical **Topic notes** + **Drafts**)
   for `relatedKbMatches`. Note: Google AI Studio quick keys (`gen-lang-client-*`)
   may return `401 CREDENTIALS_MISSING` on YouTube Data API v3
   (`youtube.googleapis.com`) and automatically fall back to `oembed`; when Pass 0
   falls back to `oembed`, `durationSec` is `null`, so automatic `> 120m` Pass 1
   chunking cannot be pre-planned and Pass 1 sends one unchunked request over the
   full video (`--clip` only affects Pass 2 high-res OCR zoom windows, not
   Pass 1). Enabling YouTube Data API v3 in a standard Google Cloud Console
   project (or setting `YOUTUBE_API_KEY`) restores full `durationSec`, `> 120m`
   Pass 1 chunking, chapters, and description `outboundLinks`.
2. **Pass 1 (`0.5fps` Global Index & Elapsed-Seconds Guard)**: Uploads to Gemini
   ONLY the canonical public YouTube URL
   (`https://www.youtube.com/watch?v=<videoId>`), generic JSON extraction schema
   prompt, and optional bounded public `focus` (`<= 500` chars) at
   `MEDIA_RESOLUTION_LOW` (auto-chunking talks `> 120m` into sequential `60m`
   windows when duration is known). `PASS1_RESPONSE_SCHEMA` and the Pass 1
   prompt require `timestampSec`, `startSec`, and `endSec` as strict integer
   elapsed seconds from `00:00` (never decimal `MMSS` integers) and accept an
   optional `observedDurationSec` field; when `metadata.durationSec === null`
   (`oembed` fallback) and Pass 1 reports a positive finite `observedDurationSec`,
   `effectiveDurationSec = metadata.durationSec ?? observedDurationSec` is
   passed to `planZoomWindows` without overriding a known Data API v3 duration.
   Never uploads local **Knowledge vault** notes, workspace files, or `.env`
   values. When `--focus-file <path>` is passed, its `.txt`/`.md` text is
   uploaded verbatim as the public `focus` prompt and must reside strictly inside
   the designated public-input directory (`${TMPDIR:-/tmp}/kb-public-focus`,
   overridable via `KB_PUBLIC_FOCUS_DIR` to a dedicated non-workspace,
   non-vault, non-Git directory) — outside `/workspaces`, `$PROJ_ROOT`,
   `~/orca/workspaces`, any Git checkout (`.git` ancestor walk), and the
   **Knowledge vault**; symlinks, files `> 2048` bytes, dotfiles,
   credential/system directories, non-`.txt`/`.md` files, binary bytes, and
   secret-like markers are rejected fail-closed before opening.
3. **Pass 2 (`1.0fps` Sequential Zoom-In & Fault Isolation)**: Drops
   out-of-range segments (`startSec >= effectiveDurationSec`), clamps overlapping
   tail windows (`endSec > effectiveDurationSec`), merges nearby dense
   slide/code segments (`gap <= 20s`) plus explicit `--clip` / `?t=` focal
   anchors (keeping explicit focal windows uncropped if a merged span would
   exceed `120s`), clamps windows to `10s–120s`, caps to `maxZooms` (default
   `4`, max `12`, `0` skips Pass 2), and runs sequentially at
   `MEDIA_RESOLUTION_HIGH` with bounded `Retry-After <= 15s` backoff.
   - **Default-model `503` / timeout fallback**: When the caller did **not**
     explicitly pin a model (`--model`, `options.model`, or
     `KB_YOUTUBE_GEMINI_MODEL`), default `gemini-flash-latest` encountering HTTP
     `503` (`UNAVAILABLE`) or a request timeout after its bounded retry
     automatically switches to `gemini-flash-lite-latest` for that request and
     all remaining Pass 1 / Pass 2 requests in the same run, appending a redacted
     entry to `warnings[]`. JSON output always reports both `requestedModel` and
     effective `model`. Explicitly pinned models (including pinning
     `gemini-flash-latest`) are **never substituted**: Pass 1 fails closed on
     pinned `503`/timeout without substitution, whereas a pinned Pass 2 request
     never substitutes another model and can still isolate a recoverable slice
     failure (`400`/`503`/timeout) into `zoomStatus: "partial_degraded"`.
   - **Per-slice fault isolation (`partial_degraded`)**: Definitive non-2xx HTTP
     statuses (`>= 400`) take precedence over body-read timeout classification.
     If an individual Pass 2 slice fails with HTTP `400` (`INVALID_ARGUMENT`),
     HTTP `503` (`UNAVAILABLE`), or a request timeout (after bounded retry and
     default-model fallback when unpinned), `kb` appends a secret-redacted
     warning to `warnings[]`, sets `zoomStatus: "partial_degraded"` (unless
     later upgraded to `"partial_quota_limited"`), preserves Pass 0 metadata,
     Pass 1 structural output, and other valid Pass 2 slices, and continues the
     remaining windows. If `429` / `RESOURCE_EXHAUSTED` persists, `kb` always
     follows the quota path (`zoomStatus: "partial_quota_limited"`, stops Pass 2
     with Pass 0, Pass 1, and completed slices preserved, and never substitutes
     the model). `401` / `403` authentication errors and unexpected `500` server
     errors always fail closed immediately without model substitution or Pass 2
     continuation.

### Credentials & Epistemic Hygiene
- **Credentials**: Resolved via `GEMINI_API_KEY` / `GOOGLE_API_KEY` env or
  `pi auth login google --api-key` (`execFileSync("pi", ["auth", "print-api-key", "--provider", "google"])`),
  plus optional `YOUTUBE_API_KEY`. Never pass API keys on CLI `argv` (`--api-key`
  is rejected fail-closed).
- **Separate Video Claims from Verified Primary Sources**: In **Drafts** and
  round briefs, record spoken/slide takeaways under a dedicated
  **Video Claims (`[MM:SS]`)** section and keep **Verified Primary Sources**
  separate. Corroborate architecture claims, flags, code, and benchmarks against
  `outboundLinks`, official docs, RFCs, or upstream repositories before promoting
  a **Topic note**.

---

## HTTP MCP Server & Token Config (`kb serve` / `kb setup`)

- **Command**: `kb serve [--port 6770] [--host 0.0.0.0] [--root <dir>] [--state-dir <dir>]`
- **`$KB_STATE/http.env` (`0600`)**: `kb setup` validates `KB_MCP_TOKEN` (if set in `env`), records a write-ahead reload marker in `${KB_STATE:-${XDG_CONFIG_HOME:-$HOME/.config}/kb}`, and atomically persists `KB_MCP_TOKEN` to `0600` `$KB_STATE/http.env` (NEVER inside `$KB_ROOT`, `web.tsv`, CLI `argv`, logs, or SQLite), while preserving any existing `http.env` untouched when invoked from stripped environments (e.g. `.devcontainer/post-start.sh`).
- **Delegated PID-1 Launch & Precedence**: When registering `kb-mcp` with `proj web ensure`, `kb setup` always passes explicit non-secret `--root <canonicalKbRoot>` and `--state-dir <canonicalStateDir>` (even for built-in defaults) so the PID-1 `web-launcher` opens setup's exact vault and `$KB_STATE/http.env` regardless of launcher env and never receives secrets or arbitrary env maps over `launcher.sock`. `kb serve` enforces `assertStateDirOutsideVault` and zero-TOCTOU `0600`/`0400` `http.env` checks, resolving write auth via `process.env.KB_MCP_TOKEN > $KB_STATE/http.env > disabled`.

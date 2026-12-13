---
name: quota-broker
description: >-
  Check container-local LLM subscription and API Quota pools, calibrate S/M/L/XL
  task burn with empirical P75 shrinkage, select the optimal model/pool via
  expiry-aware anti-waste routing, and record before/after execution deltas into
  the SQLite Quota ledger. Use before launching coding/reasoning/audit/design/fast
  tasks or autonomous crons, and around task runs via quota CLI or quota_* MCP tools.
---

# Quota Broker (`quota` & `quota-broker`)

Use **`quota`** (`tools/quota/quota`, also invoked via `proj quota`, the stdio MCP server `quota mcp`, and the `:6771` HTTP/MCP service `quota serve`) before dispatching substantial agent runs so work avoids mid-run cutoffs while burning soon-to-expire `5h` and `7d` **Quota pools** instead of wasting them. The `tools/quota/quota` launcher resolves `node` defensively (`PATH` via `command -v node` -> `${QUOTA_NODE_BIN-/usr/local/bin/node}`, rejecting bare non-path matches, normalizing relative paths, disabling fallback on explicit empty `QUOTA_NODE_BIN=""`, and exiting `127` fail-closed when no executable `node` is found).

---

## Core Concepts & Calibration Rules

1. **Discrete Task Profiles (no freeform LLM token guessing)**:
   - **`task_size`**: `"S" | "M" | "L" | "XL"`
   - **`task_role`**: `"coding" | "reasoning" | "audit" | "design" | "fast"`
   - **Cold-start priors (`n = 0`)**:
     - `S`: `5h = 2.0%`, `7d = 0.5%`, `30d = 1.0%`
     - `M`: `5h = 8.0%`, `7d = 2.0%`, `30d = 3.5%`
     - `L`: `5h = 20.0%`, `7d = 6.0%`, `30d = 9.5%`
     - `XL`: `5h = 40.0%`, `7d = 12.0%`, `30d = 18.0%`
2. **Empirical `P75` Shrinkage (`k = 5`)**:
   - Selects a single cohort of up to 30 recent completed (`finished_at_ms IS NOT NULL`, `outcome` is `NULL` or in `success`, `usage_limited`, `failed`), non-crossed (`window_crossed = 0`) runs in `task_runs` over the last 30 days for `(pool_id, task_size)`, then computes each window's (`5h`, `7d`, `30d`) empirical `P75_w` strictly from the non-null measured deltas within that cohort and blends:
     `est_delta_w = (5 * prior_w + n * P75_w) / (5 + n)`.
   - Unfinished runs are excluded because they lack a finish timestamp (`finished_at_ms IS NULL`); separately, runs that cross a quota reset boundary (`after > before` or reset timestamp advance) are flagged `window_crossed = 1` and excluded from `P75`.
3. **Two-Gate Pre-Flight Decision**:
   - **Gate 1 — Hard Headroom Gate**: requires `rem_pct >= est_delta_w * multiplier` across every active window (`5h`: `1.25x` for `S/M`, `1.35x` for `L/XL`; `7d`: `1.25x`; `30d`: `1.15x`). Pools carrying an active SQLite **Exhaustion latch** (`pool_latches`) fail immediately as `gate1_status: "quota_latched"` even when upstream `5h`/`7d` status endpoints decay back to `100%`. A narrow `5h` miss — where the `5h` window fails `rem_5h_pct < required_5h` while active, `rem_5h_pct > 0`, `rem_5h_pct >= 0.5 * est_delta_5h`, `0 < reset_5h_at_ms - now <= 15m`, and all active `7d`/`30d` headroom passes — passes marked `borderline_near_reset`.
   - **Gate 2 — Expiry-Aware Anti-Waste Scoring (`[0, 1]`)**:
     - `waste_urgency`: inactive `5h` windows (`win_5h_inactive == 1`) default to `0.15` to preserve unopened rolling clocks unless `7d` is urgent; active windows compute `clip(((rem_pct / 100) / max(0.05, time_to_reset / window_len)) - 0.8, 0, 2) / 2`. Dual-window pools combine `0.60 * pressure_5h + 0.40 * max(pressure_7d, pressure_30d)`; single-window pools (e.g., `30d`-only Copilot/API pools or `5h`-only pools) use that sole active window's pressure directly within `[0, 1]`.
     - `capability_fit`: per-`task_role` pool capability matrix protecting scarce `7d` frontier pools from trivial `S`/`fast` tasks (honoring `--preferred-agent` only when Gate 1 passes).
     - `headroom_margin`: `min_w clip((rem_pct - required_pct) / 50, 0, 1)`.
     - `score = 0.45 * waste_urgency + 0.35 * capability_fit + 0.20 * headroom_margin`.
4. **3-Level Degradation**:
   - `"downgrade"` (`--allow-degrade`): switch to lower effort / sub-model (~40–50% lower burn) and re-check headroom.
   - `"overflow_api"`: opt-in DeepSeek / OpenRouter API pools only when explicitly enabled in `$QUOTA_STATE/config.json` and within the configured monthly USD cap.
   - `"defer"`: when all pools fail Gate 1, returns earliest safe `next_safe_at_ms` and `delay_minutes` so callers pause cleanly.

---

## CLI Reference

```bash
# Inspect normalized quota snapshots (60s TTL cache + flock(2) single-flight lock)
quota status [--fresh] [--provider antigravity|claude|codex|copilot|deepseek|kimi|openrouter] [--json]

# Sync incremental local JSONL session telemetry & passive exhaustion latches (numeric counters + enums only; zero prompts/errors)
# Also runs automatically inside `collectQuota()` under `collect.lock` (15s throttle, bypassed on `--fresh`).
quota sync-logs [--json]

# Inspect or manually clear active SQLite exhaustion latches
quota latch list [--json]
quota latch clear <pool_id> [--window 5h|7d|30d] [--json]

# Pre-flight routing decision
quota recommend --size S|M|L|XL --role coding|reasoning|audit|design|fast \
  [--preferred-agent <id>] [--allow-degrade] [--caller <bot>] [--fresh] [--json]

# Record execution start & finish for empirical P75 calibration and active run latching
quota record start --run-id <id> --size S|M|L|XL --role <role> \
  --pool <pool_id> --model <model_id> [--effort <lvl>] [--caller <bot>] [--json]
quota record finish --run-id <id> --outcome success|usage_limited|failed [--total-tokens N] [--window 5h|7d|30d] [--reset-at <iso|epoch_ms>] [--json]

# Inspect historical runs & spend
quota history [--days 30] [--group-by model|task_size|day] [--json]

# Manage allowlisted routing/budget config (never stores API keys or tokens)
quota config get [key] [--json]
quota config set <key> <val> [--json]

# Run pure JSON-RPC 2.0 stdio MCP server, :6771 HTTP/MCP server, or idempotent setup
quota mcp
quota serve [--port 6771] [--host 127.0.0.1] [--auth-token <token>] [--state-dir <dir>]
quota setup [--skip-web] [--port 6771] [--json]
```

---

## `:6771` HTTP Server, Streamable `/mcp`, & Claude `statusLine` Collector

- **Boot Exposure & Auth Boundary (`quota serve --port 6771 --host 127.0.0.1`)**:
  - Container startup (`.devcontainer/post-start.sh` -> `quota setup`) binds **loopback-only** `127.0.0.1:6771` (`quota-mcp`) with strict HTTP `Host` header validation (`127.0.0.1`, `localhost`, `[::1]` on the bound port; `403` on missing or untrusted `Host` to block DNS rebinding), exact canonical `scheme+host+port` `Origin` checks via `isHttpsRequest(req)` (`403` on untrusted `Origin`, scheme mismatches such as `https://` on plain HTTP or `http://` on loopback `X-Forwarded-Proto: https`, `Origin: null`, or `Origin` mismatched against `Host`; `403` for any browser `Origin` on `POST /statusline/claude`), and zero `Access-Control-Allow-Origin` headers.
  - **Fail-Closed Loopback `QUOTA_ALLOWED_HOSTS`, `$QUOTA_STATE/http.env` (`0600`), & Token Policy**: Non-loopback `--host` binds refuse to start unless `QUOTA_HTTP_TOKEN` (or `--auth-token`) supplies a non-whitespace secret `>= 16` chars (`QUOTA_ALLOWED_HOSTS` allows additional explicit virtual hosts such as `example-node.tailnet.ts.net`). On loopback binds (`127.0.0.1`, `::1`, `localhost`), `QUOTA_ALLOWED_HOSTS` entries are honored **only when** `QUOTA_HTTP_TOKEN` / `--auth-token` is active; when no auth token is active, loopback binds fail closed (`403 Forbidden host`) on all non-loopback `Host` headers even if `QUOTA_ALLOWED_HOSTS` is present in `env` or `http.env`. Port matching (`expectedPort`) and canonical same-origin `Origin` checks remain strict across all allowed hosts.
    - **Persistence & Precedence (`$QUOTA_STATE/http.env`)**: `quota setup` validates non-empty `QUOTA_HTTP_TOKEN` / `QUOTA_ALLOWED_HOSTS` from `env`, merges with existing persisted keys, and enforces the `<= 16 KiB` serialized cap before mutating disk; it then durably records `quota_meta.http_env_reload_pending` in the **Quota ledger** before atomically writing `$QUOTA_STATE/http.env` (`0600`, `O_NOFOLLOW`), preserves existing `http.env` untouched when invoked in stripped environments (e.g. `.devcontainer/post-start.sh` or Orca bot sessions), runs `proj web ensure ... --respect-stopped --reload` when needed, verifies `supervised: true`, `supervisor_state: "running"`, local `/proc` socket-inode ownership on `127.0.0.1:<port>`, reload freshness, and `classifyHttpLiveness()`, and clears `http_env_reload_pending` only after verified live startup/restart (never when intentionally `stopped` or when failing readiness/ownership checks)—without ever writing tokens into `web.tsv`, the **Quota ledger** (`quota.sqlite`), `runSetup()` output, logs, or process `argv`. `$QUOTA_STATE/http.env` reads and atomic writes anchor operations to the verified directory descriptor via `/proc/self/fd/<dirFd>` on Linux when `/proc/self/fd` is available, and fall back to the verified trusted-ancestor pathname (retaining final-file `O_NOFOLLOW` + `fstatSync(fd)` checks) on non-Linux platforms or when `/proc/self/fd` is absent. `quota serve` (`createHttpServer`) reads `http.env` strictly read-only with zero-TOCTOU checks (trusted ancestor chain, `O_RDONLY | O_DIRECTORY | O_NOFOLLOW` on `$QUOTA_STATE` with UID/non-writable verification, `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` on `http.env`, regular file `<= 16 KiB`, POSIX UID match and `(mode & 0o077) === 0`, pure-JS allowlisted dotenv parser) using:
      - **Token precedence**: `--auth-token` (including `--auth-token ""` disabling auth on loopback while still failing closed on non-loopback `--host`) `>` non-empty `QUOTA_HTTP_TOKEN` env `>` `$QUOTA_STATE/http.env` `>` disabled.
      - **Host-list precedence**: explicit `allowedHosts` option `>` non-empty `QUOTA_ALLOWED_HOSTS` env `>` `$QUOTA_STATE/http.env` `>` `[]` (honored on loopback only when auth is active).
  - **Browser Token Sign-In Gate (`GET /`, `POST /auth/login`, `POST /auth/logout`)**: Active **only** when `QUOTA_HTTP_TOKEN` / `--auth-token` is configured (`/auth/login` and `/auth/logout` return `404` when auth is disabled):
    - Unauthenticated `GET /` with `Accept: text/html` returns `401 Unauthorized` (`WWW-Authenticate: Bearer`, `Cache-Control: no-store`, strict `HTML_CSP`) rendering the EduView Tactile Bento **Token Sign-In** form (`password` input, `minlength="16"`, `autocomplete="current-password"`, zero token echo); non-HTML clients receive JSON `401 {"error":"Unauthorized"}`. Query-parameter tokens (`?token=...`, case-insensitive) on `GET /` and `GET /api/state` are **unconditionally rejected** with `401` (`Cache-Control: no-store`, zero echo, zero `Set-Cookie`) even when auth is disabled or valid Bearer/cookie credentials are also supplied.
    - `POST /auth/login` and `POST /auth/logout` enforce `POST` only (`405`) and an explicit CSRF policy: if `Sec-Fetch-Site` is present it MUST be strictly `"same-origin"` (rejecting `cross-site`, `same-site`, `none`, etc. with `403`); if `Origin` is present it MUST match canonical `expectedOrigin` (`scheme+host+port`); when `Origin` is absent, if `Referer` is present its canonical origin MUST match `expectedOrigin` (`403` otherwise), while non-browser CLI/API clients omitting `Origin`, `Referer`, and `Sec-Fetch-Site` remain permitted after Host validation.
    - `POST /auth/login` accepts bounded (`<= 4 KiB`, `413` on oversize, `415` on unsupported media type) `application/json` or `application/x-www-form-urlencoded` payloads, enforces a concurrency-safe in-memory brute-force rate limiter (`5` failed attempts per `60s` window -> `429 Too Many Requests` + `Retry-After`, checking lockout pre-await and re-checking synchronously post-await with zero `await` between verification and failure recording/reset, bounded map size, reset on expiry or successful login), verifies tokens timing-safely via SHA-256 (`crypto.timingSafeEqual`), and mints an opaque 8h `quota_session` cookie (`HttpOnly; SameSite=Strict; Path=/; Max-Age=28800`, plus `; Secure` over TLS or loopback `X-Forwarded-Proto: https`) returning `200 {"ok":true}` (JSON) or `303 See Other -> /` (form).
    - `POST /auth/logout` removes the session from the server-side table, clears the cookie (`Max-Age=0`), and returns `200 {"ok":true}` (or `303 -> /` for form submissions). The dashboard shows a `SIGN OUT` header button **only** when `authEnabled` is true (never embedding the raw token), only redirects to `/` when `POST /auth/logout` returns `2xx` (otherwise surfacing a visible alert and re-enabling retry), and automatically reloads `/` on any `401` refresh response.
  - **Hardened `/mcp`, `/statusline/claude`, & Userspace-`tailscaled` L4-Proxy Threat Model**:
    - On `/mcp` (all methods) and `/statusline/claude`, any request carrying a `quota_session` cookie is **unconditionally rejected** with `401` across all auth states (even when auth is disabled, on loopback, or alongside valid Bearer), while cookie-free local loopback `POST /statusline/claude` remains permitted when auth is disabled or Host/peer are loopback. Whenever an auth token is configured, `/mcp` (all methods) **always** requires `Authorization: Bearer <token>`.
    - `POST /statusline/claude` rejects any browser `Origin` (`403`), unconditionally rejects `quota_session` cookies (`401`), and whenever an auth token is configured requires `Authorization: Bearer <token>` if **either** `req.socket.remoteAddress` is non-loopback **or** the `Host` header is non-loopback. `bin/claude-statusline-hook.sh` attaches `Authorization: Bearer` directly from `QUOTA_HTTP_TOKEN` in Node's process environment—or falls back read-only to validated `0600`/`0400` `$QUOTA_STATE/http.env` when unset/empty (never on command-line `argv` and never persisted into `claude-statusline.json`).
    - **Threat Model**: Userspace `tailscaled` forwards Tailnet TCP connections at L4 onto `127.0.0.1:6771`, making `req.socket.remoteAddress` appear as `127.0.0.1`. Requiring Bearer auth whenever the `Host` header is non-loopback prevents Tailnet-host requests to `/statusline/claude`, while `/`, `/api/state`, and `/mcp` enforce auth across all hosts including loopback. Because a Tailnet peer crafting a raw L4 packet with `Host: 127.0.0.1:6771` and no `Origin` cannot be distinguished from a local process at L4 alone, keep `:6771` strictly private-Tailnet-only (never Tailscale Funnel) and block/authenticate `/statusline/claude` at any upstream L7 reverse proxy.
- **HTTP Endpoints**:
  - `GET /`: Standalone read-only **`v8.4` EduView Tactile Bento** dashboard showing live quota pools (including Kimi Code `kimi:default`), `S/M/L/XL` headroom gates, expiry-aware rankings, reset timers, canonical live router decisions (`recommendations_matrix`), and local Stress Drill / dispatch simulation.
  - `GET /health`: Returns `{ "ok": true, "http_live": true, "ledger_ok": true|false, "service": "quota-mcp", "version": "...", "pools": <count> }`. HTTP liveness (`200` on `/health`, or expected unauthenticated `401` on `/`, `/api/state`, `/mcp` when `QUOTA_HTTP_TOKEN` is active) is strictly decoupled from upstream provider quota failures (`429`, `unavailable`, `quota_latched`, timeouts) and transient SQLite lock conditions so provider failures never crash `quota serve` or trigger supervisor restart loops.
  - `GET /api/state?fresh=0|1`: Returns sanitized pool snapshots, active `P75` calibrations, precomputed canonical `recommendations_matrix`, active recommendation verdict, and ledger summary (honoring active `Retry-After` cooldowns).
  - `POST /mcp`: Streamable HTTP JSON-RPC 2.0 endpoint exposing `quota_status`, `quota_recommend`, `quota_record_run`, and `quota_history` behind an HTTP-specific allowlist sanitizer (stripping `account_label`, `state_dir`, local paths, raw emails, free-form error diagnostics, and unknown provider/model/run identifiers across `structuredContent`, `content[].text`, and static error envelopes) while keeping stdio `quota mcp` unchanged.
  - `POST /statusline/claude`: Zero-429 passive receiver for Claude Code `statusLine` telemetry (`5h`, `7d`, `fable_weekly`, `extra_usage`), strictly stripping unrelated conversation/transcript/session fields via allowlist before atomic `0o600` persistence in `${QUOTA_STATE:-$HOME/.config/quota}/claude-statusline.json` preserving `observed_at_ms` as `captured_at_ms` with `source_tier = "tier2_telemetry"`.
- **Kimi Code (`kimi:default`) Collector & Dual-Source Exhaustion Latch**:
  - Resolves credentials strictly via `KIMI_CODE_API_KEY` or bounded subprocess delegation (`pi auth check --provider kimi-coding --json` + `pi auth print-bearer-token --provider kimi-coding --min-expiry 1m` for `oauth` — `--min-expiry 1m` is required because Kimi Code OAuth tokens have a 15m TTL vs `pi`'s 30m default — or `pi auth print-api-key --provider kimi-coding` for `api_key`) and queries `GET ${KIMI_CODE_BASE_URL || "https://api.kimi.com/coding/v1"}/usages` for `5h` (`limits[]` / `usages.limit_5h`), `7d` (`usage` / `usages.limit_7d`), and optional `30d` (`usages.limit_month_total` / `usages.limit_month_code`), marking untouched `5h` windows (`rem_pct === 100`, `used === 0`/absent, `used_ratio === 0`) as `win_5h_inactive = 1`, exposing strictly boolean `extra.has_positive_booster`, and discarding all `booster_wallet` (`userId`, `id`, `subscriptionId`) and raw account identifiers.
  - **Dual-Source Exhaustion Latch & Nested Envelope Clamping (`5h ⊆ 7d ⊆ 30d`)**: `collectQuota()` automatically runs throttled `syncSessionLogs()` (`15_000ms` via `quota_meta.last_log_sync_ms`, bypassed on `--fresh`) to detect allowlisted quota-exhaustion errors (`exceeded_current_quota_error` / monthly, weekly, `usage_limit_reached`, `insufficient_quota`) in memory without persisting raw error text or zero-token error rows, while `quota record finish --outcome usage_limited` records `task_run` latches (defaulting to `w30` when native `5h`/`7d` still report `> 0%`). Active `pool_latches` overlay post-collection with nested clamping (`w30 -> w7 -> w5`) and auto-clear on newer `output_tokens > 0` inference (`pool_activity.last_success_at_ms`), window expiry anchored to `first_latched_at_ms` (`31d`/`7d`/`5h` fallback), explicit Tier-1 `w5`/`w7` recovery (never `w30` blind spots and never on `has_positive_booster` alone), or `quota latch clear`.
  - **Copilot Subscription Inactive Handling**: `copilot-gh.mjs` maps `access_type_sku: "subscription_ended"` (or `login` + plan metadata without `quota_snapshots`) to `status: "unavailable"` with `consecutive_failures = 0` and zero retry cooldown escalation.
- **Managed Service, Supervision & Claude Hook (`quota setup`)**:
  - Unless `--skip-web` is passed, registers/starts or reloads `quota-mcp` on `127.0.0.1:6771` as a single-owner supervised **Managed service** via one locked `proj web ensure quota-mcp 6771 --respect-stopped --json [--reload] -- quota serve --port 6771 --host 127.0.0.1 --state-dir <dir>` call (always passing explicit non-secret `--state-dir <canonicalStateDir>`, even for built-in `$HOME/.config/quota`, so delegated PID-1 `web-launcher` launches never depend on inherited `QUOTA_STATE`/`XDG_CONFIG_HOME`/`HOME` or secret env over `launcher.sock`; `quota serve` then reads `$QUOTA_STATE/http.env` strictly read-only from that resolved state dir) (and verifies `supervised: true`, `supervisor_state: "running"`, local loopback socket-inode ownership by `child_pid`'s process tree, reload freshness, and `classifyHttpLiveness()`), preserving any conflicting live service or listener (`port-conflict`). `proj web`'s per-service supervisor (`tools/proj/web-supervisor.py`) isolates the daemon from launch-session teardown (double-fork `setsid`, non-leader `setpgid`, `/dev/null` stdin, UID-verified `0600` log file, closed lock/PTY FDs, `SIGHUP` ignored, stripped session/IPC variables), logs timestamped supervisor and strictly allowlisted `quota serve` signal/fatal-error/exit events (`quota-serve` logs only allowlisted categorical `event=...`, `status=...`, `signal=...`, and allowlisted `code=...`/`UNKNOWN`—never free-form error messages or stack traces), and automatically restarts unexpected exits with bounded exponential backoff (`1s..30s`, reset after `60s` healthy uptime). Explicit `proj web stop quota-mcp` terminates both supervisor and `quota serve` cleanly via verified `pidfd`s and stays stopped across backoff windows, `proj web autostart`, and `quota setup` (`--respect-stopped`)—even on port changes or when an unrelated listener holds the old port—until explicitly restarted (`proj web restart quota-mcp`). Note that `--skip-web` applies only to that invocation and is NOT a persistent opt-out across future container starts where `.devcontainer/post-start.sh` re-runs `quota setup` (for an intentional stop that persists across `post-start.sh`, use `proj web stop quota-mcp`).
  - When `${CLAUDE_CONFIG_DIR:-$HOME/.claude}` or `claude` is present, idempotently wires a flock-serialized, proxy-immune, pre-filtered `>= 15000ms` `statusLine` hook (`bin/claude-statusline-hook.sh --port 6771`) in `settings.json` while preserving unrelated settings and custom `statusLine` configs (matched strictly by exact canonical command).
- **Passive Staleness, Window Expiry, & Opt-in OAuth Fallback**:
  - Any passive window with `reset_at_ms <= now` is expired/dropped cleanly. If all windows are expired or `now - observed_at_ms > MAX_CLAUDE_STATUSLINE_AGE_MS` (60 minutes / `3600000ms`), passive telemetry is ineligible (`raw_status = "unavailable"`, null remaining percentages, preserving `captured_at_ms = observed_at_ms`).
  - **Fallback precedence & Cooldown Independence**: Fresh non-expired passive telemetry -> return `tier2_telemetry` and skip OAuth WITHOUT clearing any active Tier-3 OAuth `Retry-After` cooldown; missing, expired, or stale passive telemetry -> invoke opt-in Tier-3 OAuth probe (`enable_claude_oauth_probe: true`) **only** when explicit `CLAUDE_OAUTH_ACCESS_TOKEN` is configured and SQLite `collector_state.retry_at_ms` cooldown is inactive (committing `retry_at_ms` immediately on `429`/`401`/`403`/`503`, and clearing `retry_at_ms` to `0` ONLY on an actual `200 OK` OAuth response), otherwise return `unavailable` / `skipped` without ever reading `~/.claude/.credentials.json`.
- **Rollback**:
  - Stop/remove daemon for the current session: `proj web rm quota-mcp --yes` (and `quota setup --skip-web` re-runs setup for the current invocation without starting the web service; `.devcontainer/post-start.sh` will re-run `quota setup` on future container starts unless removed/updated there).
  - Remove persisted Tailnet/auth fallback and reload daemon: `rm -f "${QUOTA_STATE:-$HOME/.config/quota}/http.env" && proj web restart quota-mcp` (removes only the persisted fallback; restarting `quota-mcp` still honors any non-empty `QUOTA_HTTP_TOKEN` / `QUOTA_ALLOWED_HOSTS` set in the environment, and future `quota setup` runs with those variables set will re-persist them).
  - Remove hook: delete the managed `statusLine` key (`bin/claude-statusline-hook.sh --port ...`) from `${CLAUDE_CONFIG_DIR:-$HOME/.claude}/settings.json`.

---

## MCP Tools (`quota mcp`)

1. `quota_status` — `{ fresh?: boolean, provider?: string }`
2. `quota_recommend` — `{ task_size: "S"|"M"|"L"|"XL", task_role: "coding"|"reasoning"|"audit"|"design"|"fast", preferred_agent?: string, allow_degrade?: boolean, caller?: string }`
3. `quota_record_run` — `{ phase: "start"|"finish", run_id: string, task_size?, task_role?, pool_id?, model_id?, effort?, caller?, outcome?, total_tokens?, window_kind?, reset_at?, reset_at_ms? }`
4. `quota_history` — `{ days?: integer, group_by?: "model"|"task_size"|"day" }`

---

## Auth Boundary & Hermetic Testing Rules

- **Owner-approved provider-CLI auth boundary**: Official provider CLIs (`agy`, `codex app-server`, `gh`, `pi auth`) manage and read their own local auth during live probes. `tools/quota` itself **never** opens, parses, copies, or logs credential files (`~/.codex/auth.json`, `~/.claude/.credentials.json`, `~/.pi/agent/auth.json`, `.devcontainer/.env`, `~/.config/orca`), and `quota config set` refuses secret-named keys and token-like values.
- **Zero prompt retention**: `session_telemetry`, `task_runs`, `pool_latches`, and `pool_activity` in the **Quota ledger** store strictly numeric counters, timestamps, and allowlisted categorical enum labels (`size_class`, `role`, `pool_id`, `model`, `outcome`, `window_kind`, `reason_code`, `source`) — never prompts, raw error strings, URLs, wallet IDs, message text, or tool payloads.
- **Test isolation**: Always run tests and CLI sanity checks inside fresh `mktemp -d` directories overriding `HOME`, `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `PI_CODING_AGENT_DIR`, `GH_CONFIG_DIR`, `QUOTA_STATE`, `QUOTA_SYS_BIN`, `QUOTA_NODE_BIN`, `PROJ_ROOT`, `PROJ_STATE`, `PROJ_CACHE`, `KB_ROOT`, and `GIT_TERMINAL_PROMPT=0` so live container state is untouched.

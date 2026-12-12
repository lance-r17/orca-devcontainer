// CLI router for `quota` — unified LLM quota collector, SQLite ledger, P75 router,
// stdio MCP server, and devcontainer setup.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { syncSessionLogs } from "../lib/adapters/session-logs.mjs";
import { ALL_PROVIDERS, collectQuota } from "../lib/cache.mjs";
import {
  DEFAULT_QUOTA_HOST,
  DEFAULT_QUOTA_PORT,
  logServeEvent,
  normalizeAllowlistedErrorCode,
  runHttpServer,
} from "../lib/http.mjs";
import { runStdioServer } from "../lib/mcp.mjs";
import { parseTimestampMs, sanitizeErrorMessage } from "../lib/normalize.mjs";
import {
  VALID_RUN_OUTCOMES,
  VALID_TASK_ROLES,
  VALID_TASK_SIZES,
  getQuotaHistory,
  recommendQuota,
  recordRunFinish,
  recordRunStart,
  validateHistoryGroup,
  validateRunOutcome,
  validateTaskRole,
  validateTaskSize,
} from "../lib/router.mjs";
import { runSetup } from "../lib/setup.mjs";
import {
  clearPoolLatch,
  computeEffectiveLatchResetMs,
  defaultQuotaStateDir,
  getQuotaConfigValue,
  listActivePoolLatches,
  normalizeLatchWindowKind,
  setQuotaConfigValue,
  withQuotaStore,
} from "../lib/store.mjs";

export const USAGE = `quota — Unified LLM quota collector, P75 router, and SQLite ledger (Phase 3)

Usage:
  quota status [--fresh] [--provider <name>] [--json]
  quota sync-logs [--json]
  quota latch list [--json]
  quota latch clear <pool_id> [--window 5h|7d|30d] [--json]
  quota recommend --size S|M|L|XL --role coding|reasoning|audit|design|fast [--preferred-agent <id>] [--allow-degrade] [--caller <bot>] [--fresh] [--json]
  quota record start --run-id <id> --size S|M|L|XL --role <role> --pool <pool_id> --model <model_id> [--effort <lvl>] [--caller <bot>] [--json]
  quota record finish --run-id <id> --outcome success|usage_limited|failed [--total-tokens N] [--window 5h|7d|30d] [--reset-at <iso|epoch_ms>] [--json]
  quota history [--days 30] [--group-by model|task_size|day] [--json]
  quota config <get|set> [key] [val] [--json]
  quota mcp
  quota serve [--port 6771] [--host 127.0.0.1] [--auth-token <token>] [--state-dir <dir>]
  quota setup [--skip-web] [--port 6771] [--json]
  quota --help

Serve Environment:
  QUOTA_HTTP_TOKEN     Secret >=16 chars enabling Token Sign-In & Bearer auth
  QUOTA_ALLOWED_HOSTS  Comma-separated allowed Host entries (honored on
                       loopback only when auth is active)
  $QUOTA_STATE/http.env (0600)
                       Auto-persisted by \`quota setup\` when QUOTA_HTTP_TOKEN /
                       QUOTA_ALLOWED_HOSTS are set; auto-loaded by \`quota serve\`
                       and claude-statusline-hook.sh.
                       Token precedence: --auth-token > non-empty QUOTA_HTTP_TOKEN
                         env > $QUOTA_STATE/http.env > disabled.
                       Host-list precedence: explicit allowedHosts > non-empty
                         QUOTA_ALLOWED_HOSTS env > $QUOTA_STATE/http.env > []
                         (honored on loopback only when auth is active).
                       Remove fallback: rm -f "\${QUOTA_STATE:-$HOME/.config/quota}/http.env" && proj web restart quota-mcp
                       (removes persisted fallback only; non-empty env vars still
                       apply on restart and re-persist on future \`quota setup\`).

Providers:
  ${ALL_PROVIDERS.join(", ")}
`;

function validateHost(raw) {
  const host = String(raw ?? "").trim();
  if (!host || host.length > 253 || !/^[A-Za-z0-9._:-]+$/.test(host)) {
    throw new CliUsageError(
      "Flag --host requires a valid hostname or IP address"
    );
  }
  return host;
}

function validateDirFlag(raw, flagName) {
  const value = String(raw ?? "");
  if (!value || value.trim() === "") {
    throw new CliUsageError(`Flag ${flagName} requires a non-empty directory path`);
  }
  // oxlint-disable-next-line no-control-regex -- intentional ASCII control-char rejection
  if (/[\x00-\x1f\x7f]/.test(value)) {
    throw new CliUsageError(`Flag ${flagName} must not contain control characters`);
  }
  const resolved = path.resolve(value);
  if (resolved === "/") {
    throw new CliUsageError(`Flag ${flagName} must not point to '/'`);
  }
  return resolved;
}

class CliUsageError extends Error {
  constructor(message) {
    super(message);
    this.isUsageError = true;
  }
}

function readFlagValue(rest, idx, flagName, { allowEmpty = false } = {}) {
  const arg = rest[idx];
  const eqPrefix = `${flagName}=`;
  if (arg.startsWith(eqPrefix)) {
    const val = arg.slice(eqPrefix.length);
    if (!allowEmpty && val === "") {
      throw new CliUsageError(`Flag ${flagName} requires a value`);
    }
    return { val, nextIdx: idx };
  }
  const next = rest[idx + 1];
  if (next === undefined || (!allowEmpty && next.startsWith("-"))) {
    throw new CliUsageError(`Flag ${flagName} requires a value`);
  }
  return { val: next, nextIdx: idx + 1 };
}

function parseStrictInt(raw, label, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const text = String(raw ?? "").trim();
  if (!/^-?\d+$/.test(text)) {
    throw new CliUsageError(`Flag ${label} requires an integer`);
  }
  const n = Number(text);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new CliUsageError(`Flag ${label} must be between ${min} and ${max}`);
  }
  return n;
}

/**
 * Parse CLI arguments for `quota`.
 */
export function parseQuotaArgs(argv) {
  const args = Array.isArray(argv) ? argv : [];
  if (args.length === 0) {
    return { command: "help", flags: {} };
  }

  const first = args[0];
  if (first === "-h" || first === "--help" || first === "help") {
    return { command: "help", flags: {} };
  }

  if (first.startsWith("-")) {
    throw new CliUsageError(`Unknown option '${first}'`);
  }

  const command = first;
  const rest = args.slice(1);

  if (command === "status") {
    const flags = {
      fresh: false,
      provider: null,
      json: false,
    };
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === "--fresh") {
        flags.fresh = true;
      } else if (arg === "--json") {
        flags.json = true;
      } else if (arg === "-h" || arg === "--help") {
        return { command: "help", flags: {} };
      } else if (arg === "--provider" || arg.startsWith("--provider=")) {
        const { val, nextIdx } = readFlagValue(rest, i, "--provider");
        i = nextIdx;
        flags.provider = val.trim().toLowerCase();
      } else {
        throw new CliUsageError(`Unknown argument for status: '${arg}'`);
      }
    }
    if (flags.provider && !ALL_PROVIDERS.includes(flags.provider)) {
      throw new CliUsageError(
        `Unknown provider '${flags.provider}'. Expected one of: ${ALL_PROVIDERS.join(", ")}`
      );
    }
    return { command, flags };
  }

  if (command === "sync-logs") {
    const flags = { json: false };
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === "--json") {
        flags.json = true;
      } else if (arg === "-h" || arg === "--help") {
        return { command: "help", flags: {} };
      } else {
        throw new CliUsageError(`Unknown argument for sync-logs: '${arg}'`);
      }
    }
    return { command, flags };
  }

  if (command === "latch") {
    const sub = rest[0];
    if (sub === "-h" || sub === "--help") {
      return { command: "help", flags: {} };
    }
    if (sub !== "list" && sub !== "clear") {
      throw new CliUsageError(
        "Usage: quota latch <list|clear> [pool_id] [--window 5h|7d|30d] [--json]"
      );
    }
    const subRest = rest.slice(1);
    if (sub === "list") {
      const flags = { action: "list", json: false };
      for (let i = 0; i < subRest.length; i++) {
        const arg = subRest[i];
        if (arg === "--json") {
          flags.json = true;
        } else if (arg === "-h" || arg === "--help") {
          return { command: "help", flags: {} };
        } else {
          throw new CliUsageError(`Unknown argument for latch list: '${arg}'`);
        }
      }
      return { command, flags };
    }

    const flags = {
      action: "clear",
      poolId: null,
      windowKind: null,
      json: false,
    };
    const pos = [];
    for (let i = 0; i < subRest.length; i++) {
      const arg = subRest[i];
      if (arg === "--json") {
        flags.json = true;
      } else if (arg === "-h" || arg === "--help") {
        return { command: "help", flags: {} };
      } else if (arg === "--window" || arg.startsWith("--window=")) {
        const { val, nextIdx } = readFlagValue(subRest, i, "--window");
        i = nextIdx;
        flags.windowKind = normalizeLatchWindowKind(val);
      } else if (arg.startsWith("-")) {
        throw new CliUsageError(`Unknown argument for latch clear: '${arg}'`);
      } else {
        pos.push(arg);
      }
    }
    if (pos.length !== 1) {
      throw new CliUsageError(
        "Usage: quota latch clear <pool_id> [--window 5h|7d|30d] [--json]"
      );
    }
    flags.poolId = pos[0].trim();
    return { command, flags };
  }

  if (command === "recommend") {
    const flags = {
      size: null,
      role: null,
      preferredAgent: null,
      allowDegrade: undefined,
      caller: null,
      fresh: false,
      json: false,
    };
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === "--allow-degrade") {
        flags.allowDegrade = true;
      } else if (arg === "--fresh") {
        flags.fresh = true;
      } else if (arg === "--json") {
        flags.json = true;
      } else if (arg === "-h" || arg === "--help") {
        return { command: "help", flags: {} };
      } else if (arg === "--size" || arg.startsWith("--size=")) {
        const { val, nextIdx } = readFlagValue(rest, i, "--size");
        i = nextIdx;
        flags.size = val;
      } else if (arg === "--role" || arg.startsWith("--role=")) {
        const { val, nextIdx } = readFlagValue(rest, i, "--role");
        i = nextIdx;
        flags.role = val;
      } else if (
        arg === "--preferred-agent" ||
        arg.startsWith("--preferred-agent=")
      ) {
        const { val, nextIdx } = readFlagValue(rest, i, "--preferred-agent");
        i = nextIdx;
        flags.preferredAgent = val.trim();
      } else if (arg === "--caller" || arg.startsWith("--caller=")) {
        const { val, nextIdx } = readFlagValue(rest, i, "--caller");
        i = nextIdx;
        flags.caller = val.trim();
      } else {
        throw new CliUsageError(`Unknown argument for recommend: '${arg}'`);
      }
    }
    if (!flags.size) {
      throw new CliUsageError(
        `recommend requires --size (${VALID_TASK_SIZES.join("|")})`
      );
    }
    if (!flags.role) {
      throw new CliUsageError(
        `recommend requires --role (${VALID_TASK_ROLES.join("|")})`
      );
    }
    flags.size = validateTaskSize(flags.size);
    flags.role = validateTaskRole(flags.role);
    return { command, flags };
  }

  if (command === "record") {
    const sub = rest[0];
    if (sub === "-h" || sub === "--help") {
      return { command: "help", flags: {} };
    }
    if (sub !== "start" && sub !== "finish") {
      throw new CliUsageError(
        "Usage: quota record <start|finish> [flags...]"
      );
    }
    const subRest = rest.slice(1);
    if (sub === "start") {
      const flags = {
        phase: "start",
        runId: null,
        size: null,
        role: null,
        pool: null,
        model: null,
        effort: null,
        caller: null,
        json: false,
      };
      for (let i = 0; i < subRest.length; i++) {
        const arg = subRest[i];
        if (arg === "--json") {
          flags.json = true;
        } else if (arg === "-h" || arg === "--help") {
          return { command: "help", flags: {} };
        } else if (arg === "--run-id" || arg.startsWith("--run-id=")) {
          const { val, nextIdx } = readFlagValue(subRest, i, "--run-id");
          i = nextIdx;
          flags.runId = val.trim();
        } else if (arg === "--size" || arg.startsWith("--size=")) {
          const { val, nextIdx } = readFlagValue(subRest, i, "--size");
          i = nextIdx;
          flags.size = val;
        } else if (arg === "--role" || arg.startsWith("--role=")) {
          const { val, nextIdx } = readFlagValue(subRest, i, "--role");
          i = nextIdx;
          flags.role = val;
        } else if (arg === "--pool" || arg.startsWith("--pool=")) {
          const { val, nextIdx } = readFlagValue(subRest, i, "--pool");
          i = nextIdx;
          flags.pool = val.trim();
        } else if (arg === "--model" || arg.startsWith("--model=")) {
          const { val, nextIdx } = readFlagValue(subRest, i, "--model");
          i = nextIdx;
          flags.model = val.trim();
        } else if (arg === "--effort" || arg.startsWith("--effort=")) {
          const { val, nextIdx } = readFlagValue(subRest, i, "--effort");
          i = nextIdx;
          flags.effort = val.trim();
        } else if (arg === "--caller" || arg.startsWith("--caller=")) {
          const { val, nextIdx } = readFlagValue(subRest, i, "--caller");
          i = nextIdx;
          flags.caller = val.trim();
        } else {
          throw new CliUsageError(
            `Unknown argument for record start: '${arg}'`
          );
        }
      }
      if (!flags.runId || !flags.size || !flags.role || !flags.pool || !flags.model) {
        throw new CliUsageError(
          "Usage: quota record start --run-id <id> --size S|M|L|XL --role <role> --pool <pool_id> --model <model_id> [--effort <lvl>] [--caller <bot>] [--json]"
        );
      }
      flags.size = validateTaskSize(flags.size);
      flags.role = validateTaskRole(flags.role);
      return { command: "record", flags };
    }

    // record finish
    const flags = {
      phase: "finish",
      runId: null,
      outcome: null,
      totalTokens: null,
      windowKind: null,
      resetAtMs: null,
      json: false,
    };
    for (let i = 0; i < subRest.length; i++) {
      const arg = subRest[i];
      if (arg === "--json") {
        flags.json = true;
      } else if (arg === "-h" || arg === "--help") {
        return { command: "help", flags: {} };
      } else if (arg === "--run-id" || arg.startsWith("--run-id=")) {
        const { val, nextIdx } = readFlagValue(subRest, i, "--run-id");
        i = nextIdx;
        flags.runId = val.trim();
      } else if (arg === "--outcome" || arg.startsWith("--outcome=")) {
        const { val, nextIdx } = readFlagValue(subRest, i, "--outcome");
        i = nextIdx;
        flags.outcome = val;
      } else if (arg === "--total-tokens" || arg.startsWith("--total-tokens=")) {
        const { val, nextIdx } = readFlagValue(subRest, i, "--total-tokens");
        i = nextIdx;
        flags.totalTokens = parseStrictInt(val, "--total-tokens", { min: 0 });
      } else if (arg === "--window" || arg.startsWith("--window=")) {
        const { val, nextIdx } = readFlagValue(subRest, i, "--window");
        i = nextIdx;
        flags.windowKind = normalizeLatchWindowKind(val);
      } else if (arg === "--reset-at" || arg.startsWith("--reset-at=")) {
        const { val, nextIdx } = readFlagValue(subRest, i, "--reset-at");
        i = nextIdx;
        const parsedTs = parseTimestampMs(val);
        if (parsedTs === null) {
          throw new CliUsageError(
            "Flag --reset-at requires an ISO-8601 timestamp or positive epoch ms"
          );
        }
        flags.resetAtMs = parsedTs;
      } else {
        throw new CliUsageError(
          `Unknown argument for record finish: '${arg}'`
        );
      }
    }
    if (!flags.runId || !flags.outcome) {
      throw new CliUsageError(
        `Usage: quota record finish --run-id <id> --outcome ${VALID_RUN_OUTCOMES.join("|")} [--total-tokens N] [--window 5h|7d|30d] [--reset-at <iso|epoch_ms>] [--json]`
      );
    }
    flags.outcome = validateRunOutcome(flags.outcome);
    return { command: "record", flags };
  }

  if (command === "history") {
    const flags = {
      days: 30,
      groupBy: "model",
      json: false,
    };
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === "--json") {
        flags.json = true;
      } else if (arg === "-h" || arg === "--help") {
        return { command: "help", flags: {} };
      } else if (arg === "--days" || arg.startsWith("--days=")) {
        const { val, nextIdx } = readFlagValue(rest, i, "--days");
        i = nextIdx;
        flags.days = parseStrictInt(val, "--days", { min: 1, max: 365 });
      } else if (arg === "--group-by" || arg.startsWith("--group-by=")) {
        const { val, nextIdx } = readFlagValue(rest, i, "--group-by");
        i = nextIdx;
        flags.groupBy = validateHistoryGroup(val);
      } else {
        throw new CliUsageError(`Unknown argument for history: '${arg}'`);
      }
    }
    return { command, flags };
  }

  if (command === "config") {
    const flags = { action: null, key: null, val: undefined, json: false };
    const pos = [];
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === "--json") {
        flags.json = true;
      } else if (arg === "-h" || arg === "--help") {
        return { command: "help", flags: {} };
      } else if (arg === "--") {
        pos.push(...rest.slice(i + 1));
        break;
      } else if (arg.startsWith("-")) {
        throw new CliUsageError(`Unknown argument for config: '${arg}'`);
      } else {
        pos.push(arg);
      }
    }
    const action = pos[0];
    if (action !== "get" && action !== "set") {
      throw new CliUsageError("Usage: quota config <get|set> [key] [val] [--json]");
    }
    flags.action = action;
    if (action === "get") {
      if (pos.length > 2) {
        throw new CliUsageError("Usage: quota config get [key] [--json]");
      }
      flags.key = pos[1] ?? null;
      return { command, flags };
    }
    if (pos.length !== 3) {
      throw new CliUsageError("Usage: quota config set <key> <val> [--json]");
    }
    flags.key = pos[1];
    flags.val = pos[2];
    return { command, flags };
  }

  if (command === "mcp") {
    if (rest.length > 0) {
      const arg = rest[0];
      if (arg === "-h" || arg === "--help") {
        return { command: "help", flags: {} };
      }
      throw new CliUsageError(`Unknown argument for mcp: '${arg}'`);
    }
    return { command, flags: {} };
  }

  if (command === "serve") {
    const flags = { port: null, host: null, authToken: null, stateDir: null };
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === "-h" || arg === "--help") {
        return { command: "help", flags: {} };
      } else if (arg === "--port" || arg.startsWith("--port=")) {
        const { val, nextIdx } = readFlagValue(rest, i, "--port");
        i = nextIdx;
        flags.port = parseStrictInt(val, "--port", { min: 1, max: 65535 });
      } else if (arg === "--host" || arg.startsWith("--host=")) {
        const { val, nextIdx } = readFlagValue(rest, i, "--host");
        i = nextIdx;
        flags.host = validateHost(val);
      } else if (arg === "--auth-token" || arg.startsWith("--auth-token=")) {
        const { val, nextIdx } = readFlagValue(rest, i, "--auth-token", {
          allowEmpty: true,
        });
        i = nextIdx;
        flags.authToken = val;
      } else if (arg === "--state-dir" || arg.startsWith("--state-dir=")) {
        const { val, nextIdx } = readFlagValue(rest, i, "--state-dir");
        i = nextIdx;
        flags.stateDir = validateDirFlag(val, "--state-dir");
      } else {
        throw new CliUsageError(`Unknown argument for serve: '${arg}'`);
      }
    }
    return { command, flags };
  }

  if (command === "setup") {
    const flags = { skipWeb: false, port: null, json: false };
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === "--skip-web") {
        flags.skipWeb = true;
      } else if (arg === "--json") {
        flags.json = true;
      } else if (arg === "-h" || arg === "--help") {
        return { command: "help", flags: {} };
      } else if (arg === "--port" || arg.startsWith("--port=")) {
        const { val, nextIdx } = readFlagValue(rest, i, "--port");
        i = nextIdx;
        flags.port = parseStrictInt(val, "--port", { min: 1, max: 65535 });
      } else {
        throw new CliUsageError(`Unknown argument for setup: '${arg}'`);
      }
    }
    return { command, flags };
  }

  throw new CliUsageError(`Unknown subcommand '${command}'`);
}

/**
 * Format a future epoch timestamp as a compact countdown string.
 */
export function formatCountdown(targetAtMs, nowMs = Date.now()) {
  if (typeof targetAtMs !== "number" || !Number.isFinite(targetAtMs) || targetAtMs <= 0) {
    return "-";
  }
  const diff = targetAtMs - nowMs;
  if (diff <= 0) {
    return "due";
  }
  const totalMins = Math.floor(diff / 60_000);
  const days = Math.floor(totalMins / 1440);
  const hours = Math.floor((totalMins % 1440) / 60);
  const mins = totalMins % 60;
  if (days > 0) {
    return `${days}d${String(hours).padStart(2, "0")}h`;
  }
  if (hours > 0) {
    return `${hours}h${String(mins).padStart(2, "0")}m`;
  }
  const secs = Math.floor((diff % 60_000) / 1000);
  if (mins > 0) {
    return `${mins}m${String(secs).padStart(2, "0")}s`;
  }
  return `${Math.max(1, secs)}s`;
}

function formatWindow5h(pool) {
  if (pool.win_5h_inactive === 1 || pool.w5?.inactive === 1) {
    return "100% (idle)";
  }
  if (pool.w5 && typeof pool.w5.rem_pct === "number") {
    return `${pool.w5.rem_pct}%`;
  }
  return "-";
}

function formatWindow7d(pool) {
  if (pool.w7 && typeof pool.w7.rem_pct === "number") {
    return `${pool.w7.rem_pct}%`;
  }
  return "-";
}

function formatWindow30d(pool) {
  const hasPct = pool.w30 && typeof pool.w30.rem_pct === "number";
  const hasBal =
    typeof pool.balance_amount === "number" &&
    Number.isFinite(pool.balance_amount) &&
    pool.balance_currency;

  if (hasPct && hasBal) {
    const balStr =
      pool.balance_currency === "USD"
        ? `$${pool.balance_amount.toFixed(2)}`
        : `${pool.balance_amount.toFixed(2)} ${pool.balance_currency}`;
    return `${pool.w30.rem_pct}% (${balStr})`;
  }
  if (hasPct) {
    return `${pool.w30.rem_pct}%`;
  }
  if (hasBal) {
    return pool.balance_currency === "USD"
      ? `$${pool.balance_amount.toFixed(2)}`
      : `${pool.balance_amount.toFixed(2)} ${pool.balance_currency}`;
  }
  return "-";
}

function formatResetOrStatus(pool, nowMs) {
  if (pool.exhaustion_latch?.active) {
    const effReset =
      pool.exhaustion_latch.reset_at_ms ??
      pool.exhaustion_latch.effective_reset_at_ms ??
      null;
    const cd = effReset ? ` (reset ${formatCountdown(effReset, nowMs)})` : "";
    return `latched (${pool.exhaustion_latch.window_kind}: ${pool.exhaustion_latch.reason_code})${cd}`;
  }

  if (pool.raw_status === "ok") {
    const parts = [];
    if (pool.win_5h_inactive === 1 || pool.w5?.inactive === 1) {
      parts.push("idle");
    } else if (pool.w5?.reset_at_ms) {
      parts.push(`5h ${formatCountdown(pool.w5.reset_at_ms, nowMs)}`);
    }
    if (pool.w7?.reset_at_ms) {
      parts.push(`7d ${formatCountdown(pool.w7.reset_at_ms, nowMs)}`);
    }
    if (pool.w30?.reset_at_ms) {
      parts.push(`30d ${formatCountdown(pool.w30.reset_at_ms, nowMs)}`);
    }
    return parts.length > 0 ? parts.join(" / ") : "ok";
  }

  if (pool.cooldown_active && pool.retry_at_ms > nowMs) {
    return `${pool.raw_status} (retry ${formatCountdown(pool.retry_at_ms, nowMs)})`;
  }
  return pool.raw_status || "unavailable";
}

function renderAsciiTable(headers, rows) {
  const widths = headers.map((h, idx) => {
    let maxW = h.length;
    for (const r of rows) {
      const len = String(r[idx] ?? "").length;
      if (len > maxW) maxW = len;
    }
    return maxW;
  });

  const border = `+${widths.map((w) => "-".repeat(w + 2)).join("+")}+`;
  const formatRow = (cols) =>
    `| ${cols.map((c, idx) => String(c ?? "").padEnd(widths[idx])).join(" | ")} |`;

  const lines = [border, formatRow(headers), border];
  for (const r of rows) {
    lines.push(formatRow(r));
  }
  lines.push(border);
  return lines.join("\n");
}

/**
 * Render `quota status` output as an aligned plain-ASCII table (no emojis).
 */
export function formatStatusTable(result, nowMs = Date.now()) {
  const pools = Array.isArray(result?.pools) ? result.pools : [];
  const collectors = result?.collectors || {};

  const skipped = Object.entries(collectors)
    .filter(([, st]) => st?.last_status === "skipped")
    .map(([name]) => name);

  const lines = [];
  if (pools.length === 0) {
    lines.push("No active quota pools reported.");
  } else {
    const headers = [
      "PROVIDER",
      "POOL",
      "5H REM",
      "7D REM",
      "30D REM",
      "PRECISION",
      "RESET / STATUS",
    ];
    const rows = pools.map((p) => [
      p.provider,
      p.pool_label || p.pool_id,
      formatWindow5h(p),
      formatWindow7d(p),
      formatWindow30d(p),
      p.precision,
      formatResetOrStatus(p, nowMs),
    ]);
    lines.push(renderAsciiTable(headers, rows));
  }

  const cachedCount = pools.filter((p) => p.from_cache).length;
  const cacheSummary =
    pools.length === 0
      ? "n/a"
      : cachedCount === 0
        ? "fresh"
        : cachedCount === pools.length
          ? "cached (60s ttl)"
          : `mixed (${cachedCount}/${pools.length} cached)`;

  lines.push(`State: ${result.state_dir} | Cache: ${cacheSummary}`);
  if (skipped.length > 0) {
    lines.push(`Skipped (opt-in env key unset): ${skipped.join(", ")}`);
  }

  const notes = pools
    .filter((p) => p.error_message)
    .map((p) => `- ${p.pool_id}: ${p.error_message}`);
  if (notes.length > 0) {
    lines.push("Notes:");
    lines.push(...notes);
  }

  return lines.join("\n");
}

function formatSyncLogsHuman(summary) {
  return [
    `Synced session logs into ${summary.state_dir}:`,
    `  scanned=${summary.scanned_files} updated=${summary.updated_files} skipped=${summary.skipped_files} truncated=${summary.truncated_files} rows_added=${summary.rows_added} total_rows=${summary.total_rows}`,
  ].join("\n");
}

function formatLatchListHuman(res, nowMs = Date.now()) {
  const latches = Array.isArray(res?.latches) ? res.latches : [];
  if (latches.length === 0) {
    return `No active exhaustion latches in ${res.state_dir}.`;
  }
  const headers = ["POOL", "WINDOW", "REASON", "SOURCE", "FIRST LATCHED", "EXPIRES"];
  const rows = latches.map((l) => [
    l.pool_id,
    l.window_kind,
    l.reason_code,
    l.source,
    new Date(l.first_latched_at_ms).toISOString(),
    l.effective_reset_at_ms ? formatCountdown(l.effective_reset_at_ms, nowMs) : "-",
  ]);
  return [renderAsciiTable(headers, rows), `State: ${res.state_dir}`].join("\n");
}

function formatLatchClearHuman(res) {
  const scope = res.window_kind ? ` (${res.window_kind})` : "";
  return `Cleared ${res.cleared} exhaustion latch(es) for ${res.pool_id}${scope}.`;
}

function formatRecommendHuman(rec) {
  const lines = [
    `Decision: ${rec.action} (size=${rec.task_size}, role=${rec.task_role}${rec.borderline_near_reset ? ", borderline_near_reset" : ""})`,
  ];
  if (rec.selected) {
    const s = rec.selected;
    lines.push(
      `Selected: ${s.pool_id} | model=${s.model} | effort=${s.effort} | score=${s.score}`
    );
    lines.push(
      `Scores:   waste_urgency=${s.waste_urgency} capability_fit=${s.capability_fit} headroom_margin=${s.headroom_margin}`
    );
    lines.push(
      `Remaining: 5h=${s.rem_pct.w5 ?? "-"}% 7d=${s.rem_pct.w7 ?? "-"}% 30d=${s.rem_pct.w30 ?? "-"}%`
    );
  } else {
    lines.push(
      `Defer:    next_safe_at=${rec.next_safe_at_iso || "unknown"} (delay_minutes=${rec.delay_minutes ?? "-"})`
    );
  }
  if (rec.candidates.length > 1) {
    const headers = ["POOL", "MODEL", "SCORE", "URGENCY", "FIT", "MARGIN", "GATE1"];
    const rows = rec.candidates.map((c) => [
      c.pool_id,
      c.model,
      c.score,
      c.waste_urgency,
      c.capability_fit,
      c.headroom_margin,
      c.gate1_status,
    ]);
    lines.push(renderAsciiTable(headers, rows));
  }
  if (rec.rejected.length > 0) {
    lines.push("Rejected:");
    for (const r of rec.rejected) {
      lines.push(`- ${r.pool_id} [${r.gate1_status}]: ${(r.reasons || []).join("; ")}`);
    }
  }
  return lines.join("\n");
}

function formatRecordHuman(res) {
  const r = res.run;
  if (res.phase === "start") {
    return [
      `Started run ${r.task_id} (${r.size_class}/${r.role}) on ${r.pool_id} [${r.model}]`,
      `  pre: 5h=${r.pre_rem_5h_pct ?? "-"}% 7d=${r.pre_rem_7d_pct ?? "-"}% 30d=${r.pre_rem_30d_pct ?? "-"}%`,
    ].join("\n");
  }
  return [
    `Finished run ${r.task_id} (${r.outcome}, window_crossed=${r.window_crossed})`,
    `  delta: 5h=${r.delta_5h_pct ?? "-"}% 7d=${r.delta_7d_pct ?? "-"}% 30d=${r.delta_30d_pct ?? "-"}%`,
  ].join("\n");
}

function formatHistoryHuman(hist) {
  const lines = [
    `History (${hist.days}d, group_by=${hist.group_by}): runs=${hist.totals.runs} completed=${hist.totals.completed_runs} crossed=${hist.totals.crossed_runs} telemetry_rows=${hist.totals.telemetry_rows} est_usd=$${hist.totals.estimated_usd.toFixed(4)}`,
  ];
  if (hist.groups.length === 0) {
    lines.push("No historical runs or telemetry recorded in this window.");
    return lines.join("\n");
  }
  const headers = [
    hist.group_by.toUpperCase(),
    "RUNS",
    "DONE",
    "CROSSED",
    "P75 5H",
    "P75 7D",
    "TOKENS",
    "EST USD",
  ];
  const rows = hist.groups.map((g) => [
    g.key,
    g.runs,
    g.completed_runs,
    g.crossed_runs,
    g.p75_delta_5h_pct ?? "-",
    g.p75_delta_7d_pct ?? "-",
    g.total_tokens || g.telemetry_tokens || 0,
    `$${Number(g.estimated_usd || 0).toFixed(4)}`,
  ]);
  lines.push(renderAsciiTable(headers, rows));
  return lines.join("\n");
}

function formatConfigHuman(res) {
  if (res && typeof res === "object" && "key" in res && "value" in res) {
    return `${res.key} = ${JSON.stringify(res.value)}`;
  }
  return JSON.stringify(res, null, 2);
}

function formatSetupHuman(res) {
  const httpEnvLine = res.httpEnv
    ? `HTTP Env:  ${res.httpEnv.status} (auth=${res.httpEnv.authConfigured ? "on" : "off"}, hosts=${res.httpEnv.allowedHostsCount})`
    : "HTTP Env:  absent";
  return [
    `State:     ${res.stateDir}`,
    `CLI:       ${res.quotaBin}`,
    `Skill:     ${res.skill.destDir}`,
    `Manifest:  ${res.skill.manifestPath}`,
    `MCP agy:   ${res.mcp.antigravity}`,
    `MCP codex: ${res.mcp.codex}`,
    `MCP pi:    ${res.mcp.pi}`,
    `Claude:    ${res.claudeStatusLine?.status || "skipped"}`,
    httpEnvLine,
    `Web:       ${res.web.status} (port ${res.web.port})`,
  ].join("\n");
}

function printOut(payload, asJson, formatter) {
  if (asJson) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else {
    process.stdout.write(`${formatter(payload)}\n`);
  }
}

export async function runCli(argv = process.argv.slice(2), env = process.env) {
  const parsed = parseQuotaArgs(argv);

  if (parsed.command === "help") {
    process.stdout.write(USAGE);
    return 0;
  }

  const stateDir = defaultQuotaStateDir(env);

  if (parsed.command === "status") {
    const result = await collectQuota({
      stateDir,
      fresh: parsed.flags.fresh,
      provider: parsed.flags.provider,
      env,
    });
    printOut(result, parsed.flags.json, formatStatusTable);
    return 0;
  }

  if (parsed.command === "sync-logs") {
    const summary = await withQuotaStore(stateDir, (db) =>
      syncSessionLogs({ db, env })
    );
    const payload = { state_dir: stateDir, ...summary };
    printOut(payload, parsed.flags.json, formatSyncLogsHuman);
    return 0;
  }

  if (parsed.command === "latch") {
    if (parsed.flags.action === "list") {
      const latches = await withQuotaStore(stateDir, (db) =>
        listActivePoolLatches(db).map((l) => ({
          ...l,
          effective_reset_at_ms: computeEffectiveLatchResetMs(l),
        }))
      );
      printOut({ state_dir: stateDir, latches }, parsed.flags.json, formatLatchListHuman);
      return 0;
    }
    const cleared = await withQuotaStore(stateDir, (db) =>
      clearPoolLatch(db, parsed.flags.poolId, {
        windowKind: parsed.flags.windowKind,
      })
    );
    printOut(
      {
        state_dir: stateDir,
        pool_id: parsed.flags.poolId,
        window_kind: parsed.flags.windowKind,
        cleared,
      },
      parsed.flags.json,
      formatLatchClearHuman
    );
    return 0;
  }

  if (parsed.command === "recommend") {
    const rec = await recommendQuota({
      stateDir,
      task_size: parsed.flags.size,
      task_role: parsed.flags.role,
      preferred_agent: parsed.flags.preferredAgent,
      allow_degrade: parsed.flags.allowDegrade,
      caller: parsed.flags.caller,
      fresh: parsed.flags.fresh,
      env,
    });
    printOut(rec, parsed.flags.json, formatRecommendHuman);
    return 0;
  }

  if (parsed.command === "record") {
    const res =
      parsed.flags.phase === "start"
        ? await recordRunStart({
            stateDir,
            run_id: parsed.flags.runId,
            task_size: parsed.flags.size,
            task_role: parsed.flags.role,
            pool_id: parsed.flags.pool,
            model_id: parsed.flags.model,
            effort: parsed.flags.effort,
            caller: parsed.flags.caller,
            env,
          })
        : await recordRunFinish({
            stateDir,
            run_id: parsed.flags.runId,
            outcome: parsed.flags.outcome,
            total_tokens: parsed.flags.totalTokens,
            window_kind: parsed.flags.windowKind,
            reset_at: parsed.flags.resetAtMs,
            env,
          });
    printOut(res, parsed.flags.json, formatRecordHuman);
    return 0;
  }

  if (parsed.command === "history") {
    const hist = await getQuotaHistory({
      stateDir,
      days: parsed.flags.days,
      group_by: parsed.flags.groupBy,
      env,
    });
    printOut(hist, parsed.flags.json, formatHistoryHuman);
    return 0;
  }

  if (parsed.command === "config") {
    const res =
      parsed.flags.action === "get"
        ? getQuotaConfigValue(stateDir, parsed.flags.key)
        : setQuotaConfigValue(stateDir, parsed.flags.key, parsed.flags.val);
    printOut(res, parsed.flags.json, formatConfigHuman);
    return 0;
  }

  if (parsed.command === "mcp") {
    await runStdioServer({ stateDir, env });
    return 0;
  }

  if (parsed.command === "serve") {
    const serveStateDir = parsed.flags.stateDir ?? stateDir;
    const port =
      parsed.flags.port ??
      (env.QUOTA_PORT
        ? parseStrictInt(env.QUOTA_PORT, "QUOTA_PORT", { min: 1, max: 65535 })
        : DEFAULT_QUOTA_PORT);
    const host =
      parsed.flags.host ??
      (env.QUOTA_HOST ? validateHost(env.QUOTA_HOST) : DEFAULT_QUOTA_HOST);
    const authToken =
      parsed.flags.authToken !== null ? parsed.flags.authToken : undefined;
    const allowedHosts = undefined;
    let serverHandle;
    try {
      serverHandle = await runHttpServer({
        stateDir: serveStateDir,
        port,
        host,
        authToken,
        allowedHosts,
        env,
      });
    } catch (err) {
      if (err?.isUsageError) throw err;
      logServeEvent({
        level: "fatal",
        event: "server_startup_error",
        pid: process.pid,
        errorCode: normalizeAllowlistedErrorCode(err),
      });
      return 1;
    }
    const { close, waitForClose } = serverHandle;

    let fatalHandling = false;
    const onFatal = (kind, err) => {
      const event =
        kind === "uncaughtException"
          ? "fatal_uncaught_exception"
          : "fatal_unhandled_rejection";
      logServeEvent({
        level: "fatal",
        event,
        pid: process.pid,
        errorCode: normalizeAllowlistedErrorCode(err),
      });
      if (fatalHandling) return;
      fatalHandling = true;
      process.exitCode = 1;
      const forceTimer = setTimeout(() => process.exit(1), 500);
      forceTimer.unref?.();
      void Promise.resolve(close()).finally(() => {
        clearTimeout(forceTimer);
        process.exit(1);
      });
    };
    const onUncaughtException = (err) => onFatal("uncaughtException", err);
    const onUnhandledRejection = (reason) => onFatal("unhandledRejection", reason);
    process.on("uncaughtException", onUncaughtException);
    process.on("unhandledRejection", onUnhandledRejection);
    try {
      await waitForClose;
    } finally {
      process.off("uncaughtException", onUncaughtException);
      process.off("unhandledRejection", onUnhandledRejection);
    }
    return process.exitCode && process.exitCode !== 0 ? process.exitCode : 0;
  }

  if (parsed.command === "setup") {
    const res = runSetup({
      stateDir,
      skipWeb: parsed.flags.skipWeb,
      port: parsed.flags.port,
      env,
    });
    printOut(res, parsed.flags.json, formatSetupHuman);
    return 0;
  }

  throw new CliUsageError(`Unknown subcommand '${parsed.command}'`);
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    const selfPath = fs.realpathSync(fileURLToPath(import.meta.url));
    const entryPath = fs.realpathSync(path.resolve(process.argv[1]));
    return selfPath === entryPath;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  runCli().then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      const msg = sanitizeErrorMessage(err?.message || String(err)) || "Unknown error";
      if (err?.isUsageError) {
        process.stderr.write(`quota: ${msg}\nRun 'quota --help' for usage.\n`);
        process.exitCode = 2;
      } else {
        process.stderr.write(`quota error: ${msg}\n`);
        process.exitCode = 1;
      }
    }
  );
}

// CLI router for `quota` — Phase 1 unified LLM quota status and log telemetry sync.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { syncSessionLogs } from "../lib/adapters/session-logs.mjs";
import { ALL_PROVIDERS, collectQuota } from "../lib/cache.mjs";
import { sanitizeErrorMessage } from "../lib/normalize.mjs";
import { defaultQuotaStateDir, withQuotaStore } from "../lib/store.mjs";

export const USAGE = `quota — Unified LLM quota collector and SQLite ledger (Phase 1)

Usage:
  quota status [--fresh] [--provider <name>] [--json]
  quota sync-logs [--json]
  quota --help

Providers:
  ${ALL_PROVIDERS.join(", ")}
`;

const FUTURE_SUBCOMMANDS = new Set([
  "recommend",
  "mcp",
  "serve",
  "record-run",
  "budget",
  "calibrate",
]);

class CliUsageError extends Error {
  constructor(message) {
    super(message);
    this.isUsageError = true;
  }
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
      } else if (arg === "--provider") {
        const val = rest[++i];
        if (!val || val.startsWith("-")) {
          throw new CliUsageError("Flag --provider requires a provider name");
        }
        flags.provider = val.trim().toLowerCase();
      } else if (arg.startsWith("--provider=")) {
        const val = arg.slice("--provider=".length).trim().toLowerCase();
        if (!val) {
          throw new CliUsageError("Flag --provider requires a provider name");
        }
        flags.provider = val;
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

  if (FUTURE_SUBCOMMANDS.has(command)) {
    throw new CliUsageError(
      `Subcommand '${command}' is not implemented in Phase 1 (available: status, sync-logs)`
    );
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
    if (parsed.flags.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      process.stdout.write(`${formatStatusTable(result)}\n`);
    }
    return 0;
  }

  if (parsed.command === "sync-logs") {
    const summary = await withQuotaStore(stateDir, (db) =>
      syncSessionLogs({ db, env })
    );
    const payload = { state_dir: stateDir, ...summary };
    if (parsed.flags.json) {
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    } else {
      process.stdout.write(`${formatSyncLogsHuman(payload)}\n`);
    }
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

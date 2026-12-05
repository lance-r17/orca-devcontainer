// SQLite WAL ledger, collector cooldown state, incremental log cursors, and config helpers.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  WINDOW_MINUTES,
  normalizeSnapshot,
  sanitizeErrorMessage,
} from "./normalize.mjs";

const DEFAULT_MONTHLY_BUDGET_USD = 30;
const MAX_CONFIG_BYTES = 64 * 1024;

/**
 * Resolve the quota state directory from QUOTA_STATE or ~/.config/quota.
 */
export function defaultQuotaStateDir(env = process.env) {
  const home = env.HOME || os.homedir();
  return path.resolve(env.QUOTA_STATE || path.join(home, ".config", "quota"));
}

/**
 * Verify a target file path (if present) is a regular file and not a symlink.
 */
export function assertSafeRegularPath(filePath, label = "state file") {
  let st;
  try {
    st = fs.lstatSync(filePath);
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return false;
    }
    throw err;
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`Refusing unsafe or symlinked ${label}: ${filePath}`);
  }
  return true;
}

/**
 * Ensure the state directory exists as a real directory with 0700 permissions.
 */
export function ensureSafeStateDir(stateDir) {
  const resolved = path.resolve(stateDir);
  try {
    const st = fs.lstatSync(resolved);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`Refusing unsafe or symlinked QUOTA_STATE dir: ${resolved}`);
    }
  } catch (err) {
    if (err && err.code === "ENOENT") {
      fs.mkdirSync(resolved, { recursive: true, mode: 0o700 });
    } else {
      throw err;
    }
  }
  try {
    fs.chmodSync(resolved, 0o700);
  } catch {
    // Ignore chmod failures on read-only or virtual filesystems.
  }
  return resolved;
}

/**
 * Open (and migrate if needed) the SQLite WAL quota ledger.
 */
export function openQuotaStore(stateDir = defaultQuotaStateDir()) {
  const dir = ensureSafeStateDir(stateDir);
  const dbPath = path.join(dir, "quota.sqlite");

  assertSafeRegularPath(dbPath, "quota database");
  assertSafeRegularPath(`${dbPath}-wal`, "quota database WAL");
  assertSafeRegularPath(`${dbPath}-shm`, "quota database SHM");

  const db = new DatabaseSync(dbPath);
  try {
    fs.chmodSync(dbPath, 0o600);
  } catch {
    // File permissions best effort.
  }

  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 3000;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS quota_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS quota_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      fetched_at_ms INTEGER NOT NULL,
      provider TEXT NOT NULL,
      pool_id TEXT NOT NULL,
      pool_label TEXT NOT NULL,
      account_label TEXT,
      source_tier TEXT NOT NULL,
      precision TEXT NOT NULL,
      rem_5h_pct REAL,
      reset_5h_at_ms INTEGER,
      win_5h_inactive INTEGER NOT NULL DEFAULT 0,
      rem_7d_pct REAL,
      reset_7d_at_ms INTEGER,
      rem_30d_pct REAL,
      reset_30d_at_ms INTEGER,
      balance_amount REAL,
      balance_currency TEXT,
      raw_status TEXT NOT NULL,
      error_message TEXT,
      extra_json TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_quota_snapshots_latest
      ON quota_snapshots (provider, fetched_at_ms DESC, pool_id);

    CREATE INDEX IF NOT EXISTS idx_quota_snapshots_time
      ON quota_snapshots (fetched_at_ms DESC);

    CREATE TABLE IF NOT EXISTS collector_state (
      provider TEXT PRIMARY KEY,
      last_attempt_at_ms INTEGER,
      last_success_at_ms INTEGER,
      last_status TEXT NOT NULL,
      last_error TEXT,
      consecutive_failures INTEGER NOT NULL DEFAULT 0,
      retry_at_ms INTEGER NOT NULL DEFAULT 0,
      retry_reason TEXT,
      updated_at_ms INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS session_telemetry (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source TEXT NOT NULL,
      file_hash TEXT NOT NULL,
      line_offset INTEGER NOT NULL,
      timestamp_ms INTEGER NOT NULL,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      pool_id TEXT NOT NULL,
      turns INTEGER NOT NULL DEFAULT 1,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      estimated_usd REAL NOT NULL DEFAULT 0,
      UNIQUE(file_hash, line_offset)
    );

    CREATE INDEX IF NOT EXISTS idx_session_telemetry_time
      ON session_telemetry (timestamp_ms DESC);

    CREATE INDEX IF NOT EXISTS idx_session_telemetry_provider_time
      ON session_telemetry (provider, timestamp_ms DESC);

    CREATE TABLE IF NOT EXISTS task_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT UNIQUE,
      size_class TEXT,
      role TEXT,
      provider TEXT NOT NULL,
      pool_id TEXT NOT NULL,
      model TEXT,
      started_at_ms INTEGER NOT NULL,
      finished_at_ms INTEGER,
      pre_rem_5h_pct REAL,
      post_rem_5h_pct REAL,
      pre_rem_7d_pct REAL,
      post_rem_7d_pct REAL,
      delta_5h_pct REAL,
      delta_7d_pct REAL,
      outcome TEXT,
      estimated_usd REAL
    );

    CREATE TABLE IF NOT EXISTS log_cursors (
      file_path TEXT PRIMARY KEY,
      source TEXT NOT NULL,
      mtime_ms INTEGER NOT NULL,
      file_size INTEGER NOT NULL DEFAULT 0,
      byte_offset INTEGER NOT NULL DEFAULT 0,
      state_json TEXT,
      updated_at_ms INTEGER NOT NULL
    );
  `);

  db.prepare(
    "INSERT OR IGNORE INTO quota_meta (key, value) VALUES ('schema_version', '1')"
  ).run();

  return db;
}

/**
 * Run a callback with an opened quota store and always close it in finally.
 */
export async function withQuotaStore(stateDir, fn) {
  const db = openQuotaStore(stateDir);
  try {
    return await fn(db);
  } finally {
    db.close();
  }
}

/**
 * Execute statements inside an immediate SQLite transaction.
 */
export function runInTransaction(db, fn) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const res = fn();
    db.exec("COMMIT");
    return res;
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Ignore rollback errors if connection already rolled back.
    }
    throw err;
  }
}

/**
 * Persist a batch of normalized snapshots with a shared fetched_at_ms timestamp.
 */
export function saveSnapshots(db, snapshots, fetchedAtMs = Date.now()) {
  if (!Array.isArray(snapshots) || snapshots.length === 0) {
    return 0;
  }
  const stmt = db.prepare(`
    INSERT INTO quota_snapshots (
      fetched_at_ms, provider, pool_id, pool_label, account_label,
      source_tier, precision,
      rem_5h_pct, reset_5h_at_ms, win_5h_inactive,
      rem_7d_pct, reset_7d_at_ms,
      rem_30d_pct, reset_30d_at_ms,
      balance_amount, balance_currency,
      raw_status, error_message, extra_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const ts = Math.trunc(fetchedAtMs);
  return runInTransaction(db, () => {
    let count = 0;
    for (const raw of snapshots) {
      const s = normalizeSnapshot(raw);
      stmt.run(
        ts,
        s.provider,
        s.pool_id,
        s.pool_label,
        s.account_label,
        s.source_tier,
        s.precision,
        s.w5 ? s.w5.rem_pct : null,
        s.w5 ? s.w5.reset_at_ms : null,
        s.win_5h_inactive,
        s.w7 ? s.w7.rem_pct : null,
        s.w7 ? s.w7.reset_at_ms : null,
        s.w30 ? s.w30.rem_pct : null,
        s.w30 ? s.w30.reset_at_ms : null,
        s.balance_amount,
        s.balance_currency,
        s.raw_status,
        s.error_message,
        s.extra ? JSON.stringify(s.extra) : null
      );
      count++;
    }
    return count;
  });
}

/**
 * Hydrate a quota_snapshots table row back into the canonical snapshot shape.
 */
export function rowToSnapshot(row) {
  let extra = null;
  if (row.extra_json) {
    try {
      extra = JSON.parse(row.extra_json);
    } catch {
      extra = null;
    }
  }
  const w5 =
    row.rem_5h_pct !== null || row.win_5h_inactive === 1
      ? {
          rem_pct: row.win_5h_inactive === 1 ? 100 : row.rem_5h_pct,
          reset_at_ms: row.win_5h_inactive === 1 ? null : row.reset_5h_at_ms,
          window_mins: WINDOW_MINUTES.w5,
          inactive: row.win_5h_inactive === 1 ? 1 : 0,
        }
      : null;

  const w7 =
    row.rem_7d_pct !== null
      ? {
          rem_pct: row.rem_7d_pct,
          reset_at_ms: row.reset_7d_at_ms,
          window_mins: WINDOW_MINUTES.w7,
          inactive: 0,
        }
      : null;

  const w30 =
    row.rem_30d_pct !== null
      ? {
          rem_pct: row.rem_30d_pct,
          reset_at_ms: row.reset_30d_at_ms,
          window_mins: WINDOW_MINUTES.w30,
          inactive: 0,
        }
      : null;

  const normalized = normalizeSnapshot({
    provider: row.provider,
    pool_id: row.pool_id,
    pool_label: row.pool_label,
    account_label: row.account_label,
    source_tier: row.source_tier,
    precision: row.precision,
    w5,
    w7,
    w30,
    win_5h_inactive: row.win_5h_inactive,
    balance_amount: row.balance_amount,
    balance_currency: row.balance_currency,
    raw_status: row.raw_status,
    error_message: row.error_message,
    extra,
  });

  return {
    ...normalized,
    fetched_at_ms: row.fetched_at_ms,
  };
}

/**
 * Fetch the latest snapshot batch for every provider (or a single provider).
 */
export function getLatestSnapshots(db, { provider = null } = {}) {
  const rows = provider
    ? db
        .prepare(
          `
          SELECT s.*
          FROM quota_snapshots s
          INNER JOIN (
            SELECT provider, MAX(fetched_at_ms) AS max_ts
            FROM quota_snapshots
            WHERE provider = ?
            GROUP BY provider
          ) latest
          ON s.provider = latest.provider AND s.fetched_at_ms = latest.max_ts
          ORDER BY s.provider ASC, s.pool_id ASC, s.id ASC
        `
        )
        .all(String(provider).trim().toLowerCase())
    : db
        .prepare(
          `
          SELECT s.*
          FROM quota_snapshots s
          INNER JOIN (
            SELECT provider, MAX(fetched_at_ms) AS max_ts
            FROM quota_snapshots
            GROUP BY provider
          ) latest
          ON s.provider = latest.provider AND s.fetched_at_ms = latest.max_ts
          ORDER BY s.provider ASC, s.pool_id ASC, s.id ASC
        `
        )
        .all();

  return rows.map(rowToSnapshot);
}

/**
 * Read collector_state for a single provider.
 */
export function getCollectorState(db, provider) {
  return (
    db
      .prepare("SELECT * FROM collector_state WHERE provider = ?")
      .get(String(provider).trim().toLowerCase()) || null
  );
}

/**
 * Read all collector_state rows ordered by provider.
 */
export function getAllCollectorStates(db) {
  return db
    .prepare("SELECT * FROM collector_state ORDER BY provider ASC")
    .all();
}

/**
 * Upsert collector_state after a collection attempt.
 */
export function recordCollectorResult(
  db,
  {
    provider,
    status,
    error = null,
    nowMs = Date.now(),
    retryAtMs = 0,
    retryReason = null,
  }
) {
  const normProvider = String(provider).trim().toLowerCase();
  const ts = Math.trunc(nowMs);
  const existing = getCollectorState(db, normProvider);
  const cleanError = sanitizeErrorMessage(error);
  const cleanReason = sanitizeErrorMessage(retryReason, 80);

  const isSuccess = status === "ok" || status === "skipped";
  const lastSuccessAtMs =
    status === "ok" ? ts : (existing?.last_success_at_ms ?? null);
  const consecutiveFailures = isSuccess
    ? 0
    : (existing?.consecutive_failures ?? 0) + 1;
  const nextRetryAtMs = isSuccess
    ? 0
    : Math.max(0, Math.trunc(Number(retryAtMs) || 0));

  db.prepare(
    `
    INSERT INTO collector_state (
      provider, last_attempt_at_ms, last_success_at_ms, last_status,
      last_error, consecutive_failures, retry_at_ms, retry_reason, updated_at_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(provider) DO UPDATE SET
      last_attempt_at_ms = excluded.last_attempt_at_ms,
      last_success_at_ms = excluded.last_success_at_ms,
      last_status = excluded.last_status,
      last_error = excluded.last_error,
      consecutive_failures = excluded.consecutive_failures,
      retry_at_ms = excluded.retry_at_ms,
      retry_reason = excluded.retry_reason,
      updated_at_ms = excluded.updated_at_ms
  `
  ).run(
    normProvider,
    ts,
    lastSuccessAtMs,
    status,
    cleanError,
    consecutiveFailures,
    nextRetryAtMs,
    isSuccess ? null : cleanReason,
    ts
  );

  return getCollectorState(db, normProvider);
}

/**
 * Sum estimated USD spend for the current UTC month for a provider.
 */
export function getMonthlySpendUsd(db, provider, nowMs = Date.now()) {
  const normProvider = String(provider).trim().toLowerCase();
  const d = new Date(nowMs);
  const monthStartMs = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1, 0, 0, 0, 0);
  const row = db
    .prepare(
      `
      SELECT COALESCE(SUM(estimated_usd), 0) AS total_usd
      FROM session_telemetry
      WHERE timestamp_ms >= ?
        AND (provider = ? OR pool_id LIKE ?)
    `
    )
    .get(monthStartMs, normProvider, `${normProvider}:%`);

  const val = Number(row?.total_usd ?? 0);
  return Number.isFinite(val) ? val : 0;
}

/**
 * Look up a file's incremental scan cursor.
 */
export function getLogCursor(db, filePath) {
  return (
    db
      .prepare("SELECT * FROM log_cursors WHERE file_path = ?")
      .get(filePath) || null
  );
}

/**
 * Upsert a file's incremental scan cursor.
 */
export function upsertLogCursor(
  db,
  {
    file_path,
    source,
    mtime_ms,
    file_size,
    byte_offset,
    state_json = null,
    updated_at_ms = Date.now(),
  }
) {
  db.prepare(
    `
    INSERT INTO log_cursors (
      file_path, source, mtime_ms, file_size, byte_offset, state_json, updated_at_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(file_path) DO UPDATE SET
      source = excluded.source,
      mtime_ms = excluded.mtime_ms,
      file_size = excluded.file_size,
      byte_offset = excluded.byte_offset,
      state_json = excluded.state_json,
      updated_at_ms = excluded.updated_at_ms
  `
  ).run(
    file_path,
    source,
    Math.trunc(mtime_ms),
    Math.trunc(file_size),
    Math.trunc(byte_offset),
    state_json,
    Math.trunc(updated_at_ms)
  );
}

/**
 * Remove previously ingested telemetry rows for a rotated/truncated file.
 */
export function deleteTelemetryForFile(db, fileHash) {
  const res = db
    .prepare("DELETE FROM session_telemetry WHERE file_hash = ?")
    .run(fileHash);
  return Number(res?.changes ?? 0);
}

/**
 * Insert deduplicated numeric telemetry rows inside a single transaction.
 */
export function insertTelemetryRows(db, rows) {
  if (!Array.isArray(rows) || rows.length === 0) {
    return 0;
  }
  const stmt = db.prepare(`
    INSERT OR IGNORE INTO session_telemetry (
      source, file_hash, line_offset, timestamp_ms,
      provider, model, pool_id, turns,
      input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, estimated_usd
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  return runInTransaction(db, () => {
    let added = 0;
    for (const r of rows) {
      const res = stmt.run(
        String(r.source),
        String(r.file_hash),
        Math.trunc(r.line_offset),
        Math.trunc(r.timestamp_ms),
        String(r.provider),
        String(r.model),
        String(r.pool_id),
        Math.max(1, Math.trunc(r.turns ?? 1)),
        Math.max(0, Math.trunc(r.input_tokens ?? 0)),
        Math.max(0, Math.trunc(r.output_tokens ?? 0)),
        Math.max(0, Math.trunc(r.cache_read_tokens ?? 0)),
        Math.max(0, Math.trunc(r.cache_write_tokens ?? 0)),
        Number.isFinite(r.estimated_usd) ? Math.max(0, r.estimated_usd) : 0
      );
      added += Number(res?.changes ?? 0);
    }
    return added;
  });
}

/**
 * Count total stored telemetry rows.
 */
export function countTelemetryRows(db) {
  const row = db
    .prepare("SELECT COUNT(*) AS cnt FROM session_telemetry")
    .get();
  return Number(row?.cnt ?? 0);
}

/**
 * Safely read optional monthly budget configuration from $QUOTA_STATE/config.json.
 */
export function readQuotaConfig(stateDir = defaultQuotaStateDir()) {
  const defaults = {
    monthly_budget_usd: DEFAULT_MONTHLY_BUDGET_USD,
    providers: {},
  };
  const configPath = path.join(path.resolve(stateDir), "config.json");
  if (!assertSafeRegularPath(configPath, "quota config.json")) {
    return defaults;
  }
  const st = fs.statSync(configPath);
  if (st.size > MAX_CONFIG_BYTES) {
    throw new Error(`quota config.json exceeds ${MAX_CONFIG_BYTES} bytes`);
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
  } catch (err) {
    throw new Error(`Invalid quota config.json: ${err.message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Invalid quota config.json: root must be an object");
  }

  const budget =
    typeof parsed.monthly_budget_usd === "number" &&
    Number.isFinite(parsed.monthly_budget_usd) &&
    parsed.monthly_budget_usd > 0
      ? parsed.monthly_budget_usd
      : DEFAULT_MONTHLY_BUDGET_USD;

  const providers = {};
  if (
    parsed.providers &&
    typeof parsed.providers === "object" &&
    !Array.isArray(parsed.providers)
  ) {
    for (const [key, val] of Object.entries(parsed.providers)) {
      if (!val || typeof val !== "object" || Array.isArray(val)) continue;
      const cap =
        typeof val.monthly_budget_usd === "number" &&
        Number.isFinite(val.monthly_budget_usd) &&
        val.monthly_budget_usd > 0
          ? val.monthly_budget_usd
          : null;
      if (cap !== null) {
        providers[key.trim().toLowerCase()] = { monthly_budget_usd: cap };
      }
    }
  }

  return {
    monthly_budget_usd: budget,
    providers,
  };
}

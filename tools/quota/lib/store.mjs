// SQLite WAL ledger, schema v3 migration, exhaustion latches, task run tracking, log cursors, and safe config helpers.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  WINDOW_MINUTES,
  normalizeSnapshot,
  sanitizeErrorMessage,
} from "./normalize.mjs";

export const SCHEMA_VERSION = "3";

export const VALID_LATCH_WINDOWS = Object.freeze(["w5", "w7", "w30"]);
export const VALID_LATCH_REASON_CODES = Object.freeze([
  "monthly_quota_exhausted",
  "weekly_quota_exhausted",
  "window_5h_exhausted",
  "insufficient_quota",
  "usage_limited_run",
]);
export const VALID_LATCH_SOURCES = Object.freeze([
  "session_log",
  "task_run",
  "manual",
]);
export const LATCH_DEFAULT_TTL_MS = Object.freeze({
  w5: 5 * 3_600_000,
  w7: 7 * 86_400_000,
  w30: 31 * 86_400_000,
});

const DEFAULT_MONTHLY_BUDGET_USD = 30;
const MAX_MONTHLY_BUDGET_USD = 100_000;
const DEFAULT_CACHE_TTL_MS = 60_000;
const MIN_CACHE_TTL_MS = 1_000;
const MAX_CACHE_TTL_MS = 3_600_000;
const MAX_CONFIG_BYTES = 64 * 1024;
const MS_PER_DAY = 86_400_000;

export const ALLOWED_CONFIG_PROVIDERS = Object.freeze([
  "antigravity",
  "claude",
  "codex",
  "copilot",
  "deepseek",
  "kimi",
  "openrouter",
]);

export const CANONICAL_PROVIDER_SET = new Set(ALLOWED_CONFIG_PROVIDERS);

export const CANONICAL_POOL_IDS = Object.freeze([
  "antigravity:gemini",
  "antigravity:claude_gpt",
  "antigravity:default",
  "claude:default",
  "codex:default",
  "copilot:premium",
  "deepseek:api",
  "kimi:default",
  "openrouter:api",
]);

export const CANONICAL_POOL_ID_SET = new Set(CANONICAL_POOL_IDS);

const DEFAULT_POOL_BY_PROVIDER = Object.freeze({
  antigravity: "antigravity:gemini",
  claude: "claude:default",
  codex: "codex:default",
  copilot: "copilot:premium",
  deepseek: "deepseek:api",
  kimi: "kimi:default",
  openrouter: "openrouter:api",
});

const PROVIDER_ALIAS_MAP = new Map([
  ["antigravity", "antigravity"],
  ["gemini", "antigravity"],
  ["google", "antigravity"],
  ["google-gemini", "antigravity"],
  ["google-antigravity", "antigravity"],
  ["agy", "antigravity"],
  ["claude", "claude"],
  ["anthropic", "claude"],
  ["claude-code", "claude"],
  ["codex", "codex"],
  ["openai", "codex"],
  ["openai-codex", "codex"],
  ["kimi", "kimi"],
  ["kimi-coding", "kimi"],
  ["kimi-code", "kimi"],
  ["moonshot", "kimi"],
  ["moonshotai", "kimi"],
  ["copilot", "copilot"],
  ["github-copilot", "copilot"],
  ["gh-copilot", "copilot"],
  ["deepseek", "deepseek"],
  ["openrouter", "openrouter"],
]);

const ALLOWED_TELEMETRY_SOURCES = new Set(["pi", "codex", "claude", "unknown"]);
// oxlint-disable-next-line no-control-regex -- intentional ASCII control-char rejection
const MODEL_FORBIDDEN_CHAR_RE = /[\s@:?#&=\\\x00-\x1f\x7f]/;
const CLAUDE_MODEL_RE =
  /^(?:anthropic\/)?(claude-(?:opus|sonnet|haiku)(?:-\d{1,2}(?:[.-]\d{1,2})?)?)(?:-\d{8})?$/;
const CLAUDE_REV_MODEL_RE =
  /^(?:anthropic\/)?claude-(\d{1,2})[.-](\d{1,2})-(opus|sonnet|haiku)(?:-\d{8})?$/;
const OPENAI_GPT_MODEL_RE =
  /^(?:openai\/)?(gpt-\d{1,2}(?:\.\d{1,2})?o?(?:-(?:codex|mini|nano|turbo|pro|chat|max)){0,2})$/;
const OPENAI_O_SERIES_RE =
  /^(?:openai\/)?(o[134](?:-(?:mini|pro|high))?)$/;
const OPENAI_CODEX_MODEL_RE =
  /^(?:openai\/)?(codex(?:-(?:mini|max|latest)){0,2})$/;
const GEMINI_MODEL_RE =
  /^(?:(?:google|antigravity)\/)?(gemini-\d{1,2}(?:\.\d{1,2})?-(?:pro|flash|ultra)(?:-(?:lite|preview|thinking|exp)){0,2})$/;
const KIMI_FOR_CODING_RE =
  /^(?:(?:kimi|kimi-coding|moonshot)\/)?(kimi-for-coding)$/;
const KIMI_K_SERIES_RE =
  /^(?:(?:kimi|kimi-coding|moonshot)\/)?((?:kimi-)?k[23](?:\.\d{1,2})?(?:-(?:turbo|thinking|preview|instruct|coding)){0,2})$/;
const KIMI_MOONSHOT_RE =
  /^(?:(?:kimi|kimi-coding|moonshot)\/)?(moonshot-v\d{1,2}-(?:8k|32k|128k))$/;
const DEEPSEEK_MODEL_RE =
  /^(?:deepseek\/)?(deepseek-(?:chat|reasoner|coder|r1|v\d{1,2}(?:\.\d{1,2})?)(?:-(?:lite|distill|exp))?)$/;
const COPILOT_MODEL_RE =
  /^(?:copilot\/)?(copilot-(?:premium|standard|fast|default))$/;
const OPENROUTER_MODEL_RE = /^openrouter\/(auto|auto-fast|free)$/;

export const OVERFLOW_API_PROVIDERS = Object.freeze([
  "deepseek",
  "openrouter",
]);

export const ALLOWED_PREFERRED_AGENTS = Object.freeze([
  "antigravity",
  "codex",
  "copilot",
  "claude",
  "deepseek",
  "kimi",
  "openrouter",
  "antigravity:gemini",
  "antigravity:claude_gpt",
  "codex:default",
  "copilot:premium",
  "claude:default",
  "kimi:default",
  "deepseek:api",
  "openrouter:api",
  "agy",
  "gemini",
  "claude-gpt",
  "claude_gpt",
  "openai",
  "github-copilot",
  "gh",
  "kimi-coding",
  "moonshot",
]);

const TASK_RUNS_PHASE2_COLUMNS = Object.freeze([
  { name: "effort", ddl: "TEXT" },
  { name: "caller", ddl: "TEXT" },
  { name: "total_tokens", ddl: "INTEGER" },
  { name: "pre_rem_30d_pct", ddl: "REAL" },
  { name: "post_rem_30d_pct", ddl: "REAL" },
  { name: "delta_30d_pct", ddl: "REAL" },
  { name: "pre_reset_5h_at_ms", ddl: "INTEGER" },
  { name: "post_reset_5h_at_ms", ddl: "INTEGER" },
  { name: "pre_reset_7d_at_ms", ddl: "INTEGER" },
  { name: "post_reset_7d_at_ms", ddl: "INTEGER" },
  { name: "pre_reset_30d_at_ms", ddl: "INTEGER" },
  { name: "post_reset_30d_at_ms", ddl: "INTEGER" },
  { name: "window_crossed", ddl: "INTEGER NOT NULL DEFAULT 0" },
]);

const SECRET_KEY_RE =
  /(?:^|[._-])(api[_-]?key|key|token|secret|password|passwd|credential|auth)(?:$|[._-])/i;

const SECRET_VALUE_PATTERNS = [
  /\bsk-[A-Za-z0-9._-]{8,}/,
  /\bgh[pousr]_[A-Za-z0-9_]+/,
  /\bgithub_pat_[A-Za-z0-9_]+/,
  /\bglpat-[A-Za-z0-9_-]+/,
  /Bearer\s+\S+/i,
  /x-access-token:[^\s]+/i,
  /oauth2:[^\s@]+/i,
  // oxlint-disable-next-line no-control-regex -- intentional ASCII control-char rejection
  /[\x00-\x1f\x7f]/,
];

function usageError(message) {
  const err = new Error(message);
  err.isUsageError = true;
  return err;
}

/**
 * Normalize a latch window identifier (`5h|7d|30d|w5|w7|w30`) to canonical `w5|w7|w30`.
 */
export function normalizeLatchWindowKind(raw) {
  if (typeof raw !== "string") {
    throw usageError(
      `Invalid latch window '${raw}'. Expected one of: 5h, 7d, 30d, w5, w7, w30`
    );
  }
  const norm = raw.trim().toLowerCase();
  if (norm === "5h" || norm === "w5") return "w5";
  if (norm === "7d" || norm === "w7") return "w7";
  if (norm === "30d" || norm === "w30") return "w30";
  throw usageError(
    `Invalid latch window '${raw}'. Expected one of: 5h, 7d, 30d, w5, w7, w30`
  );
}

/**
 * Compute the effective expiry timestamp for an exhaustion latch.
 * Uses explicit `reset_at_ms` when present, otherwise anchors fallback TTL to `first_latched_at_ms`.
 */
export function computeEffectiveLatchResetMs(latch) {
  if (!latch || typeof latch !== "object") return null;
  if (
    typeof latch.reset_at_ms === "number" &&
    Number.isFinite(latch.reset_at_ms) &&
    latch.reset_at_ms > 0
  ) {
    return Math.trunc(latch.reset_at_ms);
  }
  const ttlMs = LATCH_DEFAULT_TTL_MS[latch.window_kind];
  if (!ttlMs) return null;
  const anchor =
    typeof latch.first_latched_at_ms === "number" &&
    Number.isFinite(latch.first_latched_at_ms) &&
    latch.first_latched_at_ms > 0
      ? Math.trunc(latch.first_latched_at_ms)
      : typeof latch.latched_at_ms === "number" &&
          Number.isFinite(latch.latched_at_ms) &&
          latch.latched_at_ms > 0
        ? Math.trunc(latch.latched_at_ms)
        : 0;
  return anchor > 0 ? anchor + ttlMs : null;
}

/**
 * Return a strictly static human-readable reason string for an allowlisted exhaustion latch.
 */
export function formatLatchStaticReason(latch) {
  const code = latch?.reason_code;
  const wk = latch?.window_kind;
  switch (code) {
    case "monthly_quota_exhausted":
      return "monthly quota exhausted (latched)";
    case "weekly_quota_exhausted":
      return "weekly quota exhausted (latched)";
    case "window_5h_exhausted":
      return "5h quota exhausted (latched)";
    case "insufficient_quota":
      return "insufficient quota (latched)";
    case "usage_limited_run":
      if (wk === "w7") return "weekly quota exhausted (latched)";
      if (wk === "w5") return "5h quota exhausted (latched)";
      return "monthly quota exhausted (latched)";
    default:
      if (wk === "w7") return "weekly quota exhausted (latched)";
      if (wk === "w5") return "5h quota exhausted (latched)";
      if (wk === "w30") return "monthly quota exhausted (latched)";
      return "quota exhausted (latched)";
  }
}

export function canonicalizeTelemetrySource(rawSource) {
  if (typeof rawSource !== "string") return "unknown";
  const norm = rawSource.trim().toLowerCase();
  return ALLOWED_TELEMETRY_SOURCES.has(norm) ? norm : "unknown";
}

export function canonicalizeTelemetryProvider(rawProvider) {
  if (typeof rawProvider !== "string") return "unknown";
  const norm = rawProvider.trim().toLowerCase();
  if (!norm) return "unknown";
  return PROVIDER_ALIAS_MAP.get(norm) || "unknown";
}

export function canonicalizeTelemetryPoolId(rawPoolId, canonicalProvider = "unknown") {
  const prov = CANONICAL_PROVIDER_SET.has(canonicalProvider)
    ? canonicalProvider
    : canonicalizeTelemetryProvider(canonicalProvider);
  if (typeof rawPoolId === "string") {
    const clean = rawPoolId.trim().toLowerCase();
    if (CANONICAL_POOL_ID_SET.has(clean)) {
      if (prov === "unknown" || clean.startsWith(`${prov}:`)) {
        return clean;
      }
    }
  }
  return DEFAULT_POOL_BY_PROVIDER[prov] || "unknown:default";
}

export function canonicalizeTelemetryModel(rawModel) {
  if (typeof rawModel !== "string") return "unknown";
  const trimmed = rawModel.trim().toLowerCase();
  if (!trimmed || trimmed.length > 64 || MODEL_FORBIDDEN_CHAR_RE.test(trimmed)) {
    return "unknown";
  }

  let match = trimmed.match(OPENROUTER_MODEL_RE);
  if (match) return `openrouter/${match[1]}`;

  const candidate = trimmed.startsWith("openrouter/")
    ? trimmed.slice("openrouter/".length)
    : trimmed;
  if (!candidate) return "unknown";

  if ((match = candidate.match(CLAUDE_MODEL_RE))) return match[1];
  if ((match = candidate.match(CLAUDE_REV_MODEL_RE))) {
    return `claude-${match[1]}-${match[2]}-${match[3]}`;
  }
  if ((match = candidate.match(OPENAI_GPT_MODEL_RE))) return match[1];
  if ((match = candidate.match(OPENAI_O_SERIES_RE))) return match[1];
  if ((match = candidate.match(OPENAI_CODEX_MODEL_RE))) return match[1];
  if ((match = candidate.match(GEMINI_MODEL_RE))) return match[1];
  if ((match = candidate.match(KIMI_FOR_CODING_RE))) return match[1];
  if ((match = candidate.match(KIMI_K_SERIES_RE))) return match[1];
  if ((match = candidate.match(KIMI_MOONSHOT_RE))) return match[1];
  if ((match = candidate.match(DEEPSEEK_MODEL_RE))) return match[1];
  if ((match = candidate.match(COPILOT_MODEL_RE))) return match[1];

  return "unknown";
}

export function isValidLatchPoolId(poolId) {
  return (
    typeof poolId === "string" &&
    CANONICAL_POOL_ID_SET.has(poolId.trim().toLowerCase())
  );
}

function validateLatchPoolId(poolId) {
  if (typeof poolId !== "string") {
    throw usageError("pool_id must be a string in canonical '<provider>:<pool>' format");
  }
  const clean = poolId.trim().toLowerCase();
  if (!CANONICAL_POOL_ID_SET.has(clean)) {
    throw usageError(
      `Invalid pool_id: expected one of ${CANONICAL_POOL_IDS.join(", ")}`
    );
  }
  return clean;
}

function validateLatchProvider(provider, cleanPoolId) {
  const derived = cleanPoolId.split(":")[0];
  if (!CANONICAL_PROVIDER_SET.has(derived)) {
    throw usageError("Invalid latch pool provider");
  }
  if (
    provider !== null &&
    provider !== undefined &&
    String(provider).trim() !== ""
  ) {
    const mapped = canonicalizeTelemetryProvider(String(provider));
    if (mapped !== derived) {
      throw usageError(
        `Invalid latch provider for pool '${cleanPoolId}': expected '${derived}'`
      );
    }
  }
  return derived;
}

function validateLatchReasonCode(reasonCode) {
  if (typeof reasonCode !== "string") {
    throw usageError(
      `Invalid reason_code. Expected one of: ${VALID_LATCH_REASON_CODES.join(", ")}`
    );
  }
  const clean = reasonCode.trim();
  if (!VALID_LATCH_REASON_CODES.includes(clean)) {
    throw usageError(
      `Invalid reason_code '${clean.slice(0, 48)}'. Expected one of: ${VALID_LATCH_REASON_CODES.join(", ")}`
    );
  }
  return clean;
}

function validateLatchSource(source) {
  if (typeof source !== "string") {
    throw usageError(
      `Invalid latch source. Expected one of: ${VALID_LATCH_SOURCES.join(", ")}`
    );
  }
  const clean = source.trim();
  if (!VALID_LATCH_SOURCES.includes(clean)) {
    throw usageError(
      `Invalid latch source '${clean.slice(0, 32)}'. Expected one of: ${VALID_LATCH_SOURCES.join(", ")}`
    );
  }
  return clean;
}

function validatePositiveEpochMs(value, label) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw usageError(`${label} must be a finite positive epoch millisecond value`);
  }
  return Math.trunc(value);
}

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
      effort TEXT,
      caller TEXT,
      started_at_ms INTEGER NOT NULL,
      finished_at_ms INTEGER,
      total_tokens INTEGER,
      pre_rem_5h_pct REAL,
      post_rem_5h_pct REAL,
      pre_rem_7d_pct REAL,
      post_rem_7d_pct REAL,
      pre_rem_30d_pct REAL,
      post_rem_30d_pct REAL,
      delta_5h_pct REAL,
      delta_7d_pct REAL,
      delta_30d_pct REAL,
      pre_reset_5h_at_ms INTEGER,
      post_reset_5h_at_ms INTEGER,
      pre_reset_7d_at_ms INTEGER,
      post_reset_7d_at_ms INTEGER,
      pre_reset_30d_at_ms INTEGER,
      post_reset_30d_at_ms INTEGER,
      window_crossed INTEGER NOT NULL DEFAULT 0,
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

    CREATE TABLE IF NOT EXISTS pool_latches (
      pool_id TEXT NOT NULL,
      window_kind TEXT NOT NULL,
      provider TEXT NOT NULL,
      reason_code TEXT NOT NULL,
      source TEXT NOT NULL,
      first_latched_at_ms INTEGER NOT NULL,
      latched_at_ms INTEGER NOT NULL,
      reset_at_ms INTEGER,
      updated_at_ms INTEGER NOT NULL,
      PRIMARY KEY (pool_id, window_kind)
    );

    CREATE INDEX IF NOT EXISTS idx_pool_latches_provider
      ON pool_latches (provider, window_kind);

    CREATE TABLE IF NOT EXISTS pool_activity (
      pool_id TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      last_success_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL
    );
  `);

  // Backward-compatible schema migration for Phase 1 task_runs databases.
  const existingCols = new Set(
    db
      .prepare("PRAGMA table_info(task_runs)")
      .all()
      .map((col) => col.name)
  );
  for (const col of TASK_RUNS_PHASE2_COLUMNS) {
    if (!existingCols.has(col.name)) {
      db.exec(`ALTER TABLE task_runs ADD COLUMN ${col.name} ${col.ddl}`);
    }
  }

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_task_runs_calib
      ON task_runs (pool_id, size_class, finished_at_ms DESC);

    CREATE INDEX IF NOT EXISTS idx_task_runs_started
      ON task_runs (started_at_ms DESC);
  `);

  const prevVersionRow = db
    .prepare("SELECT value FROM quota_meta WHERE key = 'schema_version'")
    .get();
  const prevNum = prevVersionRow ? Number(prevVersionRow.value) : null;
  const isUpgradeToV3 =
    prevVersionRow !== undefined && (!Number.isFinite(prevNum) || prevNum < 3);

  if (isUpgradeToV3) {
    try {
      db.exec("PRAGMA secure_delete = ON;");
    } catch {
      // Ignore if PRAGMA is unsupported.
    }
  }

  let upgradedTelemetryRows = 0;
  runInTransaction(db, () => {
    if (isUpgradeToV3) {
      // One-time cursor reset when upgrading from schema < 3 so existing session
      // transcripts are re-scanned for exhaustion latches and activity recovery.
      db.exec("DELETE FROM log_cursors");

      // Canonicalize historical session_telemetry labels in-place (preserving ids,
      // tokens, hashes, offsets, timestamps, and UNIQUE deduplication) so orphan rows
      // without on-disk JSONL files are sanitized cleanly during v2 -> v3 upgrade.
      const historicalRows = db
        .prepare("SELECT id, source, provider, model, pool_id FROM session_telemetry")
        .all();
      const updateStmt = db.prepare(`
        UPDATE session_telemetry
        SET source = ?, provider = ?, model = ?, pool_id = ?
        WHERE id = ?
      `);
      for (const row of historicalRows) {
        const cleanSource = canonicalizeTelemetrySource(row.source);
        const cleanProvider = canonicalizeTelemetryProvider(row.provider);
        const cleanModel = canonicalizeTelemetryModel(row.model);
        const cleanPoolId = canonicalizeTelemetryPoolId(row.pool_id, cleanProvider);
        if (
          cleanSource !== row.source ||
          cleanProvider !== row.provider ||
          cleanModel !== row.model ||
          cleanPoolId !== row.pool_id
        ) {
          updateStmt.run(cleanSource, cleanProvider, cleanModel, cleanPoolId, row.id);
          upgradedTelemetryRows++;
        }
      }
    }
    db.prepare(
      `
      INSERT INTO quota_meta (key, value) VALUES ('schema_version', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `
    ).run(SCHEMA_VERSION);
  });

  if (isUpgradeToV3 || upgradedTelemetryRows > 0) {
    try {
      db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      db.exec("VACUUM;");
      db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } catch {
      // Best-effort compaction if another connection holds a lock.
    }
  }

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

const TX_DEPTH = new WeakMap();

/**
 * Execute statements inside an immediate SQLite transaction (re-entrant via SAVEPOINT).
 */
export function runInTransaction(db, fn) {
  const depth = TX_DEPTH.get(db) || 0;
  if (depth === 0) {
    db.exec("BEGIN IMMEDIATE");
    TX_DEPTH.set(db, 1);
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
    } finally {
      TX_DEPTH.delete(db);
    }
  }

  const spName = `quota_sp_${depth}`;
  db.exec(`SAVEPOINT ${spName}`);
  TX_DEPTH.set(db, depth + 1);
  try {
    const res = fn();
    db.exec(`RELEASE SAVEPOINT ${spName}`);
    return res;
  } catch (err) {
    try {
      db.exec(`ROLLBACK TO SAVEPOINT ${spName}`);
      db.exec(`RELEASE SAVEPOINT ${spName}`);
    } catch {
      // Ignore savepoint rollback errors if outer transaction aborted.
    }
    throw err;
  } finally {
    TX_DEPTH.set(db, depth);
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

  const fallbackTs = Math.trunc(fetchedAtMs);
  return runInTransaction(db, () => {
    let count = 0;
    for (const raw of snapshots) {
      const s = normalizeSnapshot(raw);
      const rowTs =
        typeof s.captured_at_ms === "number" &&
        Number.isFinite(s.captured_at_ms) &&
        s.captured_at_ms > 0
          ? Math.trunc(s.captured_at_ms)
          : fallbackTs;
      stmt.run(
        rowTs,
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

  const capturedAtMs =
    typeof extra?.observed_at_ms === "number" &&
    Number.isFinite(extra.observed_at_ms) &&
    extra.observed_at_ms > 0
      ? Math.trunc(extra.observed_at_ms)
      : row.fetched_at_ms;

  return {
    ...normalized,
    captured_at_ms: capturedAtMs,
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
            SELECT q.provider, q.pool_id, MAX(q.id) AS max_id
            FROM quota_snapshots q
            INNER JOIN (
              SELECT provider, MAX(fetched_at_ms) AS max_ts
              FROM quota_snapshots
              WHERE provider = ?
              GROUP BY provider
            ) t ON q.provider = t.provider AND q.fetched_at_ms = t.max_ts
            GROUP BY q.provider, q.pool_id
          ) latest
          ON s.id = latest.max_id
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
            SELECT q.provider, q.pool_id, MAX(q.id) AS max_id
            FROM quota_snapshots q
            INNER JOIN (
              SELECT provider, MAX(fetched_at_ms) AS max_ts
              FROM quota_snapshots
              GROUP BY provider
            ) t ON q.provider = t.provider AND q.fetched_at_ms = t.max_ts
            GROUP BY q.provider, q.pool_id
          ) latest
          ON s.id = latest.max_id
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

  const normalizedRetryAtMs = Math.max(0, Math.trunc(Number(retryAtMs) || 0));
  const isNonFailure =
    status === "ok" ||
    status === "skipped" ||
    (status === "unavailable" && normalizedRetryAtMs === 0);
  const lastSuccessAtMs =
    status === "ok" ? ts : (existing?.last_success_at_ms ?? null);
  const consecutiveFailures = isNonFailure
    ? 0
    : (existing?.consecutive_failures ?? 0) + 1;
  const nextRetryAtMs = isNonFailure ? 0 : normalizedRetryAtMs;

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
    isNonFailure ? null : cleanReason,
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
      const cleanSource = canonicalizeTelemetrySource(r?.source);
      const cleanProvider = canonicalizeTelemetryProvider(r?.provider);
      const cleanModel = canonicalizeTelemetryModel(r?.model);
      const cleanPoolId = canonicalizeTelemetryPoolId(r?.pool_id, cleanProvider);
      const res = stmt.run(
        cleanSource,
        String(r.file_hash),
        Math.trunc(r.line_offset),
        Math.trunc(r.timestamp_ms),
        cleanProvider,
        cleanModel,
        cleanPoolId,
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

function parsePositiveBudget(value, label) {
  if (typeof value !== "number" && typeof value !== "string") {
    throw usageError(
      `Invalid ${label}: expected positive number <= ${MAX_MONTHLY_BUDGET_USD}`
    );
  }
  const text = typeof value === "string" ? value.trim() : null;
  if (text !== null && text === "") {
    throw usageError(
      `Invalid ${label}: expected positive number <= ${MAX_MONTHLY_BUDGET_USD}`
    );
  }
  const num = typeof value === "number" ? value : Number(text);
  if (!Number.isFinite(num) || num <= 0 || num > MAX_MONTHLY_BUDGET_USD) {
    throw usageError(
      `Invalid ${label}: expected positive number <= ${MAX_MONTHLY_BUDGET_USD}`
    );
  }
  return Math.round(num * 10000) / 10000;
}

function parseBooleanValue(value, label) {
  if (typeof value === "boolean") return value;
  if (typeof value !== "string") {
    throw usageError(`Invalid ${label}: expected boolean (true|false)`);
  }
  const text = value.trim().toLowerCase();
  if (text === "true" || text === "1") return true;
  if (text === "false" || text === "0") return false;
  throw usageError(`Invalid ${label}: expected boolean (true|false)`);
}

function parseOverflowProvidersValue(value) {
  const rawList = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : null;
  if (rawList === null) {
    throw usageError(
      `Invalid overflow_api.providers: expected comma-separated list or array of: ${OVERFLOW_API_PROVIDERS.join(", ")}`
    );
  }
  const out = [];
  const seen = new Set();
  for (const item of rawList) {
    if (typeof item !== "string") {
      throw usageError(
        `Invalid overflow_api.providers entry. Expected subset of: ${OVERFLOW_API_PROVIDERS.join(", ")}`
      );
    }
    const norm = item.trim().toLowerCase();
    if (!OVERFLOW_API_PROVIDERS.includes(norm)) {
      throw usageError(
        `Invalid overflow_api.providers entry. Expected subset of: ${OVERFLOW_API_PROVIDERS.join(", ")}`
      );
    }
    if (!seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return out;
}

function assertSafeConfigString(value, label) {
  if (typeof value !== "string") return;
  for (const pat of SECRET_VALUE_PATTERNS) {
    if (pat.test(value)) {
      throw usageError(
        `Refusing to store secret-like or control-character value in ${label}`
      );
    }
  }
}

function normalizeQuotaConfig(parsed) {
  const budget =
    typeof parsed?.monthly_budget_usd === "number" &&
    Number.isFinite(parsed.monthly_budget_usd) &&
    parsed.monthly_budget_usd > 0 &&
    parsed.monthly_budget_usd <= MAX_MONTHLY_BUDGET_USD
      ? Math.round(parsed.monthly_budget_usd * 10000) / 10000
      : DEFAULT_MONTHLY_BUDGET_USD;

  const rawOverflow =
    parsed?.overflow_api &&
    typeof parsed.overflow_api === "object" &&
    !Array.isArray(parsed.overflow_api)
      ? parsed.overflow_api
      : {};

  let overflowProviders = [...OVERFLOW_API_PROVIDERS];
  if (Array.isArray(rawOverflow.providers)) {
    const filtered = [];
    const seen = new Set();
    for (const item of rawOverflow.providers) {
      const norm = String(item ?? "").trim().toLowerCase();
      if (OVERFLOW_API_PROVIDERS.includes(norm) && !seen.has(norm)) {
        seen.add(norm);
        filtered.push(norm);
      }
    }
    overflowProviders = filtered;
  }

  const overflowBudget =
    typeof rawOverflow.monthly_budget_usd === "number" &&
    Number.isFinite(rawOverflow.monthly_budget_usd) &&
    rawOverflow.monthly_budget_usd > 0 &&
    rawOverflow.monthly_budget_usd <= MAX_MONTHLY_BUDGET_USD
      ? Math.round(rawOverflow.monthly_budget_usd * 10000) / 10000
      : null;

  let preferredAgent = null;
  if (typeof parsed?.preferred_agent === "string") {
    const candidate = parsed.preferred_agent.trim().toLowerCase();
    if (ALLOWED_PREFERRED_AGENTS.includes(candidate)) {
      preferredAgent = candidate;
    }
  }

  const cacheTtlMs =
    typeof parsed?.cache_ttl_ms === "number" &&
    Number.isInteger(parsed.cache_ttl_ms) &&
    parsed.cache_ttl_ms >= MIN_CACHE_TTL_MS &&
    parsed.cache_ttl_ms <= MAX_CACHE_TTL_MS
      ? parsed.cache_ttl_ms
      : DEFAULT_CACHE_TTL_MS;

  const providers = {};
  if (
    parsed?.providers &&
    typeof parsed.providers === "object" &&
    !Array.isArray(parsed.providers)
  ) {
    for (const [key, val] of Object.entries(parsed.providers)) {
      if (!val || typeof val !== "object" || Array.isArray(val)) continue;
      const normProvider = key.trim().toLowerCase();
      if (!ALLOWED_CONFIG_PROVIDERS.includes(normProvider)) continue;
      const entry = {};
      if (
        typeof val.monthly_budget_usd === "number" &&
        Number.isFinite(val.monthly_budget_usd) &&
        val.monthly_budget_usd > 0 &&
        val.monthly_budget_usd <= MAX_MONTHLY_BUDGET_USD
      ) {
        entry.monthly_budget_usd = Math.round(val.monthly_budget_usd * 10000) / 10000;
      }
      if (
        OVERFLOW_API_PROVIDERS.includes(normProvider) &&
        typeof val.overflow_enabled === "boolean"
      ) {
        entry.overflow_enabled = val.overflow_enabled;
      }
      if (Object.keys(entry).length > 0) {
        providers[normProvider] = entry;
      }
    }
  }

  return {
    monthly_budget_usd: budget,
    overflow_api: {
      enabled: rawOverflow.enabled === true,
      providers: overflowProviders,
      monthly_budget_usd: overflowBudget,
    },
    default_allow_degrade: parsed?.default_allow_degrade === true,
    enable_claude_oauth_probe: parsed?.enable_claude_oauth_probe === true,
    preferred_agent: preferredAgent,
    cache_ttl_ms: cacheTtlMs,
    providers,
  };
}

/**
 * Return default quota configuration without touching the filesystem.
 */
export function defaultQuotaConfig() {
  return normalizeQuotaConfig({});
}

/**
 * Safely read quota configuration from $QUOTA_STATE/config.json (allowlisted fields only).
 */
export function readQuotaConfig(stateDir = defaultQuotaStateDir()) {
  const defaults = defaultQuotaConfig();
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
  } catch {
    throw new Error("Invalid quota config.json: malformed JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Invalid quota config.json: root must be an object");
  }
  return normalizeQuotaConfig(parsed);
}

/**
 * Resolve the single unified effective monthly budget cap in USD for a provider.
 * Priority: per-provider override > overflow_api override (for overflow providers) > global > default.
 */
export function resolveEffectiveMonthlyCapUsd(
  config,
  provider,
  defaultCapUsd = DEFAULT_MONTHLY_BUDGET_USD
) {
  const normProvider = String(provider || "").trim().toLowerCase();
  const providerCap = config?.providers?.[normProvider]?.monthly_budget_usd;
  if (typeof providerCap === "number" && Number.isFinite(providerCap) && providerCap > 0) {
    return providerCap;
  }
  if (OVERFLOW_API_PROVIDERS.includes(normProvider)) {
    const overflowCap = config?.overflow_api?.monthly_budget_usd;
    if (typeof overflowCap === "number" && Number.isFinite(overflowCap) && overflowCap > 0) {
      return overflowCap;
    }
  }
  const globalCap = config?.monthly_budget_usd;
  if (typeof globalCap === "number" && Number.isFinite(globalCap) && globalCap > 0) {
    return globalCap;
  }
  return defaultCapUsd;
}

/**
 * Atomically write sanitized quota configuration to $QUOTA_STATE/config.json,
 * preserving existing restrictive file permissions or defaulting to 0600 for new files.
 */
export function writeQuotaConfig(stateDir = defaultQuotaStateDir(), config) {
  const dir = ensureSafeStateDir(stateDir);
  const configPath = path.join(dir, "config.json");
  const exists = assertSafeRegularPath(configPath, "quota config.json");
  const targetMode = exists ? (fs.statSync(configPath).mode & 0o777) : 0o600;

  const clean = normalizeQuotaConfig(config || {});
  const body = JSON.stringify(clean, null, 2) + "\n";
  if (Buffer.byteLength(body, "utf8") > MAX_CONFIG_BYTES) {
    throw new Error(`quota config.json exceeds ${MAX_CONFIG_BYTES} byte limit`);
  }

  const tmpPath = path.join(
    dir,
    `config.json.tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}`
  );
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW ?? 0);

  let fd = null;
  try {
    fd = fs.openSync(tmpPath, flags, 0o600);
    fs.writeFileSync(fd, body, "utf8");
    fs.fchmodSync(fd, targetMode);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmpPath, configPath);
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error on cleanup path.
      }
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore temp file cleanup error.
    }
    throw err;
  }

  return clean;
}

function validateAndParseConfigKey(key) {
  if (typeof key !== "string" || !key.trim()) {
    throw usageError("Config key must be a non-empty string");
  }
  const normKey = key.trim();
  if (SECRET_KEY_RE.test(normKey)) {
    throw usageError(
      "Refusing secret-named config key: API keys and tokens must be passed via environment or official provider CLIs, never stored in config.json"
    );
  }

  if (
    normKey === "monthly_budget_usd" ||
    normKey === "overflow_api.enabled" ||
    normKey === "overflow_api.providers" ||
    normKey === "overflow_api.monthly_budget_usd" ||
    normKey === "default_allow_degrade" ||
    normKey === "enable_claude_oauth_probe" ||
    normKey === "preferred_agent" ||
    normKey === "cache_ttl_ms"
  ) {
    return { kind: "top", key: normKey };
  }

  const providerBudgetMatch = normKey.match(
    /^providers\.([a-z0-9_-]+)\.monthly_budget_usd$/i
  );
  if (providerBudgetMatch) {
    const provider = providerBudgetMatch[1].toLowerCase();
    if (!ALLOWED_CONFIG_PROVIDERS.includes(provider)) {
      throw usageError(
        `Unknown config provider. Allowed: ${ALLOWED_CONFIG_PROVIDERS.join(", ")}`
      );
    }
    return {
      kind: "provider",
      provider,
      field: "monthly_budget_usd",
      key: `providers.${provider}.monthly_budget_usd`,
    };
  }

  const providerOverflowMatch = normKey.match(
    /^providers\.([a-z0-9_-]+)\.overflow_enabled$/i
  );
  if (providerOverflowMatch) {
    const provider = providerOverflowMatch[1].toLowerCase();
    if (!OVERFLOW_API_PROVIDERS.includes(provider)) {
      throw usageError(
        `Provider does not support overflow_enabled (allowed: ${OVERFLOW_API_PROVIDERS.join(", ")})`
      );
    }
    return {
      kind: "provider",
      provider,
      field: "overflow_enabled",
      key: `providers.${provider}.overflow_enabled`,
    };
  }

  throw usageError(
    "Unknown config key. Allowed keys: monthly_budget_usd, overflow_api.enabled, overflow_api.providers, overflow_api.monthly_budget_usd, default_allow_degrade, enable_claude_oauth_probe, preferred_agent, cache_ttl_ms, providers.<provider>.monthly_budget_usd, providers.<provider>.overflow_enabled"
  );
}

/**
 * Read either the full config object or a single allowlisted config key.
 */
export function getQuotaConfigValue(stateDir = defaultQuotaStateDir(), key = null) {
  const cfg = readQuotaConfig(stateDir);
  if (key === null || key === undefined || String(key).trim() === "") {
    return cfg;
  }
  const spec = validateAndParseConfigKey(key);
  if (spec.kind === "provider") {
    return {
      key: spec.key,
      value: cfg.providers[spec.provider]?.[spec.field] ?? null,
    };
  }
  if (spec.key.startsWith("overflow_api.")) {
    const field = spec.key.slice("overflow_api.".length);
    return {
      key: spec.key,
      value: cfg.overflow_api[field],
    };
  }
  return {
    key: spec.key,
    value: cfg[spec.key],
  };
}

/**
 * Validate and persist a single allowlisted config key in $QUOTA_STATE/config.json.
 */
export function setQuotaConfigValue(stateDir = defaultQuotaStateDir(), key, rawVal) {
  const spec = validateAndParseConfigKey(key);
  if (rawVal === undefined) {
    throw usageError(`Config key '${spec.key}' requires a value`);
  }
  if (typeof rawVal === "string") {
    assertSafeConfigString(rawVal, spec.key);
  } else if (Array.isArray(rawVal)) {
    for (const item of rawVal) {
      if (typeof item === "string") assertSafeConfigString(item, spec.key);
    }
  }

  const current = readQuotaConfig(stateDir);
  const next = structuredClone(current);
  let assignedValue;

  if (spec.kind === "provider") {
    const entry = { ...next.providers[spec.provider] };
    if (spec.field === "monthly_budget_usd") {
      if (rawVal === null || rawVal === "" || rawVal === "null") {
        delete entry.monthly_budget_usd;
        assignedValue = null;
      } else {
        entry.monthly_budget_usd = parsePositiveBudget(rawVal, spec.key);
        assignedValue = entry.monthly_budget_usd;
      }
    } else {
      entry.overflow_enabled = parseBooleanValue(rawVal, spec.key);
      assignedValue = entry.overflow_enabled;
    }
    if (Object.keys(entry).length > 0) {
      next.providers[spec.provider] = entry;
    } else {
      delete next.providers[spec.provider];
    }
  } else if (spec.key === "monthly_budget_usd") {
    next.monthly_budget_usd = parsePositiveBudget(rawVal, spec.key);
    assignedValue = next.monthly_budget_usd;
  } else if (spec.key === "overflow_api.enabled") {
    next.overflow_api.enabled = parseBooleanValue(rawVal, spec.key);
    assignedValue = next.overflow_api.enabled;
  } else if (spec.key === "overflow_api.providers") {
    next.overflow_api.providers = parseOverflowProvidersValue(rawVal);
    assignedValue = next.overflow_api.providers;
  } else if (spec.key === "overflow_api.monthly_budget_usd") {
    if (rawVal === null || rawVal === "" || rawVal === "null") {
      next.overflow_api.monthly_budget_usd = null;
      assignedValue = null;
    } else {
      next.overflow_api.monthly_budget_usd = parsePositiveBudget(rawVal, spec.key);
      assignedValue = next.overflow_api.monthly_budget_usd;
    }
  } else if (spec.key === "default_allow_degrade") {
    next.default_allow_degrade = parseBooleanValue(rawVal, spec.key);
    assignedValue = next.default_allow_degrade;
  } else if (spec.key === "enable_claude_oauth_probe") {
    next.enable_claude_oauth_probe = parseBooleanValue(rawVal, spec.key);
    assignedValue = next.enable_claude_oauth_probe;
  } else if (spec.key === "preferred_agent") {
    if (
      rawVal === null ||
      rawVal === "" ||
      (typeof rawVal === "string" && ["", "null"].includes(rawVal.trim().toLowerCase()))
    ) {
      next.preferred_agent = null;
      assignedValue = null;
    } else if (typeof rawVal !== "string") {
      throw usageError(
        `Invalid preferred_agent: expected null or one of: ${ALLOWED_PREFERRED_AGENTS.join(", ")}`
      );
    } else {
      const cleaned = rawVal.trim().toLowerCase();
      if (!ALLOWED_PREFERRED_AGENTS.includes(cleaned)) {
        throw usageError(
          `Invalid preferred_agent: expected null or one of: ${ALLOWED_PREFERRED_AGENTS.join(", ")}`
        );
      }
      next.preferred_agent = cleaned;
      assignedValue = cleaned;
    }
  } else if (spec.key === "cache_ttl_ms") {
    let num = NaN;
    if (typeof rawVal === "number") {
      num = rawVal;
    } else if (typeof rawVal === "string" && /^\d+$/.test(rawVal.trim())) {
      num = Number(rawVal.trim());
    }
    if (
      !Number.isInteger(num) ||
      num < MIN_CACHE_TTL_MS ||
      num > MAX_CACHE_TTL_MS
    ) {
      throw usageError(
        `Invalid cache_ttl_ms: expected integer between ${MIN_CACHE_TTL_MS} and ${MAX_CACHE_TTL_MS}`
      );
    }
    next.cache_ttl_ms = num;
    assignedValue = num;
  }

  const saved = writeQuotaConfig(stateDir, next);
  return {
    key: spec.key,
    value: assignedValue,
    config: saved,
  };
}

/**
 * Fetch up to `limit` completed non-crossed calibration runs for `(pool_id, size_class)`
 * within the last `days` days (including success, usage_limited, and failed outcomes).
 */
export function getCalibrationSamples(
  db,
  poolId,
  sizeClass,
  { nowMs = Date.now(), days = 30, limit = 30 } = {}
) {
  const cutoffMs = Math.trunc(nowMs) - Math.max(1, Math.trunc(days)) * MS_PER_DAY;
  const maxRows = Math.max(1, Math.trunc(limit));
  return db
    .prepare(
      `
      SELECT *
      FROM task_runs
      WHERE pool_id = ?
        AND size_class = ?
        AND finished_at_ms IS NOT NULL
        AND finished_at_ms >= ?
        AND COALESCE(window_crossed, 0) = 0
        AND (outcome IS NULL OR outcome IN ('success', 'usage_limited', 'failed'))
      ORDER BY finished_at_ms DESC, id DESC
      LIMIT ?
    `
    )
    .all(String(poolId), String(sizeClass), cutoffMs, maxRows);
}


/**
 * Read a single task_runs record by `task_id`.
 */
export function getTaskRun(db, runId) {
  return (
    db.prepare("SELECT * FROM task_runs WHERE task_id = ?").get(String(runId)) || null
  );
}

/**
 * Insert the start record of a task run (fails cleanly on duplicate run_id).
 */
export function insertTaskRunStart(db, row) {
  const taskId = String(row.task_id ?? "").trim();
  if (!taskId) {
    throw usageError("run_id is required");
  }
  if (getTaskRun(db, taskId)) {
    throw usageError(`Task run '${taskId}' already exists`);
  }

  db.prepare(
    `
    INSERT INTO task_runs (
      task_id, size_class, role, provider, pool_id, model, effort, caller,
      started_at_ms, pre_rem_5h_pct, pre_rem_7d_pct, pre_rem_30d_pct,
      pre_reset_5h_at_ms, pre_reset_7d_at_ms, pre_reset_30d_at_ms,
      window_crossed
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
  `
  ).run(
    taskId,
    row.size_class ?? null,
    row.role ?? null,
    String(row.provider),
    String(row.pool_id),
    row.model ?? null,
    row.effort ?? null,
    row.caller ?? null,
    Math.trunc(row.started_at_ms),
    row.pre_rem_5h_pct ?? null,
    row.pre_rem_7d_pct ?? null,
    row.pre_rem_30d_pct ?? null,
    row.pre_reset_5h_at_ms ?? null,
    row.pre_reset_7d_at_ms ?? null,
    row.pre_reset_30d_at_ms ?? null
  );

  return getTaskRun(db, taskId);
}

/**
 * Complete an existing task run with post-run snapshots, deltas, and crossed-window flag.
 */
export function updateTaskRunFinish(db, runId, fields) {
  const taskId = String(runId ?? "").trim();
  const existing = getTaskRun(db, taskId);
  if (!existing) {
    throw usageError(`Unknown run_id '${taskId}'`);
  }
  if (existing.finished_at_ms !== null && existing.finished_at_ms !== undefined) {
    throw usageError(`Task run '${taskId}' is already finished`);
  }

  db.prepare(
    `
    UPDATE task_runs
    SET finished_at_ms = ?,
        total_tokens = ?,
        post_rem_5h_pct = ?,
        post_rem_7d_pct = ?,
        post_rem_30d_pct = ?,
        delta_5h_pct = ?,
        delta_7d_pct = ?,
        delta_30d_pct = ?,
        post_reset_5h_at_ms = ?,
        post_reset_7d_at_ms = ?,
        post_reset_30d_at_ms = ?,
        window_crossed = ?,
        outcome = ?,
        estimated_usd = ?
    WHERE task_id = ?
  `
  ).run(
    Math.trunc(fields.finished_at_ms),
    fields.total_tokens ?? null,
    fields.post_rem_5h_pct ?? null,
    fields.post_rem_7d_pct ?? null,
    fields.post_rem_30d_pct ?? null,
    fields.delta_5h_pct ?? null,
    fields.delta_7d_pct ?? null,
    fields.delta_30d_pct ?? null,
    fields.post_reset_5h_at_ms ?? null,
    fields.post_reset_7d_at_ms ?? null,
    fields.post_reset_30d_at_ms ?? null,
    fields.window_crossed ? 1 : 0,
    fields.outcome ?? null,
    fields.estimated_usd ?? null,
    taskId
  );

  return getTaskRun(db, taskId);
}

/**
 * List task runs started on or after `sinceMs`, newest first.
 */
export function listTaskRunsSince(db, sinceMs) {
  return db
    .prepare(
      `
      SELECT *
      FROM task_runs
      WHERE started_at_ms >= ?
      ORDER BY started_at_ms DESC, id DESC
    `
    )
    .all(Math.trunc(sinceMs));
}

/**
 * List session telemetry rows recorded on or after `sinceMs`, newest first.
 */
export function listTelemetrySince(db, sinceMs) {
  return db
    .prepare(
      `
      SELECT *
      FROM session_telemetry
      WHERE timestamp_ms >= ?
      ORDER BY timestamp_ms DESC, id DESC
    `
    )
    .all(Math.trunc(sinceMs));
}

/**
 * Read a metadata value from `quota_meta`.
 */
export function getQuotaMeta(db, key) {
  const row = db
    .prepare("SELECT value FROM quota_meta WHERE key = ?")
    .get(String(key));
  return row ? row.value : null;
}

/**
 * Upsert a metadata key/value pair into `quota_meta`.
 */
export function setQuotaMeta(db, key, value) {
  db.prepare(
    `
    INSERT INTO quota_meta (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `
  ).run(String(key), String(value));
}

/**
 * Upsert a strictly allowlisted zero-PII exhaustion latch, preserving `first_latched_at_ms`
 * and never clobbering a known `reset_at_ms` with `null`.
 */
export function upsertPoolLatch(
  db,
  {
    pool_id,
    window_kind,
    provider = null,
    reason_code,
    source,
    latched_at_ms,
    first_latched_at_ms = null,
    reset_at_ms = null,
    updated_at_ms = Date.now(),
  }
) {
  const cleanPoolId = validateLatchPoolId(pool_id);
  const cleanWindow = normalizeLatchWindowKind(window_kind);
  const cleanProvider = validateLatchProvider(provider, cleanPoolId);
  const cleanReason = validateLatchReasonCode(reason_code);
  const cleanSource = validateLatchSource(source);
  const latchedAt = validatePositiveEpochMs(latched_at_ms, "latched_at_ms");
  const initialFirst =
    first_latched_at_ms !== null && first_latched_at_ms !== undefined
      ? validatePositiveEpochMs(first_latched_at_ms, "first_latched_at_ms")
      : latchedAt;
  const effectiveFirst = Math.min(initialFirst, latchedAt);
  const cleanReset =
    reset_at_ms !== null && reset_at_ms !== undefined
      ? validatePositiveEpochMs(reset_at_ms, "reset_at_ms")
      : null;
  const updatedAt = validatePositiveEpochMs(updated_at_ms, "updated_at_ms");

  db.prepare(
    `
    INSERT INTO pool_latches (
      pool_id, window_kind, provider, reason_code, source,
      first_latched_at_ms, latched_at_ms, reset_at_ms, updated_at_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(pool_id, window_kind) DO UPDATE SET
      provider = excluded.provider,
      reason_code = CASE
        WHEN excluded.latched_at_ms >= pool_latches.latched_at_ms THEN excluded.reason_code
        ELSE pool_latches.reason_code
      END,
      source = CASE
        WHEN excluded.latched_at_ms >= pool_latches.latched_at_ms THEN excluded.source
        ELSE pool_latches.source
      END,
      first_latched_at_ms = MIN(pool_latches.first_latched_at_ms, excluded.first_latched_at_ms),
      latched_at_ms = MAX(pool_latches.latched_at_ms, excluded.latched_at_ms),
      reset_at_ms = CASE
        WHEN excluded.latched_at_ms >= pool_latches.latched_at_ms
          THEN COALESCE(excluded.reset_at_ms, pool_latches.reset_at_ms)
        ELSE COALESCE(pool_latches.reset_at_ms, excluded.reset_at_ms)
      END,
      updated_at_ms = MAX(pool_latches.updated_at_ms, excluded.updated_at_ms)
  `
  ).run(
    cleanPoolId,
    cleanWindow,
    cleanProvider,
    cleanReason,
    cleanSource,
    effectiveFirst,
    latchedAt,
    cleanReset,
    updatedAt
  );

  return db
    .prepare(
      "SELECT * FROM pool_latches WHERE pool_id = ? AND window_kind = ?"
    )
    .get(cleanPoolId, cleanWindow);
}

/**
 * List persisted exhaustion latches ordered by pool and widest window (`w30 > w7 > w5`).
 */
export function listActivePoolLatches(
  db,
  { provider = null, poolId = null } = {}
) {
  const clauses = [];
  const params = [];
  if (poolId !== null && poolId !== undefined && String(poolId).trim() !== "") {
    clauses.push("pool_id = ?");
    params.push(validateLatchPoolId(poolId));
  }
  if (
    provider !== null &&
    provider !== undefined &&
    String(provider).trim() !== ""
  ) {
    const cleanProv = canonicalizeTelemetryProvider(String(provider));
    if (!CANONICAL_PROVIDER_SET.has(cleanProv)) {
      throw usageError("Invalid latch provider");
    }
    clauses.push("provider = ?");
    params.push(cleanProv);
  }
  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  return db
    .prepare(
      `
      SELECT *
      FROM pool_latches
      ${whereSql}
      ORDER BY
        pool_id ASC,
        CASE window_kind WHEN 'w30' THEN 0 WHEN 'w7' THEN 1 ELSE 2 END ASC
    `
    )
    .all(...params);
}

/**
 * Clear persisted exhaustion latch(es) for a pool (optionally scoped to a single window).
 */
export function clearPoolLatch(db, poolId, { windowKind = null } = {}) {
  const cleanPoolId = validateLatchPoolId(poolId);
  if (windowKind !== null && windowKind !== undefined && String(windowKind).trim() !== "") {
    const cleanWindow = normalizeLatchWindowKind(windowKind);
    const res = db
      .prepare("DELETE FROM pool_latches WHERE pool_id = ? AND window_kind = ?")
      .run(cleanPoolId, cleanWindow);
    return Number(res?.changes ?? 0);
  }
  const res = db
    .prepare("DELETE FROM pool_latches WHERE pool_id = ?")
    .run(cleanPoolId);
  return Number(res?.changes ?? 0);
}

/**
 * Clear latches on `poolId` whose `latched_at_ms` is strictly older than a newer success timestamp.
 */
export function clearStalePoolLatchesBefore(db, poolId, cutoffMs) {
  const cleanPoolId = validateLatchPoolId(poolId);
  const cleanCutoff = validatePositiveEpochMs(cutoffMs, "cutoffMs");
  const res = db
    .prepare("DELETE FROM pool_latches WHERE pool_id = ? AND latched_at_ms < ?")
    .run(cleanPoolId, cleanCutoff);
  return Number(res?.changes ?? 0);
}

/**
 * Record the latest successful inference timestamp for `pool_id` (monotonic MAX).
 */
export function upsertPoolSuccessActivity(
  db,
  {
    pool_id,
    provider = null,
    last_success_at_ms,
    updated_at_ms = Date.now(),
  }
) {
  const cleanPoolId = validateLatchPoolId(pool_id);
  const cleanProvider = validateLatchProvider(provider, cleanPoolId);
  const lastSuccess = validatePositiveEpochMs(
    last_success_at_ms,
    "last_success_at_ms"
  );
  const updatedAt = validatePositiveEpochMs(updated_at_ms, "updated_at_ms");

  db.prepare(
    `
    INSERT INTO pool_activity (
      pool_id, provider, last_success_at_ms, updated_at_ms
    ) VALUES (?, ?, ?, ?)
    ON CONFLICT(pool_id) DO UPDATE SET
      provider = excluded.provider,
      last_success_at_ms = MAX(pool_activity.last_success_at_ms, excluded.last_success_at_ms),
      updated_at_ms = MAX(pool_activity.updated_at_ms, excluded.updated_at_ms)
  `
  ).run(cleanPoolId, cleanProvider, lastSuccess, updatedAt);

  return db
    .prepare("SELECT * FROM pool_activity WHERE pool_id = ?")
    .get(cleanPoolId);
}

/**
 * Load all `pool_activity` rows keyed by `pool_id`.
 */
export function getPoolActivityMap(db, { provider = null } = {}) {
  let rows;
  if (
    provider !== null &&
    provider !== undefined &&
    String(provider).trim() !== ""
  ) {
    const cleanProv = canonicalizeTelemetryProvider(String(provider));
    if (!CANONICAL_PROVIDER_SET.has(cleanProv)) {
      throw usageError("Invalid activity provider");
    }
    rows = db
      .prepare("SELECT * FROM pool_activity WHERE provider = ?")
      .all(cleanProv);
  } else {
    rows = db.prepare("SELECT * FROM pool_activity").all();
  }
  const map = new Map();
  for (const row of rows) {
    map.set(row.pool_id, row);
  }
  return map;
}

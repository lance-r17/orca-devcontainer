// Claude Code zero-429 passive statusLine adapter and disabled-by-default Tier-3 OAuth probe.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  WINDOW_MINUTES,
  clampPct,
  computeExponentialBackoffMs,
  normalizeSnapshot,
  normalizeWindow,
  parseRetryAfterMs,
  parseTimestampMs,
  sanitizeErrorMessage,
} from "../normalize.mjs";
import {
  assertSafeRegularPath,
  defaultQuotaStateDir,
  ensureSafeStateDir,
  getCollectorState,
  recordCollectorResult,
  saveSnapshots,
  withQuotaStore,
} from "../store.mjs";

export const CLAUDE_STATUSLINE_FILENAME = "claude-statusline.json";
export const CLAUDE_STATUSLINE_MAX_BYTES = 64 * 1024;
export const MAX_CLAUDE_STATUSLINE_AGE_MS = 60 * 60 * 1000;
export const CLAUDE_OAUTH_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
export const CLAUDE_OAUTH_TIMEOUT_MS = 10_000;
export const CLAUDE_OAUTH_MAX_BYTES = 64 * 1024;

function badPayloadError(message) {
  const err = new Error(message);
  err.statusCode = 400;
  err.isUsageError = true;
  return err;
}

function moneyToMajor(money) {
  if (typeof money === "number") {
    return Number.isFinite(money) ? money : null;
  }
  if (!money || typeof money !== "object") {
    return null;
  }
  if (typeof money.amount_minor !== "number" || !Number.isFinite(money.amount_minor)) {
    return null;
  }
  const exponent = typeof money.exponent === "number" ? money.exponent : 2;
  if (!Number.isInteger(exponent) || exponent < 0 || exponent > 6) {
    return null;
  }
  return money.amount_minor / 10 ** exponent;
}

function parseClaudeWindow(raw, defaultMins) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  if (raw.inactive === 1 || raw.inactive === true) {
    return normalizeWindow({ inactive: 1, window_mins: defaultMins }, defaultMins);
  }

  let remPct = null;
  if (typeof raw.rem_pct === "number" && Number.isFinite(raw.rem_pct)) {
    remPct = clampPct(raw.rem_pct);
  } else if (
    typeof raw.remaining_percentage === "number" &&
    Number.isFinite(raw.remaining_percentage)
  ) {
    remPct = clampPct(raw.remaining_percentage);
  } else {
    const used =
      typeof raw.used_percentage === "number" && Number.isFinite(raw.used_percentage)
        ? raw.used_percentage
        : typeof raw.utilization === "number" && Number.isFinite(raw.utilization)
          ? raw.utilization
          : typeof raw.used_pct === "number" && Number.isFinite(raw.used_pct)
            ? raw.used_pct
            : null;
    if (used !== null) {
      remPct = clampPct(100 - used);
    }
  }

  if (remPct === null) {
    return null;
  }

  const resetAtMs = parseTimestampMs(
    raw.resets_at ?? raw.reset_at ?? raw.reset_at_ms ?? raw.reset_time
  );
  return normalizeWindow(
    {
      rem_pct: remPct,
      reset_at_ms: resetAtMs,
      window_mins: defaultMins,
      inactive: 0,
    },
    defaultMins
  );
}

function parseFableWeeklyWindow(root, rateLimits, windows = null) {
  const limits = Array.isArray(rateLimits?.limits)
    ? rateLimits.limits
    : Array.isArray(windows?.limits)
      ? windows.limits
      : Array.isArray(root?.limits)
        ? root.limits
        : null;

  if (limits) {
    for (const item of limits) {
      if (
        item &&
        typeof item === "object" &&
        item.kind === "weekly_scoped" &&
        typeof item.percent === "number" &&
        Number.isFinite(item.percent) &&
        String(item.scope?.model?.display_name ?? "")
          .trim()
          .toLowerCase() === "fable"
      ) {
        const parsed = parseClaudeWindow(
          {
            used_percentage: item.percent,
            resets_at: item.resets_at ?? item.reset_at ?? item.reset_at_ms,
          },
          WINDOW_MINUTES.w7
        );
        if (parsed) return parsed;
      }
    }
  }

  const candidate =
    rateLimits?.fable_weekly ??
    windows?.fable_weekly ??
    root?.fable_weekly ??
    rateLimits?.fable_seven_day ??
    windows?.fable_seven_day ??
    root?.fable_seven_day ??
    rateLimits?.seven_day_fable ??
    windows?.seven_day_fable ??
    root?.seven_day_fable;
  return parseClaudeWindow(candidate, WINDOW_MINUTES.w7);
}

function cleanCurrency(value) {
  if (typeof value !== "string") return "USD";
  const upper = value.trim().toUpperCase();
  return /^[A-Z]{3}$/.test(upper) ? upper : "USD";
}

function parseSpendExtraUsage(spend) {
  if (!spend || typeof spend !== "object" || Array.isArray(spend)) {
    return null;
  }
  const spent = moneyToMajor(spend.used);
  const spendLimit = moneyToMajor(spend.limit) ?? moneyToMajor(spend.cap?.money);
  const balance = moneyToMajor(spend.balance);
  if (spendLimit === null && balance === null && typeof spend.percent !== "number") {
    return null;
  }

  const usedPct =
    typeof spend.percent === "number" && Number.isFinite(spend.percent)
      ? clampPct(spend.percent)
      : spendLimit !== null && spendLimit > 0 && spent !== null
        ? clampPct((spent / spendLimit) * 100)
        : null;
  const remPct = usedPct !== null ? clampPct(100 - usedPct) : null;
  const currency = cleanCurrency(
    spend.used?.currency ??
      spend.limit?.currency ??
      spend.cap?.money?.currency ??
      (typeof spend.balance === "object" && spend.balance !== null
        ? spend.balance.currency
        : undefined)
  );

  return {
    enabled: spend.enabled === true,
    used_pct: usedPct,
    rem_pct: remPct,
    spent: spent !== null ? Math.round(spent * 10000) / 10000 : null,
    spend_limit: spendLimit !== null ? Math.round(spendLimit * 10000) / 10000 : null,
    balance: balance !== null ? Math.round(balance * 10000) / 10000 : null,
    currency,
    reset_at_ms: parseTimestampMs(spend.resets_at ?? spend.reset_at ?? spend.reset_at_ms),
  };
}

function parseLegacyOrFlatExtraUsage(extra) {
  if (!extra || typeof extra !== "object" || Array.isArray(extra)) {
    return null;
  }

  const hasMinorFields =
    extra.monthly_limit !== undefined || extra.used_credits !== undefined;
  const spendLimit = hasMinorFields
    ? moneyToMajor({
        amount_minor: extra.monthly_limit ?? undefined,
        exponent: extra.decimal_places,
      })
    : typeof extra.spend_limit === "number" && Number.isFinite(extra.spend_limit)
      ? extra.spend_limit
      : null;

  const spent = hasMinorFields
    ? moneyToMajor({
        amount_minor: extra.used_credits ?? undefined,
        exponent: extra.decimal_places,
      })
    : typeof extra.spent === "number" && Number.isFinite(extra.spent)
      ? extra.spent
      : null;

  const balance =
    typeof extra.balance === "number" && Number.isFinite(extra.balance)
      ? extra.balance
      : null;

  let usedPct = null;
  let remPct = null;
  if (spendLimit !== null && spendLimit > 0 && spent !== null) {
    usedPct = clampPct((spent / spendLimit) * 100);
    remPct = clampPct(100 - usedPct);
  } else if (typeof extra.rem_pct === "number" && Number.isFinite(extra.rem_pct)) {
    remPct = clampPct(extra.rem_pct);
    usedPct = clampPct(100 - remPct);
  } else {
    const rawUsed =
      typeof extra.used_pct === "number" && Number.isFinite(extra.used_pct)
        ? extra.used_pct
        : typeof extra.used_percentage === "number" && Number.isFinite(extra.used_percentage)
          ? extra.used_percentage
          : typeof extra.utilization === "number" && Number.isFinite(extra.utilization)
            ? extra.utilization
            : null;
    if (rawUsed !== null) {
      usedPct = clampPct(rawUsed);
      remPct = clampPct(100 - usedPct);
    }
  }

  if (spendLimit === null && balance === null && remPct === null) {
    return null;
  }

  return {
    enabled: extra.is_enabled === true || extra.enabled === true,
    used_pct: usedPct,
    rem_pct: remPct,
    spent: spent !== null ? Math.round(spent * 10000) / 10000 : null,
    spend_limit: spendLimit !== null ? Math.round(spendLimit * 10000) / 10000 : null,
    balance: balance !== null ? Math.round(balance * 10000) / 10000 : null,
    currency: cleanCurrency(extra.currency),
    reset_at_ms: parseTimestampMs(extra.resets_at ?? extra.reset_at ?? extra.reset_at_ms),
  };
}

/**
 * Extract only allowlisted numeric/timestamp quota fields from a Claude statusLine
 * or OAuth usage payload, stripping all conversation/transcript/session/auth fields.
 */
export function sanitizeClaudeStatusLinePayload(rawBody, nowMs = Date.now()) {
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    throw badPayloadError("Invalid Claude statusLine payload: expected JSON object");
  }

  let root = rawBody;
  if ("payload" in rawBody) {
    if (typeof rawBody.payload === "string") {
      let unwrapped;
      try {
        unwrapped = JSON.parse(rawBody.payload);
      } catch {
        throw badPayloadError("Invalid Claude statusLine payload: malformed JSON");
      }
      if (!unwrapped || typeof unwrapped !== "object" || Array.isArray(unwrapped)) {
        throw badPayloadError("Invalid Claude statusLine payload: expected JSON object");
      }
      root = unwrapped;
    } else if (
      rawBody.payload &&
      typeof rawBody.payload === "object" &&
      !Array.isArray(rawBody.payload)
    ) {
      root = rawBody.payload;
    } else {
      throw badPayloadError("Invalid Claude statusLine payload: expected JSON object");
    }
  }

  const rateLimits =
    root.rate_limits && typeof root.rate_limits === "object" && !Array.isArray(root.rate_limits)
      ? root.rate_limits
      : null;
  const windows =
    rateLimits?.windows && typeof rateLimits.windows === "object" && !Array.isArray(rateLimits.windows)
      ? rateLimits.windows
      : root.windows && typeof root.windows === "object" && !Array.isArray(root.windows)
        ? root.windows
        : null;

  const fiveHour = parseClaudeWindow(
    rateLimits?.five_hour ??
      windows?.five_hour ??
      root.five_hour ??
      rateLimits?.["5h"] ??
      windows?.["5h"] ??
      root["5h"],
    WINDOW_MINUTES.w5
  );
  const sevenDay = parseClaudeWindow(
    rateLimits?.seven_day ??
      windows?.seven_day ??
      root.seven_day ??
      rateLimits?.["7d"] ??
      windows?.["7d"] ??
      root["7d"],
    WINDOW_MINUTES.w7
  );
  const fableWeekly = parseFableWeeklyWindow(root, rateLimits, windows);
  const extraUsage =
    parseSpendExtraUsage(rateLimits?.spend ?? windows?.spend ?? root.spend) ??
    parseLegacyOrFlatExtraUsage(rateLimits?.extra_usage ?? windows?.extra_usage ?? root.extra_usage);

  const hasExtraUsage =
    extraUsage !== null &&
    (extraUsage.rem_pct !== null ||
      extraUsage.balance !== null ||
      extraUsage.spend_limit !== null);

  if (!fiveHour && !sevenDay && !fableWeekly && !hasExtraUsage) {
    throw badPayloadError(
      "Invalid Claude statusLine payload: no usable rate-limit windows"
    );
  }

  const parsedObserved = parseTimestampMs(
    rawBody.observed_at_ms ??
      rawBody.received_at_ms ??
      rawBody.timestamp ??
      root.observed_at_ms ??
      root.received_at_ms ??
      root.timestamp
  );
  const nowTrunc = Math.trunc(nowMs);
  const observedAtMs =
    parsedObserved !== null && parsedObserved > 0
      ? Math.min(nowTrunc, parsedObserved)
      : nowTrunc;

  return {
    schema_version: 1,
    observed_at_ms: observedAtMs,
    received_at_ms: observedAtMs,
    five_hour: fiveHour,
    seven_day: sevenDay,
    fable_weekly: fableWeekly,
    extra_usage: extraUsage,
  };
}

/**
 * Atomically persist sanitized Claude statusLine telemetry at mode 0600 (symlink-safe).
 */
export function writeClaudeStatusLineCache(stateDir, record) {
  const dir = ensureSafeStateDir(stateDir);
  const filePath = path.join(dir, CLAUDE_STATUSLINE_FILENAME);
  assertSafeRegularPath(filePath, "claude statusLine cache");

  const body = JSON.stringify(record, null, 2) + "\n";
  if (Buffer.byteLength(body, "utf8") > CLAUDE_STATUSLINE_MAX_BYTES) {
    throw new Error(
      `Claude statusLine cache exceeds ${CLAUDE_STATUSLINE_MAX_BYTES} byte limit`
    );
  }

  const tmpPath = path.join(
    dir,
    `.${CLAUDE_STATUSLINE_FILENAME}.tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}`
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
    fs.fchmodSync(fd, 0o600);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmpPath, filePath);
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

  const st = fs.statSync(filePath);
  return {
    filePath,
    mtimeMs: Math.trunc(st.mtimeMs),
  };
}

/**
 * Safely read and validate persisted Claude statusLine telemetry if present.
 */
export function readClaudeStatusLineCache(stateDir) {
  const dir = path.resolve(stateDir);
  const filePath = path.join(dir, CLAUDE_STATUSLINE_FILENAME);
  if (!assertSafeRegularPath(filePath, "claude statusLine cache")) {
    return null;
  }
  const st = fs.statSync(filePath);
  if (st.size > CLAUDE_STATUSLINE_MAX_BYTES) {
    throw new Error(
      `Invalid ${CLAUDE_STATUSLINE_FILENAME}: exceeds ${CLAUDE_STATUSLINE_MAX_BYTES} bytes`
    );
  }

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    throw new Error(`Invalid ${CLAUDE_STATUSLINE_FILENAME}: malformed JSON`);
  }

  const preservedObservedAt =
    parseTimestampMs(parsed?.observed_at_ms ?? parsed?.received_at_ms) ??
    Math.trunc(st.mtimeMs);

  const clean = sanitizeClaudeStatusLinePayload(parsed, preservedObservedAt);
  return {
    record: clean,
    mtimeMs: Math.trunc(st.mtimeMs),
  };
}

function isWindowExpired(win, nowMs) {
  if (!win || typeof win !== "object") return true;
  if (win.inactive === 1) return false;
  if (typeof win.reset_at_ms === "number" && Number.isFinite(win.reset_at_ms) && win.reset_at_ms > 0) {
    return win.reset_at_ms <= nowMs;
  }
  return false;
}

/**
 * Drop expired rate-limit windows whose reset_at_ms <= nowMs.
 */
export function filterExpiredClaudeWindows(record, nowMs = Date.now()) {
  const ts = Math.trunc(nowMs);
  const fiveHour =
    record?.five_hour && !isWindowExpired(record.five_hour, ts)
      ? record.five_hour
      : null;
  const sevenDay =
    record?.seven_day && !isWindowExpired(record.seven_day, ts)
      ? record.seven_day
      : null;
  const fableWeekly =
    record?.fable_weekly && !isWindowExpired(record.fable_weekly, ts)
      ? record.fable_weekly
      : null;

  let extraUsage = record?.extra_usage || null;
  if (
    extraUsage &&
    typeof extraUsage.reset_at_ms === "number" &&
    Number.isFinite(extraUsage.reset_at_ms) &&
    extraUsage.reset_at_ms > 0 &&
    extraUsage.reset_at_ms <= ts
  ) {
    extraUsage = null;
  }

  const hasExtraUsage =
    extraUsage !== null &&
    (extraUsage.rem_pct !== null ||
      extraUsage.balance !== null ||
      extraUsage.spend_limit !== null);

  const hasUsableWindow = Boolean(fiveHour || sevenDay || fableWeekly || hasExtraUsage);
  return {
    record: {
      ...record,
      five_hour: fiveHour,
      seven_day: sevenDay,
      fable_weekly: fableWeekly,
      extra_usage: extraUsage,
    },
    hasUsableWindow,
  };
}

/**
 * Map a sanitized Claude telemetry record to the canonical normalized pool snapshot.
 */
export function claudeTelemetryToSnapshot(
  record,
  { sourceTier = "tier2_telemetry", mtimeMs = null } = {}
) {
  const w5 = record?.five_hour || null;
  const w7 = record?.seven_day || record?.fable_weekly || null;
  const extraUsage = record?.extra_usage || null;
  const w30 =
    !w5 && !w7 && extraUsage && typeof extraUsage.rem_pct === "number"
      ? {
          rem_pct: extraUsage.rem_pct,
          reset_at_ms: extraUsage.reset_at_ms ?? null,
          window_mins: WINDOW_MINUTES.w30,
          inactive: 0,
        }
      : null;

  const balanceAmount =
    extraUsage && typeof extraUsage.balance === "number" && Number.isFinite(extraUsage.balance)
      ? extraUsage.balance
      : extraUsage &&
          typeof extraUsage.spend_limit === "number" &&
          typeof extraUsage.spent === "number"
        ? Math.max(0, Math.round((extraUsage.spend_limit - extraUsage.spent) * 10000) / 10000)
        : null;

  const observedAtMs =
    typeof record?.observed_at_ms === "number" &&
    Number.isFinite(record.observed_at_ms) &&
    record.observed_at_ms > 0
      ? Math.trunc(record.observed_at_ms)
      : typeof record?.received_at_ms === "number" &&
          Number.isFinite(record.received_at_ms) &&
          record.received_at_ms > 0
        ? Math.trunc(record.received_at_ms)
        : null;

  const extra = {
    ...(observedAtMs !== null
      ? { observed_at_ms: observedAtMs, received_at_ms: observedAtMs }
      : {}),
    ...(typeof mtimeMs === "number" && Number.isFinite(mtimeMs)
      ? { statusline_mtime_ms: Math.trunc(mtimeMs) }
      : {}),
    ...(record.fable_weekly ? { fable_weekly: record.fable_weekly } : {}),
    ...(extraUsage ? { extra_usage: extraUsage } : {}),
  };

  return normalizeSnapshot({
    provider: "claude",
    pool_id: "claude:default",
    pool_label: "Claude Code",
    account_label: null,
    source_tier: sourceTier,
    precision: "exact",
    w5,
    w7,
    w30,
    balance_amount: balanceAmount,
    balance_currency: balanceAmount !== null ? (extraUsage?.currency || "USD") : null,
    raw_status: "ok",
    error_message: null,
    captured_at_ms: observedAtMs,
    extra,
  });
}

/**
 * Ingest a Claude statusLine payload: sanitize via allowlist, persist 0600 cache,
 * and write a tier2_telemetry snapshot preserving observed_at_ms.
 */
export async function ingestClaudeStatusLine({
  stateDir = null,
  payload,
  env = process.env,
  now = Date.now,
} = {}) {
  const resolvedStateDir = ensureSafeStateDir(stateDir || defaultQuotaStateDir(env));
  const nowMs = Math.trunc(now());
  const record = sanitizeClaudeStatusLinePayload(payload, nowMs);
  const observedAtMs = record.observed_at_ms;
  const { mtimeMs } = writeClaudeStatusLineCache(resolvedStateDir, record);

  const isAgeStale = nowMs - observedAtMs > MAX_CLAUDE_STATUSLINE_AGE_MS;
  const filtered = filterExpiredClaudeWindows(record, nowMs);
  const snapshot =
    !isAgeStale && filtered.hasUsableWindow
      ? claudeTelemetryToSnapshot(filtered.record, {
          sourceTier: "tier2_telemetry",
          mtimeMs,
        })
      : normalizeSnapshot({
          provider: "claude",
          pool_id: "claude:default",
          pool_label: "Claude Code",
          account_label: null,
          source_tier: "tier2_telemetry",
          precision: "exact",
          w5: null,
          w7: null,
          w30: null,
          balance_amount: null,
          balance_currency: null,
          raw_status: "unavailable",
          error_message: isAgeStale
            ? `Claude passive statusLine telemetry is stale (>${Math.round(MAX_CLAUDE_STATUSLINE_AGE_MS / 60_000)}m old)`
            : "Claude passive statusLine windows have expired",
          captured_at_ms: observedAtMs,
          extra: {
            observed_at_ms: observedAtMs,
            received_at_ms: observedAtMs,
            statusline_mtime_ms: mtimeMs,
            stale_or_expired: true,
          },
        });

  await withQuotaStore(resolvedStateDir, (db) => {
    saveSnapshots(db, [snapshot], observedAtMs);
    const existing = getCollectorState(db, "claude");
    // Passive telemetry must never erase or overwrite an active OAuth Retry-After deadline.
    if ((!existing || existing.retry_at_ms <= nowMs) && !isAgeStale && filtered.hasUsableWindow) {
      recordCollectorResult(db, {
        provider: "claude",
        status: "ok",
        error: null,
        nowMs: observedAtMs,
        retryAtMs: 0,
        retryReason: null,
      });
    }
  });

  return {
    ok: true,
    observed_at_ms: observedAtMs,
    received_at_ms: observedAtMs,
    snapshot,
  };
}

async function readBoundedJsonResponse(response, maxBytes = CLAUDE_OAUTH_MAX_BYTES) {
  if (!response.body || typeof response.body.getReader !== "function") {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error(`Response exceeded ${maxBytes} byte cap`);
    }
    return JSON.parse(text);
  }

  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const buf = Buffer.from(value);
      total += buf.length;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`Response exceeded ${maxBytes} byte cap`);
      }
      chunks.push(buf);
    }
  } finally {
    reader.releaseLock?.();
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function buildClaudeErrorResult({
  status,
  message,
  nowMs,
  previousFailures = 0,
  cooldown = false,
  baseMs = 60_000,
  retryAfterMs = null,
  retryReason = null,
  token = "",
  sourceTier = "tier2_telemetry",
  capturedAtMs = null,
  extra = null,
}) {
  let cleanMsg = String(message || "");
  if (token) {
    cleanMsg = cleanMsg.split(token).join("[REDACTED]");
  }
  const safeMsg = sanitizeErrorMessage(cleanMsg);
  const hasRetryAfter =
    typeof retryAfterMs === "number" &&
    Number.isFinite(retryAfterMs) &&
    retryAfterMs > 0;

  let retryAtMs = 0;
  let effectiveRetryReason = retryReason;
  if (cooldown) {
    retryAtMs =
      nowMs +
      computeExponentialBackoffMs(previousFailures, {
        baseMs,
        retryAfterMs,
      });
  } else if (hasRetryAfter) {
    retryAtMs = nowMs + Math.ceil(retryAfterMs);
    effectiveRetryReason = retryReason || "retry_after";
  }

  return {
    provider: "claude",
    skipped: false,
    status,
    error: safeMsg,
    retryAtMs,
    retryReason: retryAtMs > 0 ? effectiveRetryReason : null,
    snapshots: [
      normalizeSnapshot({
        provider: "claude",
        pool_id: "claude:default",
        pool_label: "Claude Code",
        account_label: null,
        source_tier: sourceTier,
        precision: "exact",
        w5: null,
        w7: null,
        w30: null,
        balance_amount: null,
        balance_currency: null,
        raw_status: status,
        error_message: safeMsg,
        captured_at_ms: capturedAtMs,
        extra,
      }),
    ],
  };
}

async function readClaudeCollectorState(resolvedStateDir, db) {
  if (db) {
    return getCollectorState(db, "claude");
  }
  return await withQuotaStore(resolvedStateDir, (storeDb) =>
    getCollectorState(storeDb, "claude")
  );
}

async function persistClaudeCooldownImmediate({
  db,
  stateDir,
  status,
  error,
  nowMs,
  retryAtMs,
  retryReason,
}) {
  if (db) {
    recordCollectorResult(db, {
      provider: "claude",
      status,
      error,
      nowMs,
      retryAtMs,
      retryReason,
    });
    return;
  }
  await withQuotaStore(stateDir, (storeDb) => {
    recordCollectorResult(storeDb, {
      provider: "claude",
      status,
      error,
      nowMs,
      retryAtMs,
      retryReason,
    });
  });
}

/**
 * Collect Claude quota:
 * 1) Fresh non-expired passive statusLine telemetry -> return tier2_telemetry & skip OAuth.
 * 2) Missing, age-stale (> MAX_CLAUDE_STATUSLINE_AGE_MS), or all-expired passive telemetry:
 *    - If enable_claude_oauth_probe !== true -> skipped (if missing) or unavailable (if stale/expired).
 *    - If enable_claude_oauth_probe === true -> invoke opt-in OAuth probe ONLY if explicit
 *      env/injected token exists and SQLite cooldown is inactive, persisting Retry-After immediately.
 */
export async function collectClaude({
  stateDir = null,
  db = null,
  env = process.env,
  config = null,
  now = Date.now,
  fetchFn = globalThis.fetch,
  oauthToken = null,
  timeoutMs = CLAUDE_OAUTH_TIMEOUT_MS,
  maxBytes = CLAUDE_OAUTH_MAX_BYTES,
  previousFailures = 0,
} = {}) {
  const resolvedStateDir = ensureSafeStateDir(stateDir || defaultQuotaStateDir(env));
  const nowMs = Math.trunc(now());

  let cached = null;
  try {
    cached = readClaudeStatusLineCache(resolvedStateDir);
  } catch {
    return buildClaudeErrorResult({
      status: "error",
      message: "Invalid or unsafe claude-statusline.json",
      nowMs,
      previousFailures,
      sourceTier: "tier2_telemetry",
    });
  }

  const existingState = await readClaudeCollectorState(resolvedStateDir, db);
  const activeOAuthCooldown = Boolean(existingState && existingState.retry_at_ms > nowMs);

  let passiveUnavailableReason = null;
  let fallbackObservedAtMs = null;
  let passiveExtra = null;

  if (cached) {
    const observedAtMs = cached.record.observed_at_ms;
    const isAgeStale = nowMs - observedAtMs > MAX_CLAUDE_STATUSLINE_AGE_MS;
    const filtered = filterExpiredClaudeWindows(cached.record, nowMs);

    if (!isAgeStale && filtered.hasUsableWindow) {
      return {
        provider: "claude",
        skipped: false,
        status: "ok",
        error: null,
        retryAtMs: activeOAuthCooldown ? existingState.retry_at_ms : 0,
        retryReason: activeOAuthCooldown
          ? existingState.retry_reason || "cooldown_active"
          : null,
        preserveCooldown: true,
        collectorPersisted: activeOAuthCooldown,
        snapshots: [
          claudeTelemetryToSnapshot(filtered.record, {
            sourceTier: "tier2_telemetry",
            mtimeMs: cached.mtimeMs,
          }),
        ],
      };
    }

    fallbackObservedAtMs = observedAtMs;
    passiveUnavailableReason = isAgeStale
      ? `Claude passive statusLine telemetry is stale (>${Math.round(MAX_CLAUDE_STATUSLINE_AGE_MS / 60_000)}m old)`
      : "Claude passive statusLine windows have expired";
    passiveExtra = {
      observed_at_ms: observedAtMs,
      received_at_ms: observedAtMs,
      statusline_mtime_ms: cached.mtimeMs,
      stale_or_expired: true,
    };
  }

  if (config?.enable_claude_oauth_probe !== true) {
    if (cached) {
      const res = buildClaudeErrorResult({
        status: "unavailable",
        message: passiveUnavailableReason,
        nowMs,
        previousFailures,
        sourceTier: "tier2_telemetry",
        capturedAtMs: fallbackObservedAtMs,
        extra: passiveExtra,
      });
      if (activeOAuthCooldown) {
        res.retryAtMs = existingState.retry_at_ms;
        res.retryReason = existingState.retry_reason || "cooldown_active";
        res.preserveCooldown = true;
        res.collectorPersisted = true;
      }
      return res;
    }
    return {
      provider: "claude",
      skipped: true,
      status: "skipped",
      error: null,
      retryAtMs: activeOAuthCooldown ? existingState.retry_at_ms : 0,
      retryReason: activeOAuthCooldown
        ? existingState.retry_reason || "cooldown_active"
        : null,
      preserveCooldown: true,
      collectorPersisted: activeOAuthCooldown,
      snapshots: [],
    };
  }

  // Credential boundary: NEVER read ~/.claude/.credentials.json; require explicit token.
  const token =
    typeof oauthToken === "string" && oauthToken.trim()
      ? oauthToken.trim()
      : typeof env?.CLAUDE_OAUTH_ACCESS_TOKEN === "string"
        ? env.CLAUDE_OAUTH_ACCESS_TOKEN.trim()
        : "";

  if (!token) {
    const res = buildClaudeErrorResult({
      status: "unavailable",
      message: passiveUnavailableReason
        ? `${passiveUnavailableReason}; CLAUDE_OAUTH_ACCESS_TOKEN is not set`
        : "Claude OAuth probe enabled but CLAUDE_OAUTH_ACCESS_TOKEN is not set",
      nowMs,
      previousFailures,
      sourceTier: "tier3_oauth_optin",
      capturedAtMs: fallbackObservedAtMs,
      extra: passiveExtra,
    });
    if (activeOAuthCooldown) {
      res.retryAtMs = existingState.retry_at_ms;
      res.retryReason = existingState.retry_reason || "cooldown_active";
      res.preserveCooldown = true;
      res.collectorPersisted = true;
    }
    return res;
  }

  if (activeOAuthCooldown) {
    return {
      provider: "claude",
      skipped: false,
      status: "unavailable",
      error: existingState.last_error || "Claude OAuth probe in Retry-After cooldown",
      retryAtMs: existingState.retry_at_ms,
      retryReason: existingState.retry_reason || "cooldown_active",
      preserveCooldown: true,
      collectorPersisted: true,
      snapshots: [
        normalizeSnapshot({
          provider: "claude",
          pool_id: "claude:default",
          pool_label: "Claude Code",
          account_label: null,
          source_tier: "tier3_oauth_optin",
          precision: "exact",
          w5: null,
          w7: null,
          w30: null,
          balance_amount: null,
          balance_currency: null,
          raw_status: "unavailable",
          error_message:
            existingState.last_error || "Claude OAuth probe in Retry-After cooldown",
          captured_at_ms:
            fallbackObservedAtMs ?? existingState.last_attempt_at_ms ?? null,
          extra: passiveExtra,
        }),
      ],
    };
  }

  let response;
  const timeoutSig = AbortSignal.timeout(timeoutMs);
  try {
    response = await fetchFn(CLAUDE_OAUTH_USAGE_URL, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        "anthropic-beta": "oauth-2025-04-20",
        "User-Agent": "claude-code/2.1.0",
        Accept: "application/json",
      },
      redirect: "error",
      signal: timeoutSig,
    });
  } catch (err) {
    const completedAtMs = Math.trunc(now());
    const isTimeout = err?.name === "TimeoutError" || timeoutSig.aborted;
    return buildClaudeErrorResult({
      status: "error",
      message: isTimeout
        ? "Claude OAuth usage request timed out"
        : `Claude OAuth usage request failed: ${err?.message || "network error"}`,
      nowMs: completedAtMs,
      previousFailures,
      token,
      sourceTier: "tier3_oauth_optin",
      capturedAtMs: fallbackObservedAtMs ?? completedAtMs,
    });
  }

  const completedAtMs = Math.trunc(now());

  if (!response.ok) {
    const retryAfterMs = parseRetryAfterMs(
      response.headers?.get?.("retry-after"),
      completedAtMs
    );
    const hasRetryAfter =
      typeof retryAfterMs === "number" &&
      Number.isFinite(retryAfterMs) &&
      retryAfterMs > 0;
    await response.body?.cancel?.().catch(() => {});

    let errRes;
    if (response.status === 429) {
      errRes = buildClaudeErrorResult({
        status: "rate_limited",
        message: "Claude OAuth usage request rate-limited (HTTP 429)",
        nowMs: completedAtMs,
        previousFailures,
        cooldown: true,
        baseMs: 60_000,
        retryAfterMs,
        retryReason: "http_429",
        token,
        sourceTier: "tier3_oauth_optin",
      });
    } else if (response.status === 401 || response.status === 403) {
      errRes = buildClaudeErrorResult({
        status: "unavailable",
        message: `Claude OAuth token rejected (HTTP ${response.status})`,
        nowMs: completedAtMs,
        previousFailures,
        cooldown: true,
        baseMs: 300_000,
        retryAfterMs,
        retryReason: `http_${response.status}`,
        token,
        sourceTier: "tier3_oauth_optin",
      });
    } else if (response.status === 503) {
      errRes = buildClaudeErrorResult({
        status: "error",
        message: "Claude OAuth usage endpoint unavailable (HTTP 503)",
        nowMs: completedAtMs,
        previousFailures,
        cooldown: true,
        baseMs: 60_000,
        retryAfterMs,
        retryReason: hasRetryAfter ? "http_503_retry_after" : "http_503",
        token,
        sourceTier: "tier3_oauth_optin",
      });
    } else {
      errRes = buildClaudeErrorResult({
        status: "error",
        message: `Claude OAuth usage endpoint returned HTTP ${response.status}`,
        nowMs: completedAtMs,
        previousFailures,
        cooldown: false,
        retryAfterMs,
        retryReason: hasRetryAfter ? `http_${response.status}_retry_after` : null,
        token,
        sourceTier: "tier3_oauth_optin",
      });
    }

    if (errRes.retryAtMs > 0) {
      await persistClaudeCooldownImmediate({
        db,
        stateDir: resolvedStateDir,
        status: errRes.status,
        error: errRes.error,
        nowMs: completedAtMs,
        retryAtMs: errRes.retryAtMs,
        retryReason: errRes.retryReason,
      });
      errRes.collectorPersisted = true;
    }
    return errRes;
  }

  let payload;
  try {
    payload = await readBoundedJsonResponse(response, maxBytes);
  } catch {
    return buildClaudeErrorResult({
      status: "error",
      message: "Claude OAuth usage returned malformed or oversized JSON",
      nowMs: completedAtMs,
      previousFailures,
      token,
      sourceTier: "tier3_oauth_optin",
    });
  }

  let record;
  try {
    record = sanitizeClaudeStatusLinePayload(payload, completedAtMs);
  } catch {
    return buildClaudeErrorResult({
      status: "error",
      message: "Claude OAuth usage returned an unexpected schema",
      nowMs: completedAtMs,
      previousFailures,
      token,
      sourceTier: "tier3_oauth_optin",
    });
  }

  await persistClaudeCooldownImmediate({
    db,
    stateDir: resolvedStateDir,
    status: "ok",
    error: null,
    nowMs: completedAtMs,
    retryAtMs: 0,
    retryReason: null,
  });

  return {
    provider: "claude",
    skipped: false,
    status: "ok",
    error: null,
    retryAtMs: 0,
    retryReason: null,
    collectorPersisted: true,
    snapshots: [
      claudeTelemetryToSnapshot(record, {
        sourceTier: "tier3_oauth_optin",
      }),
    ],
  };
}

// Canonical window normalization, validation, sanitization, and backoff helpers.

export const VALID_PRECISIONS = Object.freeze([
  "exact",
  "estimated",
  "telemetry_only",
]);

export const VALID_SOURCE_TIERS = Object.freeze([
  "tier1_native",
  "tier2_telemetry",
  "tier3_oauth_optin",
  "manual_budget",
]);

export const VALID_RAW_STATUSES = Object.freeze([
  "ok",
  "unavailable",
  "rate_limited",
  "error",
  "skipped",
]);

export const WINDOW_MINUTES = Object.freeze({
  w5: 300,
  w7: 10080,
  w30: 43200,
});

export const MAX_RETRY_AFTER_MS = 24 * 60 * 60 * 1000;

/**
 * Clamp a numeric percentage into [0, 100] rounded to one decimal place.
 */
export function clampPct(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return null;
  }
  const clamped = Math.min(100, Math.max(0, value));
  return Math.round(clamped * 10) / 10;
}

/**
 * Redact token-like secrets and normalize diagnostic text length for safe storage.
 */
export function sanitizeErrorMessage(input, maxLen = 240) {
  if (input === null || input === undefined) {
    return null;
  }
  let text = String(input);
  if (!text.trim()) {
    return null;
  }
  text = text
    .replace(/((?:Bearer\s+)+)\S+/gi, "$1[REDACTED]")
    .replace(/\bsk-[A-Za-z0-9._-]+/g, "[REDACTED]")
    .replace(/\bgh[pousr]_[A-Za-z0-9_]+/g, "[REDACTED]")
    .replace(/\bgithub_pat_[A-Za-z0-9_]+/g, "[REDACTED]")
    .replace(/\bglpat-[A-Za-z0-9_-]+/g, "[REDACTED]")
    .replace(/x-access-token:[^\s]+/gi, "x-access-token:[REDACTED]")
    .replace(/oauth2:[^\s@]+/gi, "oauth2:[REDACTED]")
    .replace(/(https?:\/\/[^:@/\s]+:)[^@/\s]+@/gi, "$1[REDACTED]@")
    .replace(
      /([?&]?(?:token|api[_-]?key|access_token|secret)\s*[=:]\s*)[^\s&'"]+/gi,
      "$1[REDACTED]"
    )
    .replace(/\s+/g, " ")
    .trim();

  if (!text) {
    return null;
  }
  if (maxLen > 3 && text.length > maxLen) {
    return `${text.slice(0, maxLen - 3)}...`;
  }
  return text.slice(0, maxLen);
}

/**
 * Parse RFC 9110 Retry-After (delta-seconds or HTTP-date) into milliseconds.
 * Server-supplied deadlines are preserved without an artificial 24h ceiling unless
 * an explicit `maxMs` cap is provided by the caller.
 */
export function parseRetryAfterMs(
  value,
  nowMs = Date.now(),
  maxMs = null
) {
  if (value === null || value === undefined) {
    return null;
  }
  let delayMs = NaN;
  if (typeof value === "number") {
    delayMs = Number.isFinite(value) ? value * 1000 : NaN;
  } else {
    const trimmed = String(value).trim();
    if (!trimmed) {
      return null;
    }
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      delayMs = Number(trimmed) * 1000;
    } else {
      const parsedDate = Date.parse(trimmed);
      delayMs = Number.isFinite(parsedDate) ? parsedDate - nowMs : NaN;
    }
  }
  if (!Number.isFinite(delayMs) || delayMs <= 0) {
    return null;
  }
  const ceilMs = Math.ceil(delayMs);
  if (typeof maxMs === "number" && Number.isFinite(maxMs) && maxMs > 0) {
    return Math.min(maxMs, ceilMs);
  }
  return ceilMs;
}

/**
 * Compute bounded exponential backoff while strictly honoring any larger server Retry-After delay.
 */
export function computeExponentialBackoffMs(
  consecutiveFailures,
  { baseMs = 60_000, maxMs = MAX_RETRY_AFTER_MS, retryAfterMs = null } = {}
) {
  const failures = Math.max(0, Math.floor(Number(consecutiveFailures) || 0));
  const exp = Math.min(failures, 6);
  const backoff = Math.min(maxMs, baseMs * 2 ** exp);
  if (
    typeof retryAfterMs === "number" &&
    Number.isFinite(retryAfterMs) &&
    retryAfterMs > 0
  ) {
    return Math.max(backoff, Math.ceil(retryAfterMs));
  }
  return backoff;
}

/**
 * Parse an RFC3339/ISO timestamp or epoch value into epoch milliseconds.
 */
export function parseTimestampMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    if (value <= 0) return null;
    return value < 10_000_000_000 ? Math.trunc(value * 1000) : Math.trunc(value);
  }
  if (typeof value !== "string" || !value.trim()) {
    return null;
  }
  const trimmed = value.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    return parseTimestampMs(Number(trimmed));
  }
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return null;
  }
  return Math.trunc(parsed);
}

/**
 * Detect Antigravity's standby full-pool sentinel (100% remaining at Unix epoch 0).
 */
export function isStandbyInactiveWindow(remainingFraction, resetTime) {
  if (
    typeof remainingFraction !== "number" ||
    !Number.isFinite(remainingFraction) ||
    Math.abs(remainingFraction - 1) >= 1e-9
  ) {
    return false;
  }
  if (resetTime === "1970-01-01T00:00:00Z") {
    return true;
  }
  if (typeof resetTime === "string" && resetTime.trim()) {
    const parsed = Date.parse(resetTime.trim());
    return Number.isFinite(parsed) && parsed === 0;
  }
  return false;
}

/**
 * Normalize a single quota window (5h, 7d, or 30d).
 */
export function normalizeWindow(win, defaultWindowMins) {
  if (!win || typeof win !== "object") {
    return null;
  }
  const windowMins =
    typeof win.window_mins === "number" &&
    Number.isFinite(win.window_mins) &&
    win.window_mins > 0
      ? Math.trunc(win.window_mins)
      : defaultWindowMins;

  if (win.inactive === 1 || win.inactive === true) {
    return {
      rem_pct: 100,
      used_pct: 0,
      reset_at_ms: null,
      window_mins: windowMins,
      inactive: 1,
    };
  }

  let remPct = null;
  if (typeof win.rem_pct === "number" && Number.isFinite(win.rem_pct)) {
    remPct = clampPct(win.rem_pct);
  } else if (typeof win.used_pct === "number" && Number.isFinite(win.used_pct)) {
    remPct = clampPct(100 - win.used_pct);
  }
  if (remPct === null) {
    return null;
  }

  const usedPct = clampPct(100 - remPct);
  const resetAtMs =
    typeof win.reset_at_ms === "number" &&
    Number.isFinite(win.reset_at_ms) &&
    win.reset_at_ms > 0
      ? Math.trunc(win.reset_at_ms)
      : null;

  return {
    rem_pct: remPct,
    used_pct: usedPct,
    reset_at_ms: resetAtMs,
    window_mins: windowMins,
    inactive: 0,
  };
}

/**
 * Normalize a collector result into the canonical Phase 1 quota pool snapshot shape.
 */
export function normalizeSnapshot(raw) {
  if (!raw || typeof raw !== "object") {
    throw new Error("Snapshot payload must be an object");
  }
  const provider = String(raw.provider ?? "").trim().toLowerCase();
  if (!provider) {
    throw new Error("Snapshot provider is required");
  }
  const poolId = String(raw.pool_id ?? `${provider}:default`).trim();
  const poolLabel = String(raw.pool_label ?? poolId).trim();
  const accountLabel =
    raw.account_label !== null &&
    raw.account_label !== undefined &&
    String(raw.account_label).trim()
      ? String(raw.account_label).trim()
      : null;

  const sourceTier = VALID_SOURCE_TIERS.includes(raw.source_tier)
    ? raw.source_tier
    : "tier1_native";
  const precision = VALID_PRECISIONS.includes(raw.precision)
    ? raw.precision
    : "exact";
  const rawStatus = VALID_RAW_STATUSES.includes(raw.raw_status)
    ? raw.raw_status
    : "ok";

  const w5 = normalizeWindow(raw.w5, WINDOW_MINUTES.w5);
  const w7 = normalizeWindow(raw.w7, WINDOW_MINUTES.w7);
  const w30 = normalizeWindow(raw.w30, WINDOW_MINUTES.w30);

  const win5hInactive =
    w5 !== null ? w5.inactive : raw.win_5h_inactive ? 1 : 0;

  const balanceAmount =
    typeof raw.balance_amount === "number" && Number.isFinite(raw.balance_amount)
      ? Math.round(raw.balance_amount * 10000) / 10000
      : null;

  const currencyText =
    typeof raw.balance_currency === "string"
      ? raw.balance_currency.trim().toUpperCase()
      : "";
  const balanceCurrency = /^[A-Z]{3}$/.test(currencyText) ? currencyText : null;

  const errorMessage = sanitizeErrorMessage(raw.error_message);
  const capturedAtMs =
    typeof raw.captured_at_ms === "number" &&
    Number.isFinite(raw.captured_at_ms) &&
    raw.captured_at_ms > 0
      ? Math.trunc(raw.captured_at_ms)
      : null;
  const extra =
    raw.extra && typeof raw.extra === "object" && !Array.isArray(raw.extra)
      ? raw.extra
      : null;

  return {
    provider,
    pool_id: poolId,
    pool_label: poolLabel,
    account_label: accountLabel,
    source_tier: sourceTier,
    precision,
    w5,
    w7,
    w30,
    win_5h_inactive: win5hInactive,
    balance_amount: balanceAmount,
    balance_currency: balanceCurrency,
    raw_status: rawStatus,
    error_message: errorMessage,
    ...(capturedAtMs !== null ? { captured_at_ms: capturedAtMs } : {}),
    extra,
  };
}

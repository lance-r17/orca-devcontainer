// HTTP server for :6771 (GET /, /health, /api/state; POST /mcp, /statusline/claude).

import crypto from "node:crypto";
import http from "node:http";
import { ingestClaudeStatusLine } from "./adapters/claude.mjs";
import { collectQuota } from "./cache.mjs";
import {
  loadHttpEnvFile,
  normalizeAllowedHosts,
  parseHostHeaderValue,
} from "./http-env.mjs";
import {
  MAX_MCP_BATCH_SIZE,
  MAX_MCP_LINE_BYTES,
  QUOTA_VERSION,
  handleMcpMessage,
} from "./mcp.mjs";
import { sanitizeErrorMessage } from "./normalize.mjs";
import {
  VALID_TASK_ROLES,
  VALID_TASK_SIZES,
  calibratePoolTaskDelta,
  evaluateRecommendation,
  validateTaskRole,
  validateTaskSize,
} from "./router.mjs";
import {
  VALID_LATCH_REASON_CODES,
  VALID_LATCH_SOURCES,
  VALID_LATCH_WINDOWS,
  defaultQuotaStateDir,
  formatLatchStaticReason,
  getLatestSnapshots,
  getMonthlySpendUsd,
  listTaskRunsSince,
  listTelemetrySince,
  openQuotaStore,
  readQuotaConfig,
  withQuotaStore,
} from "./store.mjs";
import { renderDashboardHtml, renderLoginHtml } from "./ui.mjs";

export const DEFAULT_QUOTA_PORT = 6771;
export const DEFAULT_QUOTA_HOST = "127.0.0.1";
export const MIN_HTTP_AUTH_TOKEN_LEN = 16;
export const MAX_MCP_HTTP_BODY_BYTES = MAX_MCP_LINE_BYTES; // 1 MiB
export const MAX_STATUSLINE_BODY_BYTES = 64 * 1024; // 64 KiB
export const MAX_AUTH_LOGIN_BODY_BYTES = 4 * 1024; // 4 KiB
export const AUTH_RATE_LIMIT_MAX_FAILURES = 5;
export const AUTH_RATE_LIMIT_WINDOW_MS = 60_000;
export const MAX_AUTH_RATE_LIMIT_KEYS = 256;
export const HTTP_BODY_TIMEOUT_MS = 15_000;
export const SESSION_COOKIE_NAME = "quota_session";
export const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
export const MAX_DASHBOARD_SESSIONS = 64;

const ALLOWED_HTTP_PROVIDERS = new Set([
  "antigravity",
  "claude",
  "codex",
  "copilot",
  "deepseek",
  "kimi",
  "openrouter",
]);
const ALLOWED_HTTP_SIZES = new Set(["S", "M", "L", "XL"]);
const ALLOWED_HTTP_ROLES = new Set(["coding", "reasoning", "audit", "design", "fast"]);
const ALLOWED_HTTP_OUTCOMES = new Set(["success", "usage_limited", "failed"]);
const ALLOWED_LATCH_WINDOWS = new Set(VALID_LATCH_WINDOWS);
const ALLOWED_LATCH_REASONS = new Set(VALID_LATCH_REASON_CODES);
const ALLOWED_LATCH_SOURCES = new Set(VALID_LATCH_SOURCES);
const ALLOWED_HTTP_EFFORTS = new Set(["low", "medium", "high", "max", "minimal", "none"]);
const ALLOWED_HTTP_CALLERS = new Set([
  "antigravity",
  "agy",
  "claude",
  "codex",
  "copilot",
  "deepseek",
  "kimi",
  "kimi-coding",
  "openrouter",
  "orca",
  "pi",
  "quota",
]);
const SAFE_KNOWN_MODEL_RE =
  /^(?:(?:antigravity|anthropic|claude|openai|codex|copilot|deepseek|google|gemini|kimi|kimi-coding|moonshot|openrouter|meta|mistral|xai)\/)?(?:gemini|claude|gpt|o[134]|codex|copilot|deepseek|kimi|moonshot|k2|k3|openrouter|sonnet|opus|haiku|llama|qwen|mistral|grok|auto)[a-zA-Z0-9._-]{0,63}$/i;

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const KNOWN_ROOT_PATH_RE =
  /(~|\/(?:home|root|tmp|var|etc|usr|opt|workspaces|Users|private))(?:\/[^\s'",)}\]]+)+/g;
const MULTI_SEG_ABS_PATH_RE = /(^|[\s(:=])\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+/g;
const HTML_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";

function usageError(message) {
  const err = new Error(message);
  err.isUsageError = true;
  return err;
}

/**
 * Return true iff `host` refers to loopback (127.0.0.1, ::1, or localhost).
 */
export function isLoopbackHost(host) {
  const norm = String(host ?? "")
    .trim()
    .replace(/^\[(.*)\]$/, "$1")
    .toLowerCase();
  return norm === "127.0.0.1" || norm === "::1" || norm === "localhost";
}

function isLoopbackRemoteAddress(remoteAddress) {
  const norm = String(remoteAddress ?? "").trim().toLowerCase();
  return (
    norm === "127.0.0.1" ||
    norm === "::1" ||
    norm === "::ffff:127.0.0.1"
  );
}

/**
 * Validate auth token policy: non-loopback binds require >= 16 char secret.
 */
export function validateAuthTokenConfig(host, rawToken) {
  const hasToken =
    rawToken !== null && rawToken !== undefined && String(rawToken) !== "";
  if (!hasToken) {
    if (!isLoopbackHost(host)) {
      throw usageError(
        `Refusing non-loopback bind on '${host}' without QUOTA_HTTP_TOKEN or --auth-token (>= ${MIN_HTTP_AUTH_TOKEN_LEN} chars)`
      );
    }
    return null;
  }
  const token = String(rawToken);
  if (
    token.length < MIN_HTTP_AUTH_TOKEN_LEN ||
    // oxlint-disable-next-line no-control-regex -- intentional ASCII control-char rejection
    /[\s\x00-\x1f\x7f]/.test(token)
  ) {
    throw usageError(
      `HTTP auth token must contain no whitespace or control characters and be at least ${MIN_HTTP_AUTH_TOKEN_LEN} characters`
    );
  }
  return token;
}

function tokensMatch(providedToken, expectedToken) {
  if (
    typeof providedToken !== "string" ||
    typeof expectedToken !== "string" ||
    providedToken.length === 0 ||
    expectedToken.length === 0
  ) {
    return false;
  }
  const expectedDigest = crypto
    .createHash("sha256")
    .update(expectedToken, "utf8")
    .digest();
  const providedDigest = crypto
    .createHash("sha256")
    .update(providedToken, "utf8")
    .digest();
  return crypto.timingSafeEqual(expectedDigest, providedDigest);
}

function isAuthorizedBearer(req, expectedToken) {
  if (!expectedToken) return true;
  const authHeader = req.headers?.authorization;
  if (typeof authHeader !== "string") return false;
  const match = authHeader.match(/^Bearer\s+(\S+)$/i);
  if (!match) return false;
  return tokensMatch(match[1], expectedToken);
}

function acceptsHtml(req) {
  const rawAccept = Array.isArray(req.headers?.accept)
    ? req.headers.accept.join(",")
    : req.headers?.accept;
  if (typeof rawAccept !== "string" || !rawAccept.trim()) return false;
  for (const item of rawAccept.split(",")) {
    const parts = item.split(";").map((s) => s.trim());
    const mediaType = (parts[0] || "").toLowerCase();
    if (mediaType !== "text/html") continue;
    let q = 1;
    let invalidQ = false;
    for (let i = 1; i < parts.length; i++) {
      const m = parts[i].match(/^q\s*=\s*(.+)$/i);
      if (!m) continue;
      const parsedQ = Number(m[1]);
      if (!Number.isFinite(parsedQ) || parsedQ <= 0 || parsedQ > 1) {
        invalidQ = true;
      } else {
        q = parsedQ;
      }
    }
    if (!invalidQ && q > 0) return true;
  }
  return false;
}

function hasSessionCookie(req) {
  const rawCookie = Array.isArray(req.headers?.cookie)
    ? req.headers.cookie.join(";")
    : req.headers?.cookie;
  if (typeof rawCookie !== "string" || !rawCookie.trim()) return false;
  for (const part of rawCookie.split(";")) {
    const eq = part.indexOf("=");
    const name = (eq >= 0 ? part.slice(0, eq) : part).trim();
    if (name === SESSION_COOKIE_NAME) return true;
  }
  return false;
}

function parseSessionCookie(req) {
  const rawCookie = Array.isArray(req.headers?.cookie)
    ? req.headers.cookie.join(";")
    : req.headers?.cookie;
  if (typeof rawCookie !== "string" || !rawCookie.trim()) return null;
  const parts = rawCookie.split(";");
  for (const part of parts) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    if (name !== SESSION_COOKIE_NAME) continue;
    const val = part.slice(eq + 1).trim();
    if (/^[A-Za-z0-9_-]{32,128}$/.test(val)) {
      return val;
    }
    return null;
  }
  return null;
}

function isHttpsRequest(req) {
  if (req.socket?.encrypted) return true;
  if (!isLoopbackRemoteAddress(req.socket?.remoteAddress)) return false;
  const proto = String(req.headers?.["x-forwarded-proto"] || "")
    .split(",")[0]
    .trim()
    .toLowerCase();
  return proto === "https";
}

/**
 * Validate the HTTP Host header against trusted loopback, bound host, or QUOTA_ALLOWED_HOSTS.
 * On loopback binds, non-loopback QUOTA_ALLOWED_HOSTS entries are honored ONLY when authEnabled is true.
 */
export function isAllowedHostHeader(
  req,
  {
    bindHost = DEFAULT_QUOTA_HOST,
    boundPort = DEFAULT_QUOTA_PORT,
    allowedHosts = [],
    authEnabled = false,
  } = {}
) {
  const hostHeader = req.headers?.host;
  if (typeof hostHeader !== "string") return false;
  const parsed = parseHostHeaderValue(hostHeader);
  if (!parsed) return false;

  const expectedPort = Number(boundPort) || DEFAULT_QUOTA_PORT;
  if (parsed.port !== null && parsed.port !== expectedPort) return false;
  if (parsed.port === null && expectedPort !== 80) return false;

  if (isLoopbackHost(parsed.hostname)) {
    return true;
  }
  if (isLoopbackHost(bindHost)) {
    if (!authEnabled) {
      return false;
    }
  } else {
    const normalizedBind = String(bindHost)
      .trim()
      .replace(/^\[(.*)\]$/, "$1")
      .toLowerCase();
    if (
      normalizedBind !== "0.0.0.0" &&
      normalizedBind !== "::" &&
      parsed.hostname === normalizedBind
    ) {
      return true;
    }
  }

  const normalizedAllowed = Array.isArray(allowedHosts)
    ? allowedHosts
        .map((entry) =>
          typeof entry === "string" ? parseHostHeaderValue(entry) : entry
        )
        .filter((entry) => entry && typeof entry.hostname === "string")
    : normalizeAllowedHosts(allowedHosts);

  for (const allowed of normalizedAllowed) {
    if (allowed.hostname !== parsed.hostname) continue;
    if (allowed.port === null || allowed.port === expectedPort) {
      return true;
    }
  }
  return false;
}

function securityHeaders(extraHeaders = {}) {
  return {
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
    "Cache-Control": "no-store",
    ...extraHeaders,
  };
}

const ALLOWED_SERVE_LOG_LEVELS = new Set(["info", "warn", "error", "fatal"]);
const ALLOWED_SERVE_EVENT_IDS = new Set([
  "server_started",
  "server_startup_error",
  "request_error",
  "server_runtime_error",
  "signal_ignored",
  "signal_shutdown",
  "server_closed",
  "fatal_uncaught_exception",
  "fatal_unhandled_rejection",
]);
const ALLOWED_SERVE_SIGNALS = new Set([
  "SIGHUP",
  "SIGINT",
  "SIGTERM",
  "SIGQUIT",
  "SIGPIPE",
]);
const ALLOWED_SERVE_ERROR_CODES = new Set([
  "EACCES",
  "EADDRINUSE",
  "EADDRNOTAVAIL",
  "EAGAIN",
  "EBADF",
  "ECONNABORTED",
  "ECONNREFUSED",
  "ECONNRESET",
  "EEXIST",
  "EFAULT",
  "EFBIG",
  "EINTR",
  "EINVAL",
  "EIO",
  "EISDIR",
  "ELOOP",
  "EMFILE",
  "ENFILE",
  "ENOENT",
  "ENOMEM",
  "ENOSPC",
  "ENOTDIR",
  "ENOTFOUND",
  "EPERM",
  "EPIPE",
  "EROFS",
  "ESRCH",
  "ETIMEDOUT",
  "ERR_HTTP_HEADERS_SENT",
  "ERR_HTTP_INVALID_HEADER_VALUE",
  "ERR_INVALID_ARG_TYPE",
  "ERR_INVALID_URL",
  "ERR_SOCKET_CLOSED",
  "ERR_STREAM_DESTROYED",
  "ERR_STREAM_WRITE_AFTER_END",
  "ERR_UNHANDLED_ERROR",
  "SQLITE_BUSY",
  "SQLITE_CANTOPEN",
  "SQLITE_CORRUPT",
  "SQLITE_FULL",
  "SQLITE_IOERR",
  "SQLITE_LOCKED",
  "SQLITE_NOMEM",
  "SQLITE_PERM",
  "SQLITE_READONLY",
  "SQLITE_CONSTRAINT",
]);

export function normalizeAllowlistedErrorCode(err) {
  try {
    const rawCode = err && typeof err === "object" ? err.code : null;
    if (typeof rawCode === "string" && ALLOWED_SERVE_ERROR_CODES.has(rawCode)) {
      return rawCode;
    }
  } catch {
    // Ignore hostile or inaccessible error properties.
  }
  return "UNKNOWN";
}

export function normalizeAllowlistedSignal(sig) {
  return typeof sig === "string" && ALLOWED_SERVE_SIGNALS.has(sig) ? sig : "UNKNOWN";
}

export function formatServeEvent({
  level = "info",
  event = "server_runtime_error",
  pid = process.pid,
  port = undefined,
  auth = undefined,
  signal = undefined,
  errorCode = undefined,
  statusCode = undefined,
} = {}) {
  const safeLevel = ALLOWED_SERVE_LOG_LEVELS.has(level) ? level : "error";
  const safeEvent = ALLOWED_SERVE_EVENT_IDS.has(event)
    ? event
    : "server_runtime_error";
  const parts = [`event=${safeEvent}`];
  if (Number.isInteger(pid) && pid > 0) {
    parts.push(`pid=${pid}`);
  }
  if (Number.isInteger(port) && port >= 1 && port <= 65535) {
    parts.push(`port=${port}`);
  }
  if (typeof auth === "boolean") {
    parts.push(`auth=${auth ? "on" : "off"}`);
  }
  if (Number.isInteger(statusCode) && statusCode >= 100 && statusCode <= 599) {
    parts.push(`status=${statusCode}`);
  }
  if (signal !== undefined) {
    parts.push(`signal=${normalizeAllowlistedSignal(signal)}`);
  }
  if (errorCode !== undefined) {
    const normalizedCode =
      typeof errorCode === "string" && ALLOWED_SERVE_ERROR_CODES.has(errorCode)
        ? errorCode
        : "UNKNOWN";
    parts.push(`code=${normalizedCode}`);
  }
  return `[${new Date().toISOString()}] [quota-serve] ${safeLevel}: ${parts.join(" ")}\n`;
}

export function logServeEvent(
  fields,
  { write = (line) => process.stderr.write(line) } = {}
) {
  const line = formatServeEvent(fields);
  write(line);
  return line;
}

/**
 * Distinguish HTTP server liveness from provider quota failures.
 * Expected unauthenticated 401 on protected routes when QUOTA_HTTP_TOKEN is active
 * proves the HTTP server is live and enforcing auth.
 */
export function classifyHttpLiveness({ statusCode, pathname = "/health", body = null } = {}) {
  if (typeof statusCode !== "number" || !Number.isInteger(statusCode)) {
    return { http_live: false, reason: "unreachable" };
  }
  if (statusCode >= 500) {
    return { http_live: false, reason: `server_error_${statusCode}` };
  }
  if (pathname === "/health") {
    if (statusCode === 200 && body && body.ok === true && body.service === "quota-mcp") {
      return { http_live: true, reason: "health_ok" };
    }
    return { http_live: false, reason: "unhealthy_response" };
  }
  if (statusCode === 401) {
    return { http_live: true, reason: "auth_required" };
  }
  if (statusCode === 403) {
    return { http_live: true, reason: "forbidden_request" };
  }
  if (statusCode >= 200 && statusCode < 400) {
    return { http_live: true, reason: "ok" };
  }
  return { http_live: true, reason: `client_error_${statusCode}` };
}

function sendJson(res, statusCode, data, extraHeaders = {}) {
  if (res.headersSent || res.writableEnded || res.destroyed) {
    try {
      res.destroy();
    } catch {
      // Ignore socket teardown errors.
    }
    return;
  }
  const payload = JSON.stringify(data);
  res.writeHead(
    statusCode,
    securityHeaders({
      "Content-Type": "application/json; charset=utf-8",
      ...extraHeaders,
    })
  );
  res.end(payload);
}

function sendHtml(res, statusCode, html, extraHeaders = {}) {
  if (res.headersSent || res.writableEnded || res.destroyed) {
    try {
      res.destroy();
    } catch {
      // Ignore socket teardown errors.
    }
    return;
  }
  res.writeHead(
    statusCode,
    securityHeaders({
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": HTML_CSP,
      ...extraHeaders,
    })
  );
  res.end(html);
}

function redactPublicText(input, maxLen = 240) {
  if (input === null || input === undefined) return null;
  let cleaned = sanitizeErrorMessage(String(input), 512);
  if (!cleaned) return null;
  cleaned = cleaned
    .replace(EMAIL_RE, "[REDACTED_EMAIL]")
    .replace(KNOWN_ROOT_PATH_RE, "[REDACTED_PATH]")
    .replace(MULTI_SEG_ABS_PATH_RE, "$1[REDACTED_PATH]");
  if (maxLen > 3 && cleaned.length > maxLen) {
    return `${cleaned.slice(0, maxLen - 3)}...`;
  }
  return cleaned.slice(0, maxLen);
}

function sanitizeProviderForHttp(rawProvider) {
  const norm = String(rawProvider ?? "").trim().toLowerCase();
  return ALLOWED_HTTP_PROVIDERS.has(norm) ? norm : "unknown";
}

function sanitizePoolIdForHttp(rawPoolId, rawProvider) {
  const raw = String(rawPoolId ?? "").trim();
  const colonIdx = raw.indexOf(":");
  if (colonIdx > 0) {
    const prov = raw.slice(0, colonIdx).trim().toLowerCase();
    const slug = raw.slice(colonIdx + 1).trim();
    if (ALLOWED_HTTP_PROVIDERS.has(prov) && /^[a-z0-9._-]{1,48}$/i.test(slug)) {
      return `${prov}:${slug}`;
    }
  }
  return `${sanitizeProviderForHttp(rawProvider)}:unknown`;
}

function sanitizeModelForHttp(rawModel) {
  if (rawModel === null || rawModel === undefined) return "unknown";
  const cleaned = redactPublicText(String(rawModel).trim(), 96);
  if (!cleaned || cleaned.includes("[REDACTED")) return "unknown";
  return SAFE_KNOWN_MODEL_RE.test(cleaned) ? cleaned : "unknown";
}

function sanitizeRunIdForHttp(rawTaskId) {
  const raw = String(rawTaskId ?? "").trim();
  if (!raw) return "run";
  const digest = crypto.createHash("sha256").update(raw, "utf8").digest("hex").slice(0, 12);
  return `run_${digest}`;
}

function sanitizeCallerForHttp(rawCaller) {
  if (rawCaller === null || rawCaller === undefined) return null;
  const norm = String(rawCaller).trim().toLowerCase();
  return ALLOWED_HTTP_CALLERS.has(norm) ? norm : null;
}

function sanitizeEffortForHttp(rawEffort) {
  if (rawEffort === null || rawEffort === undefined) return null;
  const norm = String(rawEffort).trim().toLowerCase();
  return ALLOWED_HTTP_EFFORTS.has(norm) ? norm : null;
}

function sanitizeEnumForHttp(rawVal, allowedSet, fallback = null) {
  if (rawVal === null || rawVal === undefined) return fallback;
  const raw = String(rawVal).trim();
  return allowedSet.has(raw) ? raw : fallback;
}

function sanitizeGroupKeyForHttp(rawKey, groupBy) {
  const mode = String(groupBy ?? "model").trim().toLowerCase();
  if (mode === "task_size") {
    return sanitizeEnumForHttp(rawKey, ALLOWED_HTTP_SIZES, "unknown");
  }
  if (mode === "day") {
    const dayStr = String(rawKey ?? "").trim();
    return /^\d{4}-\d{2}-\d{2}$/.test(dayStr) ? dayStr : "unknown";
  }
  return sanitizeModelForHttp(rawKey);
}

function sanitizeExtraForHttp(extra) {
  if (!extra || typeof extra !== "object" || Array.isArray(extra)) return null;
  const out = {};
  if (typeof extra.observed_at_ms === "number" && Number.isFinite(extra.observed_at_ms)) {
    out.observed_at_ms = Math.trunc(extra.observed_at_ms);
  }
  if (typeof extra.received_at_ms === "number" && Number.isFinite(extra.received_at_ms)) {
    out.received_at_ms = Math.trunc(extra.received_at_ms);
  }
  if (extra.fable_weekly && typeof extra.fable_weekly === "object") {
    out.fable_weekly = {
      rem_pct: extra.fable_weekly.rem_pct ?? null,
      used_pct: extra.fable_weekly.used_pct ?? null,
      reset_at_ms: extra.fable_weekly.reset_at_ms ?? null,
      window_mins: extra.fable_weekly.window_mins ?? null,
      inactive: extra.fable_weekly.inactive ?? 0,
    };
  }
  if (extra.extra_usage && typeof extra.extra_usage === "object") {
    out.extra_usage = {
      enabled: Boolean(extra.extra_usage.enabled),
      used_pct: extra.extra_usage.used_pct ?? null,
      rem_pct: extra.extra_usage.rem_pct ?? null,
      spent: extra.extra_usage.spent ?? null,
      spend_limit: extra.extra_usage.spend_limit ?? null,
      balance: extra.extra_usage.balance ?? null,
      currency:
        typeof extra.extra_usage.currency === "string"
          ? extra.extra_usage.currency
          : null,
      reset_at_ms: extra.extra_usage.reset_at_ms ?? null,
    };
  }
  if (typeof extra.monthly_cap_usd === "number" && Number.isFinite(extra.monthly_cap_usd)) {
    out.monthly_cap_usd = extra.monthly_cap_usd;
  }
  if (typeof extra.monthly_spend_usd === "number" && Number.isFinite(extra.monthly_spend_usd)) {
    out.monthly_spend_usd = extra.monthly_spend_usd;
  }
  if (extra.stale_or_expired === true) {
    out.stale_or_expired = true;
  }
  if (typeof extra.has_positive_booster === "boolean") {
    out.has_positive_booster = extra.has_positive_booster;
  }
  return Object.keys(out).length > 0 ? out : null;
}

function sanitizeExhaustionLatchForHttp(latch) {
  if (!latch || typeof latch !== "object" || latch.active !== true) {
    return null;
  }
  const windowKind = sanitizeEnumForHttp(
    latch.window_kind,
    ALLOWED_LATCH_WINDOWS,
    null
  );
  const reasonCode = sanitizeEnumForHttp(
    latch.reason_code,
    ALLOWED_LATCH_REASONS,
    null
  );
  const source = sanitizeEnumForHttp(
    latch.source,
    ALLOWED_LATCH_SOURCES,
    null
  );
  if (!windowKind || !reasonCode || !source) {
    return null;
  }
  const cleanPosInt = (v) =>
    typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.trunc(v) : null;

  const primaryEffReset = cleanPosInt(latch.effective_reset_at_ms);

  let activeLatches = null;
  if (Array.isArray(latch.active_latches)) {
    activeLatches = [];
    for (const item of latch.active_latches) {
      if (!item || typeof item !== "object") continue;
      const wk = sanitizeEnumForHttp(item.window_kind, ALLOWED_LATCH_WINDOWS, null);
      const rc = sanitizeEnumForHttp(item.reason_code, ALLOWED_LATCH_REASONS, null);
      const src = sanitizeEnumForHttp(item.source, ALLOWED_LATCH_SOURCES, null);
      if (!wk || !rc || !src) continue;
      activeLatches.push({
        window_kind: wk,
        reason_code: rc,
        source: src,
        first_latched_at_ms: cleanPosInt(item.first_latched_at_ms),
        latched_at_ms: cleanPosInt(item.latched_at_ms),
        reset_at_ms: cleanPosInt(item.reset_at_ms),
        effective_reset_at_ms: cleanPosInt(item.effective_reset_at_ms),
      });
    }
  }

  let maxEffectiveReset = cleanPosInt(latch.max_effective_reset_at_ms);
  if (maxEffectiveReset === null) {
    const candidates = [];
    if (primaryEffReset !== null) candidates.push(primaryEffReset);
    if (activeLatches) {
      for (const item of activeLatches) {
        if (item.effective_reset_at_ms !== null) {
          candidates.push(item.effective_reset_at_ms);
        }
      }
    }
    if (candidates.length > 0) {
      maxEffectiveReset = Math.max(...candidates);
    }
  }

  const sanitizeNativeWindow = (win) => {
    if (!win || typeof win !== "object") return null;
    if (typeof win.rem_pct !== "number" || !Number.isFinite(win.rem_pct)) {
      return null;
    }
    return {
      rem_pct: Math.max(0, Math.min(100, Math.round(win.rem_pct * 10000) / 10000)),
      reset_at_ms: cleanPosInt(win.reset_at_ms),
      inactive: win.inactive ? 1 : 0,
    };
  };

  let nativeWindows = null;
  if (
    latch.native_windows &&
    typeof latch.native_windows === "object" &&
    !Array.isArray(latch.native_windows)
  ) {
    nativeWindows = {
      w5: sanitizeNativeWindow(latch.native_windows.w5),
      w7: sanitizeNativeWindow(latch.native_windows.w7),
      w30: sanitizeNativeWindow(latch.native_windows.w30),
    };
  }

  return {
    active: true,
    window_kind: windowKind,
    reason_code: reasonCode,
    source,
    first_latched_at_ms: cleanPosInt(latch.first_latched_at_ms),
    latched_at_ms: cleanPosInt(latch.latched_at_ms),
    reset_at_ms: cleanPosInt(latch.reset_at_ms),
    effective_reset_at_ms: primaryEffReset,
    ...(maxEffectiveReset !== null
      ? { max_effective_reset_at_ms: maxEffectiveReset }
      : {}),
    ...(activeLatches ? { active_latches: activeLatches } : {}),
    ...(nativeWindows ? { native_windows: nativeWindows } : {}),
  };
}

function sanitizePublicPool(pool) {
  const provider = sanitizeProviderForHttp(pool.provider);
  const poolId = sanitizePoolIdForHttp(pool.pool_id, provider);
  const cleanLatch = sanitizeExhaustionLatchForHttp(pool.exhaustion_latch);
  return {
    provider,
    pool_id: poolId,
    pool_label: redactPublicText(pool.pool_label, 96) || poolId,
    source_tier: pool.source_tier,
    precision: pool.precision,
    w5: pool.w5 ? { ...pool.w5 } : null,
    w7: pool.w7 ? { ...pool.w7 } : null,
    w30: pool.w30 ? { ...pool.w30 } : null,
    win_5h_inactive: pool.win_5h_inactive ? 1 : 0,
    balance_amount: pool.balance_amount ?? null,
    balance_currency: pool.balance_currency ?? null,
    raw_status: pool.raw_status,
    captured_at_ms: pool.captured_at_ms ?? pool.fetched_at_ms ?? null,
    fetched_at_ms: pool.fetched_at_ms ?? null,
    from_cache: Boolean(pool.from_cache),
    coalesced: Boolean(pool.coalesced),
    cooldown_active: Boolean(pool.cooldown_active),
    retry_at_ms: Number(pool.retry_at_ms || 0),
    extra: sanitizeExtraForHttp(pool.extra),
    ...(cleanLatch ? { exhaustion_latch: cleanLatch } : {}),
  };
}

function sanitizePublicCollectors(collectors) {
  const out = {};
  for (const [rawProvider, st] of Object.entries(collectors || {})) {
    const provider = String(rawProvider).trim().toLowerCase();
    if (!ALLOWED_HTTP_PROVIDERS.has(provider) || !st || typeof st !== "object") continue;
    out[provider] = {
      last_attempt_at_ms: st.last_attempt_at_ms ?? null,
      last_success_at_ms: st.last_success_at_ms ?? null,
      last_status: st.last_status || "unknown",
      consecutive_failures: Number(st.consecutive_failures || 0),
      retry_at_ms: Number(st.retry_at_ms || 0),
      cooldown_active: Boolean(st.cooldown_active),
    };
  }
  return out;
}

function sanitizeCandidateForHttp(c) {
  if (!c || typeof c !== "object") return null;
  const provider = sanitizeProviderForHttp(c.provider);
  const poolId = sanitizePoolIdForHttp(c.pool_id, provider);
  return {
    provider,
    pool_id: poolId,
    pool_label: redactPublicText(c.pool_label, 96) || poolId,
    model: sanitizeModelForHttp(c.model),
    effort: sanitizeEffortForHttp(c.effort),
    degrade_mode: c.degrade_mode ?? "none",
    precision: c.precision ?? "exact",
    source_tier: c.source_tier ?? "tier1_native",
    win_5h_inactive: c.win_5h_inactive ? 1 : 0,
    rem_pct: c.rem_pct ? { ...c.rem_pct } : { w5: null, w7: null, w30: null },
    reset_at_ms: c.reset_at_ms
      ? { ...c.reset_at_ms }
      : { w5: null, w7: null, w30: null },
    est_delta: c.est_delta ? { ...c.est_delta } : null,
    calibration_samples: Number(c.calibration_samples || 0),
    p75_delta: c.p75_delta ? { ...c.p75_delta } : null,
    required_pct: c.required_pct ? { ...c.required_pct } : null,
    gate1_status: c.gate1_status || "pass",
    borderline_near_reset: Boolean(c.borderline_near_reset),
    score: c.score ?? 0,
    waste_urgency: c.waste_urgency ?? 0,
    pressure_5h: c.pressure_5h ?? null,
    pressure_7d: c.pressure_7d ?? null,
    pressure_30d: c.pressure_30d ?? null,
    capability_fit: c.capability_fit ?? 0,
    headroom_margin: c.headroom_margin ?? 0,
    is_preferred: Boolean(c.is_preferred),
    ...(typeof c.burn_reduction_pct === "number"
      ? { burn_reduction_pct: c.burn_reduction_pct }
      : {}),
    ...(typeof c.monthly_cap_usd === "number"
      ? { monthly_cap_usd: c.monthly_cap_usd }
      : {}),
    ...(typeof c.monthly_spend_usd === "number"
      ? { monthly_spend_usd: c.monthly_spend_usd }
      : {}),
    ...(typeof c.cap_remaining_pct === "number"
      ? { cap_remaining_pct: c.cap_remaining_pct }
      : {}),
  };
}

function sanitizeRejectedForHttp(r) {
  if (!r || typeof r !== "object") return null;
  const provider = sanitizeProviderForHttp(r.provider);
  const poolId = sanitizePoolIdForHttp(r.pool_id, provider);
  const status = r.gate1_status || "unavailable";
  const failing = Array.isArray(r.failing_windows) ? [...r.failing_windows] : [];
  const cleanLatch = sanitizeExhaustionLatchForHttp(r.exhaustion_latch);
  let safeReasons;
  if (status === "quota_latched") {
    if (cleanLatch) {
      safeReasons = [formatLatchStaticReason(cleanLatch)];
    } else if (failing[0] === "w7") {
      safeReasons = ["weekly quota exhausted (latched)"];
    } else if (failing[0] === "w5") {
      safeReasons = ["5h quota exhausted (latched)"];
    } else if (failing[0] === "w30") {
      safeReasons = ["monthly quota exhausted (latched)"];
    } else {
      safeReasons = ["quota exhausted (latched)"];
    }
  } else if (status === "opt_in_required") {
    safeReasons = ["overflow_api opt-in off"];
  } else if (status === "budget_cap_exhausted") {
    safeReasons = ["monthly budget cap exhausted"];
  } else if (status === "balance_exhausted") {
    safeReasons = ["API prepaid balance is $0.00"];
  } else if (status === "no_windows") {
    safeReasons = ["no active quota windows"];
  } else if (status === "unavailable") {
    safeReasons = ["pool unavailable"];
  } else if (failing.length > 0) {
    safeReasons = failing.map((w) => {
      const reqVal = r.required_pct?.[w];
      return reqVal !== null && reqVal !== undefined
        ? `${w} headroom below required ${reqVal}%`
        : `${w} headroom below required threshold`;
    });
  } else {
    safeReasons = ["gate 1 headroom blocked"];
  }

  return {
    provider,
    pool_id: poolId,
    pool_label: redactPublicText(r.pool_label, 96) || poolId,
    gate1_status: status,
    failing_windows: failing,
    required_pct: r.required_pct ? { ...r.required_pct } : null,
    reasons: safeReasons,
    ...(cleanLatch ? { exhaustion_latch: cleanLatch } : {}),
  };
}

function sanitizeRecommendationForHttp(rec) {
  if (!rec || typeof rec !== "object") return null;
  return {
    action: rec.action,
    degrade_level: Number(rec.degrade_level ?? 3),
    task_size: sanitizeEnumForHttp(rec.task_size, ALLOWED_HTTP_SIZES, "M"),
    task_role: sanitizeEnumForHttp(rec.task_role, ALLOWED_HTTP_ROLES, "coding"),
    caller: sanitizeCallerForHttp(rec.caller),
    preferred_agent: sanitizeCallerForHttp(rec.preferred_agent),
    preferred_agent_honored: Boolean(rec.preferred_agent_honored),
    allow_degrade: Boolean(rec.allow_degrade),
    borderline_near_reset: Boolean(rec.borderline_near_reset),
    selected: rec.selected ? sanitizeCandidateForHttp(rec.selected) : null,
    next_safe_at_ms: rec.next_safe_at_ms ?? null,
    next_safe_at_iso: rec.next_safe_at_iso ?? null,
    delay_minutes: rec.delay_minutes ?? null,
    candidates: Array.isArray(rec.candidates)
      ? rec.candidates.map(sanitizeCandidateForHttp).filter(Boolean)
      : [],
    rejected: Array.isArray(rec.rejected)
      ? rec.rejected.map(sanitizeRejectedForHttp).filter(Boolean)
      : [],
    evaluated_at_ms: Number(rec.evaluated_at_ms || 0),
  };
}

function sanitizeTaskRunForHttp(run) {
  if (!run || typeof run !== "object") return null;
  const provider = sanitizeProviderForHttp(run.provider);
  return {
    task_id: sanitizeRunIdForHttp(run.task_id),
    size_class: sanitizeEnumForHttp(run.size_class, ALLOWED_HTTP_SIZES, null),
    role: sanitizeEnumForHttp(run.role, ALLOWED_HTTP_ROLES, null),
    provider,
    pool_id: sanitizePoolIdForHttp(run.pool_id, provider),
    model: sanitizeModelForHttp(run.model),
    effort: sanitizeEffortForHttp(run.effort),
    caller: sanitizeCallerForHttp(run.caller),
    started_at_ms: run.started_at_ms ?? null,
    finished_at_ms: run.finished_at_ms ?? null,
    total_tokens: run.total_tokens ?? null,
    pre_rem_5h_pct: run.pre_rem_5h_pct ?? null,
    post_rem_5h_pct: run.post_rem_5h_pct ?? null,
    pre_rem_7d_pct: run.pre_rem_7d_pct ?? null,
    post_rem_7d_pct: run.post_rem_7d_pct ?? null,
    pre_rem_30d_pct: run.pre_rem_30d_pct ?? null,
    post_rem_30d_pct: run.post_rem_30d_pct ?? null,
    delta_5h_pct: run.delta_5h_pct ?? null,
    delta_7d_pct: run.delta_7d_pct ?? null,
    delta_30d_pct: run.delta_30d_pct ?? null,
    pre_reset_5h_at_ms: run.pre_reset_5h_at_ms ?? null,
    post_reset_5h_at_ms: run.post_reset_5h_at_ms ?? null,
    pre_reset_7d_at_ms: run.pre_reset_7d_at_ms ?? null,
    post_reset_7d_at_ms: run.post_reset_7d_at_ms ?? null,
    pre_reset_30d_at_ms: run.pre_reset_30d_at_ms ?? null,
    post_reset_30d_at_ms: run.post_reset_30d_at_ms ?? null,
    window_crossed: Number(run.window_crossed || 0),
    outcome: sanitizeEnumForHttp(run.outcome, ALLOWED_HTTP_OUTCOMES, null),
    estimated_usd: run.estimated_usd ?? null,
  };
}

/**
 * HTTP-only transport allowlist sanitizer for all 4 MCP tools (preserves stdio MCP unchanged).
 */
export function sanitizeHttpMcpToolPayload(toolName, payload) {
  if (!payload || typeof payload !== "object") return {};
  switch (toolName) {
    case "quota_status":
      return {
        collected_at_ms: Number(payload.collected_at_ms || 0),
        ttl_ms: Number(payload.ttl_ms || 0),
        fresh: Boolean(payload.fresh),
        pools: Array.isArray(payload.pools)
          ? payload.pools.map(sanitizePublicPool)
          : [],
        collectors: sanitizePublicCollectors(payload.collectors),
      };
    case "quota_recommend":
      return sanitizeRecommendationForHttp(payload) || {};
    case "quota_record_run": {
      const cleanLatch = payload.latch
        ? sanitizeExhaustionLatchForHttp({ active: true, ...payload.latch })
        : null;
      return {
        phase: payload.phase === "finish" ? "finish" : "start",
        snapshot_captured: Boolean(payload.snapshot_captured),
        ...(payload.snapshot_status !== undefined
          ? { snapshot_status: payload.snapshot_status }
          : {}),
        ...(payload.window_crossed !== undefined
          ? { window_crossed: Number(payload.window_crossed || 0) }
          : {}),
        ...(cleanLatch ? { latch: cleanLatch } : {}),
        ...(payload.latches_cleared !== undefined
          ? { latches_cleared: Number(payload.latches_cleared || 0) }
          : {}),
        run: sanitizeTaskRunForHttp(payload.run),
      };
    }
    case "quota_history": {
      const groupBy = ["model", "task_size", "day"].includes(payload.group_by)
        ? payload.group_by
        : "model";
      return {
        days: Number(payload.days || 30),
        group_by: groupBy,
        since_ms: Number(payload.since_ms || 0),
        totals: payload.totals ? { ...payload.totals } : {},
        groups: Array.isArray(payload.groups)
          ? payload.groups.map((g) => ({
              key: sanitizeGroupKeyForHttp(g.key, groupBy),
              runs: Number(g.runs || 0),
              completed_runs: Number(g.completed_runs || 0),
              success_runs: Number(g.success_runs || 0),
              usage_limited_runs: Number(g.usage_limited_runs || 0),
              failed_runs: Number(g.failed_runs || 0),
              crossed_runs: Number(g.crossed_runs || 0),
              total_tokens: Number(g.total_tokens || 0),
              p75_delta_5h_pct: g.p75_delta_5h_pct ?? null,
              p75_delta_7d_pct: g.p75_delta_7d_pct ?? null,
              p75_delta_30d_pct: g.p75_delta_30d_pct ?? null,
              avg_delta_5h_pct: g.avg_delta_5h_pct ?? null,
              avg_delta_7d_pct: g.avg_delta_7d_pct ?? null,
              avg_delta_30d_pct: g.avg_delta_30d_pct ?? null,
              telemetry_rows: Number(g.telemetry_rows || 0),
              telemetry_tokens: Number(g.telemetry_tokens || 0),
              estimated_usd: Number(g.estimated_usd || 0),
            }))
          : [],
        recent_runs: Array.isArray(payload.recent_runs)
          ? payload.recent_runs.map(sanitizeTaskRunForHttp).filter(Boolean)
          : [],
      };
    }
    default:
      return {};
  }
}

function staticJsonRpcErrorMessage(code) {
  switch (code) {
    case -32700:
      return "Parse error";
    case -32600:
      return "Invalid Request";
    case -32601:
      return "Method not found";
    case -32602:
      return "Invalid params";
    default:
      return "Internal error";
  }
}

export function sanitizeHttpMcpReply(requestMsg, reply) {
  if (!reply || typeof reply !== "object") return reply;
  if (reply.error) {
    const code =
      typeof reply.error.code === "number" ? reply.error.code : -32603;
    return {
      jsonrpc: "2.0",
      id: reply.id ?? null,
      error: {
        code,
        message: staticJsonRpcErrorMessage(code),
      },
    };
  }

  if (reply.result?.isError) {
    return {
      jsonrpc: "2.0",
      id: reply.id ?? null,
      result: {
        isError: true,
        content: [{ type: "text", text: "Tool execution failed" }],
      },
    };
  }

  if (requestMsg?.method === "tools/call" && reply.result) {
    const toolName =
      typeof requestMsg.params?.name === "string" ? requestMsg.params.name : "";
    const cleanResult = { ...reply.result };
    if (
      cleanResult.structuredContent !== undefined &&
      cleanResult.structuredContent !== null
    ) {
      cleanResult.structuredContent = sanitizeHttpMcpToolPayload(
        toolName,
        cleanResult.structuredContent
      );
    }
    if (Array.isArray(cleanResult.content)) {
      cleanResult.content = cleanResult.content.map((item) => {
        if (!item || item.type !== "text" || typeof item.text !== "string") {
          return item;
        }
        try {
          const parsed = JSON.parse(item.text);
          const clean = sanitizeHttpMcpToolPayload(toolName, parsed);
          return { type: "text", text: JSON.stringify(clean, null, 2) };
        } catch {
          return { type: "text", text: "OK" };
        }
      });
    }
    return {
      jsonrpc: "2.0",
      id: reply.id ?? null,
      result: cleanResult,
    };
  }

  return reply;
}

function normalizeRateLimitKey(remoteAddress) {
  const raw = String(remoteAddress ?? "").trim().toLowerCase();
  if (!raw) return "unknown";
  if (raw.startsWith("::ffff:")) {
    const v4 = raw.slice(7);
    if (v4) return v4;
  }
  return raw;
}

function hasTokenQueryParam(parsedUrl) {
  for (const key of parsedUrl.searchParams.keys()) {
    if (key.toLowerCase() === "token") return true;
  }
  return false;
}

function getExpectedOrigin(req, hostContext = null) {
  const hostHeader = req.headers?.host;
  if (typeof hostHeader !== "string" || !hostHeader.trim()) return null;
  if (hostContext && !isAllowedHostHeader(req, hostContext)) {
    return null;
  }
  const expectedProtocol = isHttpsRequest(req) ? "https:" : "http:";
  try {
    const expectedUrl = new URL(`${expectedProtocol}//${hostHeader.trim()}`);
    if (!expectedUrl.origin || expectedUrl.origin === "null") return null;
    return expectedUrl.origin;
  } catch {
    return null;
  }
}

/**
 * Reject untrusted cross-origin browser requests using exact canonical scheme+host+port
 * comparison while permitting non-browser clients (CLI, curl, hooks) that omit Origin
 * unless `rejectAllOrigins` is true.
 */
export function isAllowedOrigin(
  req,
  { rejectAllOrigins = false, hostContext = null } = {}
) {
  const originHeader = req.headers?.origin;
  if (originHeader === undefined) return true;
  if (rejectAllOrigins) return false;
  if (typeof originHeader !== "string" || !originHeader.trim()) return false;

  const expectedOrigin = getExpectedOrigin(req, hostContext);
  if (!expectedOrigin) return false;

  let parsed;
  try {
    parsed = new URL(originHeader.trim());
  } catch {
    return false;
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.origin === "null" ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    parsed.pathname !== "/"
  ) {
    return false;
  }
  return parsed.origin === expectedOrigin;
}

/**
 * Explicit auth-endpoint CSRF policy for POST /auth/login and POST /auth/logout:
 * - If Sec-Fetch-Site is present, it MUST be strictly "same-origin".
 * - If Origin is present, it MUST match canonical expectedOrigin (scheme+host+port).
 * - When Origin is absent, if Referer is present its canonical origin MUST match expectedOrigin;
 *   non-browser CLI/API clients omitting Origin, Referer, and Sec-Fetch-Site are permitted.
 */
function isAllowedAuthOriginPolicy(req, hostContext = null) {
  const expectedOrigin = getExpectedOrigin(req, hostContext);
  if (!expectedOrigin) return false;

  const rawFetchSite = req.headers?.["sec-fetch-site"];
  if (rawFetchSite !== undefined) {
    if (Array.isArray(rawFetchSite) || typeof rawFetchSite !== "string") {
      return false;
    }
    if (rawFetchSite.trim().toLowerCase() !== "same-origin") {
      return false;
    }
  }

  if (req.headers?.origin !== undefined) {
    return isAllowedOrigin(req, { hostContext });
  }

  const rawReferer = req.headers?.referer;
  if (rawReferer !== undefined) {
    if (
      Array.isArray(rawReferer) ||
      typeof rawReferer !== "string" ||
      !rawReferer.trim()
    ) {
      return false;
    }
    let parsedReferer;
    try {
      parsedReferer = new URL(rawReferer.trim());
    } catch {
      return false;
    }
    if (
      (parsedReferer.protocol !== "http:" &&
        parsedReferer.protocol !== "https:") ||
      parsedReferer.origin === "null" ||
      parsedReferer.origin !== expectedOrigin
    ) {
      return false;
    }
  }

  return true;
}

function parseContentMediaType(req) {
  const raw = Array.isArray(req.headers?.["content-type"])
    ? req.headers["content-type"][0]
    : req.headers?.["content-type"];
  if (!raw || typeof raw !== "string") return "";
  return raw.split(";")[0].trim().toLowerCase();
}

function hasJsonContentType(req) {
  return parseContentMediaType(req) === "application/json";
}

function httpError(statusCode, message, { isJsonParseError = false } = {}) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.isJsonParseError = isJsonParseError;
  return err;
}

function readBoundedRawBody(
  req,
  { maxBytes, timeoutMs = HTTP_BODY_TIMEOUT_MS }
) {
  return new Promise((resolve, reject) => {
    const contentLengthHeader = req.headers?.["content-length"];
    if (contentLengthHeader !== undefined) {
      const len = Number(
        Array.isArray(contentLengthHeader) ? contentLengthHeader[0] : contentLengthHeader
      );
      if (Number.isFinite(len) && len > maxBytes) {
        req.pause();
        reject(httpError(413, `Request body exceeds ${maxBytes} byte cap`));
        return;
      }
    }

    const chunks = [];
    let total = 0;
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      req.pause();
      reject(httpError(408, "Request body timed out"));
    }, timeoutMs);
    timer.unref?.();

    const cleanup = () => {
      clearTimeout(timer);
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("close", onClose);
    };

    const onClose = () => {
      if (settled || req.complete) return;
      settled = true;
      cleanup();
      reject(httpError(400, "Request aborted"));
    };

    const onData = (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        settled = true;
        cleanup();
        req.pause();
        reject(httpError(413, `Request body exceeds ${maxBytes} byte cap`));
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks).toString("utf8"));
    };

    const onError = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(httpError(400, "Request read failed"));
    };

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("close", onClose);
  });
}

async function readBoundedJsonBody(
  req,
  { maxBytes, timeoutMs = HTTP_BODY_TIMEOUT_MS }
) {
  const raw = (await readBoundedRawBody(req, { maxBytes, timeoutMs })).trim();
  if (!raw) {
    throw httpError(400, "Empty request body", { isJsonParseError: true });
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw httpError(400, "Invalid JSON body", { isJsonParseError: true });
  }
}

/**
 * Collect and sanitize live dashboard state (pools, calibrations, recommendation, ledger summary).
 */
export async function buildDashboardState({
  stateDir,
  fresh = false,
  size = "M",
  role = "coding",
  env = process.env,
  now = Date.now,
  adapters = null,
  syncLogs = null,
  homeDir = undefined,
} = {}) {
  const validSize = validateTaskSize(size);
  const validRole = validateTaskRole(role);
  const config = readQuotaConfig(stateDir);

  const collected = await collectQuota({
    stateDir,
    fresh: Boolean(fresh),
    ttlMs: config.cache_ttl_ms,
    env,
    now,
    adapters,
    syncLogs,
    ...(homeDir !== undefined ? { homeDir } : {}),
  });

  const evalNowMs = Math.trunc(now());
  const sanitizedPools = collected.pools.map(sanitizePublicPool);
  const sanitizedCollectors = sanitizePublicCollectors(collected.collectors);

  return await withQuotaStore(stateDir, (db) => {
    const monthlySpendByProvider = {
      deepseek: getMonthlySpendUsd(db, "deepseek", evalNowMs),
      openrouter: getMonthlySpendUsd(db, "openrouter", evalNowMs),
    };

    const recommendationsMatrix = {};
    for (const s of VALID_TASK_SIZES) {
      recommendationsMatrix[s] = {};
      for (const r of VALID_TASK_ROLES) {
        const rec = evaluateRecommendation({
          pools: sanitizedPools,
          collectors: sanitizedCollectors,
          db,
          config,
          task_size: s,
          task_role: r,
          nowMs: evalNowMs,
          monthlySpendByProvider,
        });
        recommendationsMatrix[s][r] = sanitizeRecommendationForHttp(rec);
      }
    }
    const recommendation = recommendationsMatrix[validSize][validRole];

    const calibrations = {};
    const poolIds = new Set(sanitizedPools.map((p) => p.pool_id));
    for (const defaultPid of [
      "antigravity:gemini",
      "antigravity:claude_gpt",
      "claude:default",
      "codex:default",
      "copilot:premium",
      "kimi:default",
      "deepseek:api",
    ]) {
      poolIds.add(defaultPid);
    }
    for (const pid of poolIds) {
      const bySize = {};
      for (const s of VALID_TASK_SIZES) {
        bySize[s] = calibratePoolTaskDelta(db, pid, s, evalNowMs);
      }
      calibrations[pid] = bySize;
    }

    const sinceMs = evalNowMs - 30 * 86_400_000;
    const runs = listTaskRunsSince(db, sinceMs);
    const telemetry = listTelemetrySince(db, sinceMs);

    return {
      service: "quota-mcp",
      version: QUOTA_VERSION,
      collected_at_ms: collected.collected_at_ms,
      ttl_ms: collected.ttl_ms,
      fresh: Boolean(fresh),
      active_size: validSize,
      active_role: validRole,
      overflow_enabled: Boolean(config.overflow_api?.enabled),
      overflow_providers: Array.isArray(config.overflow_api?.providers)
        ? [...config.overflow_api.providers]
        : [],
      allow_degrade: Boolean(config.default_allow_degrade),
      pools: sanitizedPools,
      collectors: sanitizedCollectors,
      calibrations,
      recommendation,
      recommendations_matrix: recommendationsMatrix,
      ledger_summary: {
        runs: runs.length,
        completed_runs: runs.filter((r) => r.finished_at_ms !== null).length,
        telemetry_rows: telemetry.length,
      },
    };
  });
}

function parseBoolParam(raw, name) {
  if (raw === null || raw === undefined || raw === "") return false;
  if (raw === "1" || raw === "true") return true;
  if (raw === "0" || raw === "false") return false;
  throw httpError(400, `Invalid query parameter '${name}': expected 0 or 1`);
}

/**
 * Create the Quota HTTP Server implementing GET /, /health, /api/state
 * and POST /auth/login, /auth/logout, /mcp, /statusline/claude.
 */
export function createHttpServer({
  stateDir = null,
  host = DEFAULT_QUOTA_HOST,
  port = DEFAULT_QUOTA_PORT,
  authToken = undefined,
  allowedHosts = undefined,
  sessionTtlMs = SESSION_TTL_MS,
  env = process.env,
  now = Date.now,
  adapters = null,
  syncLogs = null,
  homeDir = undefined,
  bodyTimeoutMs = HTTP_BODY_TIMEOUT_MS,
  maxMcpBodyBytes = MAX_MCP_HTTP_BODY_BYTES,
  maxStatusLineBodyBytes = MAX_STATUSLINE_BODY_BYTES,
  maxAuthLoginBodyBytes = MAX_AUTH_LOGIN_BODY_BYTES,
  authRateLimitMaxFailures = AUTH_RATE_LIMIT_MAX_FAILURES,
  authRateLimitWindowMs = AUTH_RATE_LIMIT_WINDOW_MS,
  maxAuthRateLimitKeys = MAX_AUTH_RATE_LIMIT_KEYS,
} = {}) {
  const effectiveHost = host || DEFAULT_QUOTA_HOST;
  const resolvedStateDir = stateDir || defaultQuotaStateDir(env);
  const httpEnv = loadHttpEnvFile(resolvedStateDir);
  const hasEnvToken =
    typeof env?.QUOTA_HTTP_TOKEN === "string" && env.QUOTA_HTTP_TOKEN !== "";
  const hasFileToken =
    typeof httpEnv.QUOTA_HTTP_TOKEN === "string" &&
    httpEnv.QUOTA_HTTP_TOKEN !== "";
  const rawAuthToken =
    authToken !== undefined
      ? authToken
      : hasEnvToken
        ? env.QUOTA_HTTP_TOKEN
        : hasFileToken
          ? httpEnv.QUOTA_HTTP_TOKEN
          : undefined;
  const resolvedAuthToken = validateAuthTokenConfig(effectiveHost, rawAuthToken);
  const authEnabled = Boolean(resolvedAuthToken);
  const hasEnvHosts =
    typeof env?.QUOTA_ALLOWED_HOSTS === "string" &&
    env.QUOTA_ALLOWED_HOSTS !== "";
  const hasFileHosts =
    typeof httpEnv.QUOTA_ALLOWED_HOSTS === "string" &&
    httpEnv.QUOTA_ALLOWED_HOSTS !== "";
  const rawAllowedHosts =
    allowedHosts !== undefined
      ? allowedHosts
      : hasEnvHosts
        ? env.QUOTA_ALLOWED_HOSTS
        : hasFileHosts
          ? httpEnv.QUOTA_ALLOWED_HOSTS
          : [];
  const parsedAllowedHosts = normalizeAllowedHosts(rawAllowedHosts);
  const effectiveAllowedHosts = authEnabled ? parsedAllowedHosts : [];
  const effectiveSessionTtlMs =
    typeof sessionTtlMs === "number" && Number.isFinite(sessionTtlMs) && sessionTtlMs > 0
      ? Math.trunc(sessionTtlMs)
      : SESSION_TTL_MS;
  const effectiveMaxAuthLoginBodyBytes =
    typeof maxAuthLoginBodyBytes === "number" &&
    Number.isFinite(maxAuthLoginBodyBytes) &&
    maxAuthLoginBodyBytes > 0
      ? Math.trunc(maxAuthLoginBodyBytes)
      : MAX_AUTH_LOGIN_BODY_BYTES;
  const effectiveMaxFailures =
    typeof authRateLimitMaxFailures === "number" &&
    Number.isFinite(authRateLimitMaxFailures) &&
    authRateLimitMaxFailures > 0
      ? Math.trunc(authRateLimitMaxFailures)
      : AUTH_RATE_LIMIT_MAX_FAILURES;
  const effectiveWindowMs =
    typeof authRateLimitWindowMs === "number" &&
    Number.isFinite(authRateLimitWindowMs) &&
    authRateLimitWindowMs > 0
      ? Math.trunc(authRateLimitWindowMs)
      : AUTH_RATE_LIMIT_WINDOW_MS;
  const effectiveMaxRateLimitKeys =
    typeof maxAuthRateLimitKeys === "number" &&
    Number.isFinite(maxAuthRateLimitKeys) &&
    maxAuthRateLimitKeys > 0
      ? Math.trunc(maxAuthRateLimitKeys)
      : MAX_AUTH_RATE_LIMIT_KEYS;
  const sessions = new Map();
  const loginFailures = new Map();

  const pruneSessions = (nowMs) => {
    for (const [sid, entry] of sessions.entries()) {
      if (entry.expiresAtMs <= nowMs) {
        sessions.delete(sid);
      }
    }
    while (sessions.size >= MAX_DASHBOARD_SESSIONS) {
      const oldestKey = sessions.keys().next().value;
      if (oldestKey === undefined) break;
      sessions.delete(oldestKey);
    }
  };

  const mintSessionCookie = (req, nowMs) => {
    pruneSessions(nowMs);
    const sid = crypto.randomBytes(32).toString("base64url");
    sessions.set(sid, {
      createdAtMs: nowMs,
      expiresAtMs: nowMs + effectiveSessionTtlMs,
    });
    const maxAgeSec = Math.max(1, Math.floor(effectiveSessionTtlMs / 1000));
    return `${SESSION_COOKIE_NAME}=${sid}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeSec}${isHttpsRequest(req) ? "; Secure" : ""}`;
  };

  const clearSessionCookie = (req) =>
    `${SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${isHttpsRequest(req) ? "; Secure" : ""}`;

  const deleteSessionCookie = (req) => {
    const sid = parseSessionCookie(req);
    if (sid) {
      sessions.delete(sid);
    }
  };

  const isValidSessionCookie = (req, nowMs) => {
    const sid = parseSessionCookie(req);
    if (!sid) return false;
    const entry = sessions.get(sid);
    if (!entry) return false;
    if (entry.expiresAtMs <= nowMs) {
      sessions.delete(sid);
      return false;
    }
    return true;
  };

  const pruneLoginFailures = (nowMs) => {
    for (const [key, entry] of loginFailures.entries()) {
      if (entry.resetAtMs <= nowMs) {
        loginFailures.delete(key);
      }
    }
  };

  const getLoginLockoutRetryAfterSec = (key, nowMs) => {
    const entry = loginFailures.get(key);
    if (!entry) return 0;
    if (entry.resetAtMs <= nowMs) {
      loginFailures.delete(key);
      return 0;
    }
    if (entry.count >= effectiveMaxFailures) {
      return Math.max(1, Math.ceil((entry.resetAtMs - nowMs) / 1000));
    }
    return 0;
  };

  const recordLoginFailure = (key, nowMs) => {
    pruneLoginFailures(nowMs);
    const existing = loginFailures.get(key);
    if (existing && existing.resetAtMs > nowMs) {
      existing.count += 1;
      return;
    }
    if (loginFailures.size >= effectiveMaxRateLimitKeys) {
      let evictKey;
      for (const [candidateKey, candidateEntry] of loginFailures.entries()) {
        if (candidateEntry.count < effectiveMaxFailures) {
          evictKey = candidateKey;
          break;
        }
      }
      if (evictKey === undefined) {
        evictKey = loginFailures.keys().next().value;
      }
      if (evictKey !== undefined) {
        loginFailures.delete(evictKey);
      }
    }
    loginFailures.set(key, {
      count: 1,
      resetAtMs: nowMs + effectiveWindowMs,
    });
  };

  const sendLoginRateLimited = (res, req, mediaType, retryAfterSec) => {
    if (mediaType === "application/x-www-form-urlencoded" && acceptsHtml(req)) {
      return sendHtml(
        res,
        429,
        renderLoginHtml({
          error: `Too many failed attempts. Try again in ${retryAfterSec}s.`,
        }),
        { "Retry-After": String(retryAfterSec) }
      );
    }
    return sendJson(
      res,
      429,
      {
        error: "Too many failed attempts",
        retry_after_seconds: retryAfterSec,
      },
      { "Retry-After": String(retryAfterSec) }
    );
  };

  const initDb = openQuotaStore(resolvedStateDir);
  initDb.close();

  const mcpCtx = {
    stateDir: resolvedStateDir,
    env,
    now,
    adapters,
    syncLogs,
    ...(homeDir !== undefined ? { homeDir } : {}),
  };

  let server;
  server = http.createServer(async (req, res) => {
    try {
      const parsedUrl = new URL(req.url || "/", "http://127.0.0.1");
      const pathname = parsedUrl.pathname;
      const addr = server.address();
      const boundPort =
        addr && typeof addr === "object" && addr.port ? addr.port : port;
      const hostContext = {
        bindHost: effectiveHost,
        boundPort,
        allowedHosts: effectiveAllowedHosts,
        authEnabled,
      };

      if (!isAllowedHostHeader(req, hostContext)) {
        if (pathname === "/mcp") {
          return sendJson(res, 403, {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32000, message: "Forbidden host" },
          });
        }
        return sendJson(res, 403, { error: "Forbidden host" });
      }

      if (pathname === "/health") {
        if (req.method !== "GET") {
          return sendJson(
            res,
            405,
            { error: "Method Not Allowed" },
            { Allow: "GET" }
          );
        }
        let poolsCount = 0;
        let ledgerOk = true;
        try {
          const db = openQuotaStore(resolvedStateDir);
          try {
            poolsCount = getLatestSnapshots(db).length;
          } finally {
            db.close();
          }
        } catch {
          ledgerOk = false;
        }
        return sendJson(res, 200, {
          ok: true,
          http_live: true,
          ledger_ok: ledgerOk,
          service: "quota-mcp",
          version: QUOTA_VERSION,
          pools: poolsCount,
        });
      }

      if (pathname === "/api/state") {
        if (req.method !== "GET") {
          return sendJson(
            res,
            405,
            { error: "Method Not Allowed" },
            { Allow: "GET" }
          );
        }
        if (!isAllowedOrigin(req, { hostContext })) {
          return sendJson(res, 403, { error: "Forbidden cross-origin request" });
        }
        if (hasTokenQueryParam(parsedUrl)) {
          return sendJson(
            res,
            401,
            { error: "Query parameter tokens are not allowed" },
            resolvedAuthToken ? { "WWW-Authenticate": "Bearer" } : {}
          );
        }
        if (resolvedAuthToken) {
          const authNowMs = Math.trunc(now());
          const authorized =
            isAuthorizedBearer(req, resolvedAuthToken) ||
            isValidSessionCookie(req, authNowMs);
          if (!authorized) {
            return sendJson(
              res,
              401,
              { error: "Unauthorized" },
              { "WWW-Authenticate": "Bearer" }
            );
          }
        }
        const fresh = parseBoolParam(parsedUrl.searchParams.get("fresh"), "fresh");
        const sizeParam = parsedUrl.searchParams.get("size");
        const roleParam = parsedUrl.searchParams.get("role");
        let size = "M";
        let role = "coding";
        try {
          if (sizeParam) size = validateTaskSize(sizeParam);
          if (roleParam) role = validateTaskRole(roleParam);
        } catch {
          return sendJson(res, 400, {
            error:
              "Invalid query parameter: expected size (S|M|L|XL) and role (coding|reasoning|audit|design|fast)",
          });
        }
        const state = await buildDashboardState({
          stateDir: resolvedStateDir,
          fresh,
          size,
          role,
          env,
          now,
          adapters,
          syncLogs,
          ...(homeDir !== undefined ? { homeDir } : {}),
        });
        return sendJson(res, 200, state);
      }

      if (pathname === "/") {
        if (req.method !== "GET") {
          return sendJson(
            res,
            405,
            { error: "Method Not Allowed" },
            { Allow: "GET" }
          );
        }
        if (!isAllowedOrigin(req, { hostContext })) {
          return sendJson(res, 403, { error: "Forbidden cross-origin request" });
        }
        if (hasTokenQueryParam(parsedUrl)) {
          return sendJson(
            res,
            401,
            { error: "Query parameter tokens are not allowed" },
            resolvedAuthToken ? { "WWW-Authenticate": "Bearer" } : {}
          );
        }
        let extraHeaders = {};
        if (resolvedAuthToken) {
          const authNowMs = Math.trunc(now());
          const hasBearer = isAuthorizedBearer(req, resolvedAuthToken);
          const hasSession = !hasBearer && isValidSessionCookie(req, authNowMs);
          if (!hasBearer && !hasSession) {
            if (acceptsHtml(req)) {
              return sendHtml(res, 401, renderLoginHtml(), {
                "WWW-Authenticate": "Bearer",
                Vary: "Accept",
              });
            }
            return sendJson(
              res,
              401,
              { error: "Unauthorized" },
              { "WWW-Authenticate": "Bearer", Vary: "Accept" }
            );
          }
          if (hasBearer) {
            extraHeaders = { "Set-Cookie": mintSessionCookie(req, authNowMs) };
          }
        }
        const sizeParam = parsedUrl.searchParams.get("size");
        const roleParam = parsedUrl.searchParams.get("role");
        let size = "M";
        let role = "coding";
        try {
          if (sizeParam) size = validateTaskSize(sizeParam);
        } catch {
          size = "M";
        }
        try {
          if (roleParam) role = validateTaskRole(roleParam);
        } catch {
          role = "coding";
        }
        const state = await buildDashboardState({
          stateDir: resolvedStateDir,
          fresh: false,
          size,
          role,
          env,
          now,
          adapters,
          syncLogs,
          ...(homeDir !== undefined ? { homeDir } : {}),
        });
        return sendHtml(
          res,
          200,
          renderDashboardHtml(state, { authEnabled }),
          extraHeaders
        );
      }

      if (pathname === "/auth/login") {
        if (!resolvedAuthToken) {
          return sendJson(res, 404, { error: "Not found" });
        }
        if (req.method !== "POST") {
          return sendJson(
            res,
            405,
            { error: "Method Not Allowed" },
            { Allow: "POST" }
          );
        }
        if (!isAllowedAuthOriginPolicy(req, hostContext)) {
          return sendJson(res, 403, { error: "Forbidden cross-origin request" });
        }
        const mediaType = parseContentMediaType(req);
        if (
          mediaType !== "application/json" &&
          mediaType !== "application/x-www-form-urlencoded"
        ) {
          return sendJson(res, 415, {
            error:
              "Unsupported Media Type: expected application/json or application/x-www-form-urlencoded",
          });
        }

        const rlKey = normalizeRateLimitKey(req.socket?.remoteAddress);
        const preRetryAfterSec = getLoginLockoutRetryAfterSec(
          rlKey,
          Math.trunc(now())
        );
        if (preRetryAfterSec > 0) {
          return sendLoginRateLimited(res, req, mediaType, preRetryAfterSec);
        }

        let rawBody;
        try {
          rawBody = await readBoundedRawBody(req, {
            maxBytes: effectiveMaxAuthLoginBodyBytes,
            timeoutMs: bodyTimeoutMs,
          });
        } catch (err) {
          const code = err?.statusCode || 400;
          const headers = code === 413 ? { Connection: "close" } : {};
          return sendJson(
            res,
            code,
            {
              error:
                code === 413
                  ? "Request entity too large"
                  : code === 408
                    ? "Request timeout"
                    : "Invalid request",
            },
            headers
          );
        }

        let providedToken = "";
        if (mediaType === "application/json") {
          let parsed;
          try {
            parsed = JSON.parse(rawBody.trim());
          } catch {
            return sendJson(res, 400, { error: "Invalid request" });
          }
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            return sendJson(res, 400, { error: "Invalid request" });
          }
          providedToken = typeof parsed.token === "string" ? parsed.token : "";
        } else {
          const params = new URLSearchParams(rawBody);
          providedToken = params.get("token") ?? "";
        }

        const verifyNowMs = Math.trunc(now());
        const postRetryAfterSec = getLoginLockoutRetryAfterSec(
          rlKey,
          verifyNowMs
        );
        if (postRetryAfterSec > 0) {
          return sendLoginRateLimited(res, req, mediaType, postRetryAfterSec);
        }

        if (tokensMatch(providedToken, resolvedAuthToken)) {
          loginFailures.delete(rlKey);
          const cookie = mintSessionCookie(req, verifyNowMs);
          if (mediaType === "application/x-www-form-urlencoded") {
            res.writeHead(
              303,
              securityHeaders({ Location: "/", "Set-Cookie": cookie })
            );
            res.end();
            return;
          }
          return sendJson(res, 200, { ok: true }, { "Set-Cookie": cookie });
        }

        recordLoginFailure(rlKey, verifyNowMs);
        if (
          mediaType === "application/x-www-form-urlencoded" &&
          acceptsHtml(req)
        ) {
          return sendHtml(
            res,
            401,
            renderLoginHtml({ error: "Invalid token. Access denied." }),
            { "WWW-Authenticate": "Bearer" }
          );
        }
        return sendJson(
          res,
          401,
          { error: "Invalid token" },
          { "WWW-Authenticate": "Bearer" }
        );
      }

      if (pathname === "/auth/logout") {
        if (!resolvedAuthToken) {
          return sendJson(res, 404, { error: "Not found" });
        }
        if (req.method !== "POST") {
          return sendJson(
            res,
            405,
            { error: "Method Not Allowed" },
            { Allow: "POST" }
          );
        }
        if (!isAllowedAuthOriginPolicy(req, hostContext)) {
          return sendJson(res, 403, { error: "Forbidden cross-origin request" });
        }
        deleteSessionCookie(req);
        const cleared = clearSessionCookie(req);
        if (parseContentMediaType(req) === "application/x-www-form-urlencoded") {
          res.writeHead(
            303,
            securityHeaders({ Location: "/", "Set-Cookie": cleared })
          );
          res.end();
          return;
        }
        return sendJson(res, 200, { ok: true }, { "Set-Cookie": cleared });
      }

      if (pathname === "/mcp") {
        if (!isAllowedOrigin(req, { hostContext })) {
          return sendJson(res, 403, {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32000, message: "Forbidden cross-origin request" },
          });
        }
        if (hasSessionCookie(req)) {
          return sendJson(
            res,
            401,
            {
              jsonrpc: "2.0",
              id: null,
              error: {
                code: -32001,
                message: "Session cookies are not allowed on /mcp",
              },
            },
            resolvedAuthToken ? { "WWW-Authenticate": "Bearer" } : {}
          );
        }
        if (resolvedAuthToken && !isAuthorizedBearer(req, resolvedAuthToken)) {
          return sendJson(
            res,
            401,
            {
              jsonrpc: "2.0",
              id: null,
              error: { code: -32001, message: "Unauthorized" },
            },
            { "WWW-Authenticate": "Bearer" }
          );
        }
        if (req.method === "DELETE") {
          return sendJson(res, 200, { ok: true });
        }
        if (req.method !== "POST") {
          return sendJson(
            res,
            405,
            {
              jsonrpc: "2.0",
              id: null,
              error: {
                code: -32000,
                message: "Method Not Allowed: use POST /mcp for Streamable HTTP requests",
              },
            },
            { Allow: "POST, DELETE" }
          );
        }
        if (!hasJsonContentType(req)) {
          return sendJson(res, 415, {
            jsonrpc: "2.0",
            id: null,
            error: {
              code: -32600,
              message: "Unsupported Media Type: expected application/json",
            },
          });
        }

        let body;
        try {
          body = await readBoundedJsonBody(req, {
            maxBytes: maxMcpBodyBytes,
            timeoutMs: bodyTimeoutMs,
          });
        } catch (err) {
          const code = err?.statusCode || 400;
          const headers = code === 413 ? { Connection: "close" } : {};
          if (code === 400 && err?.isJsonParseError) {
            return sendJson(
              res,
              400,
              { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } },
              headers
            );
          }
          return sendJson(
            res,
            code,
            {
              jsonrpc: "2.0",
              id: null,
              error: {
                code: -32600,
                message:
                  code === 413
                    ? "Request entity too large"
                    : code === 408
                      ? "Request timeout"
                      : "Invalid Request",
              },
            },
            headers
          );
        }

        if (Array.isArray(body)) {
          if (body.length === 0) {
            return sendJson(res, 400, {
              jsonrpc: "2.0",
              id: null,
              error: { code: -32600, message: "Invalid Request" },
            });
          }
          if (body.length > MAX_MCP_BATCH_SIZE) {
            return sendJson(res, 400, {
              jsonrpc: "2.0",
              id: null,
              error: { code: -32600, message: "Invalid Request" },
            });
          }
          const replies = [];
          for (const msg of body) {
            const rawReply = await handleMcpMessage(msg, mcpCtx);
            if (rawReply) replies.push(sanitizeHttpMcpReply(msg, rawReply));
          }
          if (replies.length === 0) {
            res.writeHead(202, securityHeaders());
            res.end();
            return;
          }
          return sendJson(res, 200, replies);
        }

        const rawReply = await handleMcpMessage(body, mcpCtx);
        if (!rawReply) {
          res.writeHead(202, securityHeaders());
          res.end();
          return;
        }
        return sendJson(res, 200, sanitizeHttpMcpReply(body, rawReply));
      }

      if (pathname === "/statusline/claude") {
        if (!isAllowedOrigin(req, { rejectAllOrigins: true, hostContext })) {
          return sendJson(res, 403, { error: "Forbidden cross-origin request" });
        }
        if (hasSessionCookie(req)) {
          return sendJson(
            res,
            401,
            { error: "Session cookies are not allowed on /statusline/claude" },
            resolvedAuthToken ? { "WWW-Authenticate": "Bearer" } : {}
          );
        }
        const fromLoopbackPeer = isLoopbackRemoteAddress(req.socket?.remoteAddress);
        const parsedReqHost = parseHostHeaderValue(req.headers?.host);
        const hasLoopbackHost = Boolean(
          parsedReqHost && isLoopbackHost(parsedReqHost.hostname)
        );
        if (
          resolvedAuthToken &&
          (!fromLoopbackPeer || !hasLoopbackHost) &&
          !isAuthorizedBearer(req, resolvedAuthToken)
        ) {
          return sendJson(
            res,
            401,
            { error: "Unauthorized" },
            { "WWW-Authenticate": "Bearer" }
          );
        }
        if (req.method !== "POST") {
          return sendJson(
            res,
            405,
            { error: "Method Not Allowed" },
            { Allow: "POST" }
          );
        }
        if (!hasJsonContentType(req)) {
          return sendJson(res, 415, {
            error: "Unsupported Media Type: expected application/json",
          });
        }

        let body;
        try {
          body = await readBoundedJsonBody(req, {
            maxBytes: maxStatusLineBodyBytes,
            timeoutMs: bodyTimeoutMs,
          });
        } catch (err) {
          const code = err?.statusCode || 400;
          const headers = code === 413 ? { Connection: "close" } : {};
          return sendJson(
            res,
            code,
            {
              error:
                code === 413
                  ? "Request entity too large"
                  : code === 408
                    ? "Request timeout"
                    : "Invalid request",
            },
            headers
          );
        }

        try {
          await ingestClaudeStatusLine({
            stateDir: resolvedStateDir,
            payload: body,
            env,
            now,
          });
          return sendJson(res, 200, { ok: true });
        } catch (err) {
          const statusCode =
            typeof err?.statusCode === "number" ? err.statusCode : 500;
          return sendJson(res, statusCode, {
            error:
              statusCode === 400
                ? "Invalid Claude statusLine payload"
                : "Failed to persist Claude statusLine telemetry",
          });
        }
      }

      return sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      const code = typeof err?.statusCode === "number" ? err.statusCode : 500;
      if (code >= 500) {
        logServeEvent({
          level: "error",
          event: "request_error",
          pid: process.pid,
          statusCode: code,
          errorCode: normalizeAllowlistedErrorCode(err),
        });
      }
      const msg =
        code >= 500
          ? "Internal server error"
          : redactPublicText(err?.message, 120) || "Bad request";
      return sendJson(res, code, { error: msg });
    }
  });
  server.authEnabled = authEnabled;
  server.clearSessions = () => {
    sessions.clear();
  };
  server.getLoginFailuresSize = () => loginFailures.size;
  return server;
}

/**
 * Listen on host:port with bounded HTTP timeouts and graceful SIGINT/SIGTERM shutdown.
 */
export async function runHttpServer({
  stateDir = null,
  port = DEFAULT_QUOTA_PORT,
  host = DEFAULT_QUOTA_HOST,
  authToken = undefined,
  allowedHosts = undefined,
  sessionTtlMs = SESSION_TTL_MS,
  env = process.env,
  now = Date.now,
  adapters = null,
  syncLogs = null,
  homeDir = undefined,
  installSignalHandlers = true,
  maxAuthLoginBodyBytes = MAX_AUTH_LOGIN_BODY_BYTES,
  authRateLimitMaxFailures = AUTH_RATE_LIMIT_MAX_FAILURES,
  authRateLimitWindowMs = AUTH_RATE_LIMIT_WINDOW_MS,
  maxAuthRateLimitKeys = MAX_AUTH_RATE_LIMIT_KEYS,
} = {}) {
  const effectiveHost = host || DEFAULT_QUOTA_HOST;
  const server = createHttpServer({
    stateDir,
    host: effectiveHost,
    port,
    authToken,
    allowedHosts,
    sessionTtlMs,
    env,
    now,
    adapters,
    syncLogs,
    ...(homeDir !== undefined ? { homeDir } : {}),
    maxAuthLoginBodyBytes,
    authRateLimitMaxFailures,
    authRateLimitWindowMs,
    maxAuthRateLimitKeys,
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 5_000;

  await new Promise((resolve, reject) => {
    const onError = (err) => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, effectiveHost);
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  process.stderr.write(
    `orca-quota listening on http://${effectiveHost}:${actualPort} (UI: GET /, MCP: POST /mcp, statusLine: POST /statusline/claude)\n`
  );
  logServeEvent({
    level: "info",
    event: "server_started",
    pid: process.pid,
    port: actualPort,
    auth: server.authEnabled,
  });

  const onRuntimeError = (err) => {
    logServeEvent({
      level: "error",
      event: "server_runtime_error",
      pid: process.pid,
      errorCode: normalizeAllowlistedErrorCode(err),
    });
  };
  server.on("error", onRuntimeError);

  let closing = false;
  const close = () => {
    if (closing) return Promise.resolve();
    closing = true;
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(safetyTimer);
        resolve();
      };
      const safetyTimer = setTimeout(done, 3_000);
      safetyTimer.unref?.();
      try {
        server.closeAllConnections?.();
      } catch {
        // Ignore connection-close errors during shutdown.
      }
      server.close(done);
    });
  };

  const waitForClose = new Promise((resolve) => {
    const cleanupSignals = () => {
      server.off("error", onRuntimeError);
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      process.off("SIGHUP", onSighup);
    };
    const onSighup = () => {
      logServeEvent({
        level: "info",
        event: "signal_ignored",
        pid: process.pid,
        signal: "SIGHUP",
      });
    };
    const onSignal = (sig) => {
      cleanupSignals();
      logServeEvent({
        level: "info",
        event: "signal_shutdown",
        pid: process.pid,
        signal: sig,
      });
      void close().then(() => {
        logServeEvent({
          level: "info",
          event: "server_closed",
          pid: process.pid,
          signal: sig,
        });
        resolve();
      });
    };
    if (installSignalHandlers) {
      process.once("SIGINT", onSignal);
      process.once("SIGTERM", onSignal);
      process.on("SIGHUP", onSighup);
    }
    server.once("close", () => {
      cleanupSignals();
      resolve();
    });
  });

  return { server, port: actualPort, close, waitForClose };
}

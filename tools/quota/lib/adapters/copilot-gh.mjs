// GitHub Copilot (`gh api --hostname github.com /copilot_internal/user`) collector adapter.

import { runBoundedCommand } from "../exec.mjs";
import {
  clampPct,
  computeExponentialBackoffMs,
  normalizeSnapshot,
  parseRetryAfterMs,
  parseTimestampMs,
  sanitizeErrorMessage,
} from "../normalize.mjs";

export const COPILOT_GH_ARGS = Object.freeze([
  "api",
  "--include",
  "--hostname",
  "github.com",
  "/copilot_internal/user",
]);
export const COPILOT_GH_TIMEOUT_MS = 8_000;
export const COPILOT_GH_MAX_STDOUT_BYTES = 256 * 1024;

function formatCopilotPlan(payload) {
  if (payload?.access_type_sku === "free_limited_copilot") {
    return "Free";
  }
  const raw =
    typeof payload?.copilot_plan === "string"
      ? payload.copilot_plan.trim().toLowerCase()
      : "";
  if (!raw) return null;
  const labels = {
    individual_max: "Max",
    copilot_max: "Max",
    individual_pro: "Pro",
    individual: "Pro",
    copilot_pro: "Pro",
    individual_pro_plus: "Pro+",
    copilot_pro_plus: "Pro+",
    individual_free: "Free",
    free: "Free",
    business: "Business",
    copilot_for_business: "Business",
    enterprise: "Enterprise",
    copilot_for_enterprise: "Enterprise",
  };
  return labels[raw] || payload.copilot_plan.trim();
}

function computeRemainingPct(snap) {
  if (!snap || typeof snap !== "object") return null;
  if (snap.unlimited === true) return 100;
  if (snap.entitlement === 0) return null;
  if (typeof snap.percent_remaining === "number" && Number.isFinite(snap.percent_remaining)) {
    return clampPct(snap.percent_remaining);
  }
  if (typeof snap.entitlement === "number" && snap.entitlement > 0) {
    const remaining =
      typeof snap.remaining === "number" && Number.isFinite(snap.remaining)
        ? snap.remaining
        : typeof snap.quota_remaining === "number" &&
            Number.isFinite(snap.quota_remaining)
          ? snap.quota_remaining
          : null;
    if (remaining !== null) {
      return clampPct((remaining / snap.entitlement) * 100);
    }
  }
  return null;
}

function parseHeaderLines(blockText) {
  const headers = new Map();
  const lines = blockText.split(/\r?\n/);
  const statusLine = lines.shift() || "";
  const statusMatch = statusLine.match(/^HTTP\/\d+(?:\.\d+)?\s+(\d{3})\b/i);
  const httpStatus = statusMatch ? Number(statusMatch[1]) : null;
  for (const line of lines) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim();
    if (key) headers.set(key, val);
  }
  return { httpStatus, headers };
}

/**
 * Parse `gh api --include` stdout, handling 100 Continue / redirects and `\r\n\r\n` or `\n\n`.
 */
export function parseHttpIncludeOutput(rawStdout) {
  let remaining = String(rawStdout ?? "");
  let httpStatus = null;
  let headers = new Map();
  let hasHeaders = false;

  while (/^HTTP\/\d+(?:\.\d+)?\s+\d{3}\b/i.test(remaining)) {
    const match = /\r?\n\r?\n/.exec(remaining);
    if (!match) {
      const parsedOnly = parseHeaderLines(remaining);
      if (parsedOnly.httpStatus !== null) {
        hasHeaders = true;
        httpStatus = parsedOnly.httpStatus;
        headers = parsedOnly.headers;
        remaining = "";
      }
      break;
    }
    const block = remaining.slice(0, match.index);
    const parsedBlock = parseHeaderLines(block);
    if (parsedBlock.httpStatus === null) {
      break;
    }
    hasHeaders = true;
    httpStatus = parsedBlock.httpStatus;
    headers = parsedBlock.headers;
    remaining = remaining.slice(match.index + match[0].length);
  }

  return {
    hasHeaders,
    httpStatus,
    headers,
    body: remaining.trim(),
  };
}

function extractJsonBody(stdout) {
  const parsed = parseHttpIncludeOutput(stdout);
  const body = parsed.body;
  if (!body) return null;
  if (body.startsWith("{")) {
    return JSON.parse(body);
  }
  const braceIdx = body.indexOf("{");
  if (braceIdx !== -1) {
    return JSON.parse(body.slice(braceIdx));
  }
  return null;
}

function extractRetryAfterRaw(parsedHttp, stdout, stderr) {
  const fromHeaders = parsedHttp?.headers?.get("retry-after");
  if (fromHeaders) {
    return fromHeaders;
  }

  for (const text of [stdout, stderr]) {
    if (!text) continue;
    const lineMatch = String(text).match(/^retry[-_ ]after\s*:\s*([^\r\n]+)$/im);
    if (lineMatch) {
      return lineMatch[1].replace(/^["']|["']$/g, "").trim();
    }
  }

  if (parsedHttp?.body) {
    try {
      const bodyJson = JSON.parse(parsedHttp.body);
      if (bodyJson && bodyJson.retry_after !== undefined && bodyJson.retry_after !== null) {
        return String(bodyJson.retry_after);
      }
    } catch {
      // Non-JSON error body; fall through to pattern scan.
    }
  }

  const combined = `${stderr || ""}\n${stdout || ""}`;
  const fallbackMatch = combined.match(
    /retry[-_ ]after\s*[:=]\s*("[^"]+"|'[^']+'|[A-Za-z]{3},\s*[^;\r\n]+|\d+(?:\.\d+)?)/i
  );
  if (fallbackMatch) {
    return fallbackMatch[1].replace(/^["']|["']$/g, "").trim();
  }
  return null;
}

function extractDiagnosticBodyMessage(parsedHttp) {
  if (!parsedHttp?.body) return "";
  try {
    const obj = JSON.parse(parsedHttp.body);
    if (typeof obj?.message === "string" && obj.message.trim()) {
      return obj.message.trim();
    }
  } catch {
    // Plain text error body.
  }
  return parsedHttp.body;
}

/**
 * Parse a `/copilot_internal/user` JSON payload into a normalized 30d snapshot.
 */
export function parseCopilotUserPayload(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return null;
  }
  const sku =
    typeof payload.access_type_sku === "string"
      ? payload.access_type_sku.trim().toLowerCase()
      : "";
  const plan = formatCopilotPlan(payload);
  const login =
    typeof payload.login === "string" && payload.login.trim()
      ? payload.login.trim()
      : null;
  const snapshots =
    payload.quota_snapshots &&
    typeof payload.quota_snapshots === "object" &&
    !Array.isArray(payload.quota_snapshots)
      ? payload.quota_snapshots
      : null;
  const hasPlanOrSku =
    (typeof payload.copilot_plan === "string" &&
      payload.copilot_plan.trim().length > 0) ||
    sku.length > 0;

  if (sku === "subscription_ended" || (!snapshots && login && hasPlanOrSku)) {
    const staticMsg = "Copilot subscription inactive or ended";
    return {
      ok: false,
      status: "unavailable",
      error: staticMsg,
      noCooldown: true,
      snapshot: normalizeSnapshot({
        provider: "copilot",
        pool_id: "copilot:premium",
        pool_label: plan ? `Copilot (${plan})` : "Copilot",
        account_label: login ? `@${login}` : null,
        source_tier: "tier1_native",
        precision: "exact",
        w5: null,
        w7: null,
        w30: null,
        raw_status: "unavailable",
        error_message: staticMsg,
      }),
    };
  }
  if (!snapshots) {
    return null;
  }
  const primary =
    snapshots.premium_interactions || snapshots.chat || snapshots.completions;
  const remPct = computeRemainingPct(primary);
  const resetAtMs = parseTimestampMs(
    payload.quota_reset_date_utc ?? payload.quota_reset_date
  );

  if (remPct === null) {
    return {
      ok: false,
      status: "unavailable",
      error: "Copilot returned no quota allowance for this account",
      snapshot: normalizeSnapshot({
        provider: "copilot",
        pool_id: "copilot:premium",
        pool_label: plan ? `Copilot (${plan})` : "Copilot",
        account_label: login ? `@${login}` : null,
        source_tier: "tier1_native",
        precision: "exact",
        w5: null,
        w7: null,
        w30: null,
        raw_status: "unavailable",
        error_message: "Copilot returned no quota allowance for this account",
      }),
    };
  }

  return {
    ok: true,
    status: "ok",
    error: null,
    snapshot: normalizeSnapshot({
      provider: "copilot",
      pool_id: "copilot:premium",
      pool_label: plan ? `Copilot (${plan})` : "Copilot Premium",
      account_label: login ? `@${login}` : null,
      source_tier: "tier1_native",
      precision: "exact",
      w5: null,
      w7: null,
      w30: {
        rem_pct: remPct,
        reset_at_ms: resetAtMs,
        window_mins: 43200,
        inactive: 0,
      },
      raw_status: "ok",
      error_message: null,
      extra: {
        ...(typeof primary?.entitlement === "number"
          ? { entitlement: primary.entitlement }
          : {}),
        ...(typeof primary?.remaining === "number"
          ? { remaining: primary.remaining }
          : {}),
        ...(typeof primary?.unlimited === "boolean"
          ? { unlimited: primary.unlimited }
          : {}),
        ...(plan ? { plan_type: plan } : {}),
      },
    }),
  };
}

/**
 * Classify `gh api --include` error output for HTTP 401/403/404/429 and Retry-After headers.
 */
export function classifyGhHttpError(stderr, stdout, nowMs = Date.now()) {
  const parsedHttp = parseHttpIncludeOutput(stdout);
  const combined = `${stderr || ""}\n${parsedHttp.body || stdout || ""}`;
  const statusMatch = combined.match(
    /\b(?:HTTP(?:\s+status)?\s*)?(401|403|404|429|500|502|503|504)\b/i
  );
  const httpStatus =
    parsedHttp.httpStatus !== null
      ? parsedHttp.httpStatus
      : statusMatch
        ? Number(statusMatch[1])
        : null;

  const retryAfterRaw = extractRetryAfterRaw(parsedHttp, stdout, stderr);
  const retryAfterMs = parseRetryAfterMs(retryAfterRaw, nowMs);
  const hasRetryAfter =
    typeof retryAfterMs === "number" &&
    Number.isFinite(retryAfterMs) &&
    retryAfterMs > 0;

  const isAuthMissing =
    httpStatus === 401 ||
    httpStatus === 403 ||
    httpStatus === 404 ||
    /not logged into|gh auth login|authentication required|requires authentication/i.test(
      combined
    );

  if (httpStatus === 429 || /rate[- ]?limit/i.test(combined)) {
    return {
      status: "rate_limited",
      httpStatus: 429,
      retryAfterMs,
      cooldown: true,
      retryReason: "http_429",
    };
  }

  if (isAuthMissing) {
    return {
      status: "unavailable",
      httpStatus,
      retryAfterMs,
      cooldown: true,
      retryReason: httpStatus ? `http_${httpStatus}` : "auth_unavailable",
    };
  }

  return {
    status: "error",
    httpStatus,
    retryAfterMs,
    cooldown: false,
    retryReason: hasRetryAfter
      ? httpStatus
        ? `http_${httpStatus}_retry_after`
        : "retry_after"
      : null,
  };
}

function buildErrorResult({
  status,
  message,
  nowMs,
  previousFailures = 0,
  cooldown = false,
  retryAfterMs = null,
  retryReason = null,
}) {
  const safeMsg = sanitizeErrorMessage(message);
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
        baseMs: 60_000,
        retryAfterMs,
      });
  } else if (hasRetryAfter) {
    retryAtMs = nowMs + Math.ceil(retryAfterMs);
    effectiveRetryReason = retryReason || "retry_after";
  }

  return {
    provider: "copilot",
    status,
    error: safeMsg,
    retryAtMs,
    retryReason: retryAtMs > 0 ? effectiveRetryReason : null,
    snapshots: [
      normalizeSnapshot({
        provider: "copilot",
        pool_id: "copilot:premium",
        pool_label: "Copilot Premium",
        account_label: null,
        source_tier: "tier1_native",
        precision: "exact",
        w5: null,
        w7: null,
        w30: null,
        raw_status: status,
        error_message: safeMsg,
      }),
    ],
  };
}

/**
 * Collect GitHub Copilot quota via `gh api --hostname github.com /copilot_internal/user`.
 */
export async function collectCopilotGh({
  env = process.env,
  command = "gh",
  runCommand = runBoundedCommand,
  now = Date.now,
  timeoutMs = COPILOT_GH_TIMEOUT_MS,
  maxStdoutBytes = COPILOT_GH_MAX_STDOUT_BYTES,
  previousFailures = 0,
} = {}) {
  const res = await runCommand(command, [...COPILOT_GH_ARGS], {
    env,
    timeoutMs,
    maxStdoutBytes,
  });
  const completedAtMs = now();

  if (res.spawnError) {
    const isMissing = res.spawnError.code === "ENOENT";
    return buildErrorResult({
      status: isMissing ? "unavailable" : "error",
      message: isMissing
        ? "gh CLI not found in PATH"
        : `gh api failed: ${res.spawnError.message}`,
      nowMs: completedAtMs,
      previousFailures,
    });
  }

  if (res.timedOut) {
    return buildErrorResult({
      status: "error",
      message: `gh api /copilot_internal/user timed out after ${timeoutMs}ms`,
      nowMs: completedAtMs,
      previousFailures,
    });
  }

  if (res.stdoutOverflow) {
    return buildErrorResult({
      status: "error",
      message: "gh api /copilot_internal/user exceeded stdout cap",
      nowMs: completedAtMs,
      previousFailures,
    });
  }

  const parsedHttp = parseHttpIncludeOutput(res.stdout);

  if (res.code !== 0 || (parsedHttp.httpStatus !== null && parsedHttp.httpStatus >= 400)) {
    const cls = classifyGhHttpError(res.stderr, res.stdout, completedAtMs);
    const bodyMsg = extractDiagnosticBodyMessage(parsedHttp);
    const message =
      res.stderr.trim() ||
      bodyMsg ||
      (cls.httpStatus ? `gh api returned HTTP ${cls.httpStatus}` : `gh api exited with code ${res.code}`);
    return buildErrorResult({
      status: cls.status,
      message,
      nowMs: completedAtMs,
      previousFailures,
      cooldown: cls.cooldown,
      retryAfterMs: cls.retryAfterMs,
      retryReason: cls.retryReason,
    });
  }

  let payload;
  try {
    payload = extractJsonBody(res.stdout);
  } catch (err) {
    return buildErrorResult({
      status: "error",
      message: `Failed to parse Copilot JSON: ${err.message}`,
      nowMs: completedAtMs,
      previousFailures,
    });
  }

  const mapped = parseCopilotUserPayload(payload);
  if (!mapped) {
    return buildErrorResult({
      status: "error",
      message: "Unexpected response from /copilot_internal/user",
      nowMs: completedAtMs,
      previousFailures,
    });
  }

  if (!mapped.ok) {
    if (mapped.noCooldown) {
      return {
        provider: "copilot",
        status: mapped.status,
        error: mapped.error,
        retryAtMs: 0,
        retryReason: null,
        snapshots: [mapped.snapshot],
      };
    }
    return {
      provider: "copilot",
      status: mapped.status,
      error: mapped.error,
      retryAtMs:
        completedAtMs + computeExponentialBackoffMs(previousFailures, { baseMs: 60_000 }),
      retryReason: "no_allowance",
      snapshots: [mapped.snapshot],
    };
  }

  return {
    provider: "copilot",
    status: "ok",
    error: null,
    retryAtMs: 0,
    retryReason: null,
    snapshots: [mapped.snapshot],
  };
}

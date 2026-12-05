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

function extractJsonBody(stdout) {
  const trimmed = String(stdout ?? "").trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("{")) {
    return JSON.parse(trimmed);
  }
  const splitIdx = trimmed.search(/\r?\n\r?\n\{/);
  if (splitIdx !== -1) {
    const jsonPart = trimmed.slice(splitIdx).trim();
    return JSON.parse(jsonPart);
  }
  const braceIdx = trimmed.indexOf("{");
  if (braceIdx !== -1) {
    return JSON.parse(trimmed.slice(braceIdx));
  }
  return null;
}

/**
 * Parse a `/copilot_internal/user` JSON payload into a normalized 30d snapshot.
 */
export function parseCopilotUserPayload(payload) {
  if (!payload || typeof payload !== "object") {
    return null;
  }
  const snapshots = payload.quota_snapshots;
  if (!snapshots || typeof snapshots !== "object") {
    return null;
  }
  const primary =
    snapshots.premium_interactions || snapshots.chat || snapshots.completions;
  const remPct = computeRemainingPct(primary);
  const resetAtMs = parseTimestampMs(
    payload.quota_reset_date_utc ?? payload.quota_reset_date
  );
  const plan = formatCopilotPlan(payload);
  const login =
    typeof payload.login === "string" && payload.login.trim()
      ? payload.login.trim()
      : null;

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
 * Classify `gh api` error output for HTTP 401/403/404/429 and Retry-After headers.
 */
export function classifyGhHttpError(stderr, stdout, nowMs = Date.now()) {
  const combined = `${stderr || ""}\n${stdout || ""}`;
  const statusMatch = combined.match(/\b(?:HTTP(?:\s+status)?\s*)?(401|403|404|429)\b/i);
  const httpStatus = statusMatch ? Number(statusMatch[1]) : null;

  let retryAfterRaw = null;
  const headerMatch = combined.match(/retry[-_ ]after\s*[:=]\s*([^\r\n,}]+)/i);
  if (headerMatch) {
    retryAfterRaw = headerMatch[1].replace(/["']/g, "").trim();
  }
  const retryAfterMs = parseRetryAfterMs(retryAfterRaw, nowMs);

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
    retryReason: null,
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
  const retryAtMs = cooldown
    ? nowMs +
      computeExponentialBackoffMs(previousFailures, {
        baseMs: 60_000,
        retryAfterMs,
      })
    : 0;

  return {
    provider: "copilot",
    status,
    error: safeMsg,
    retryAtMs,
    retryReason,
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
  const nowMs = now();
  const res = await runCommand(command, [...COPILOT_GH_ARGS], {
    env,
    timeoutMs,
    maxStdoutBytes,
  });

  if (res.spawnError) {
    const isMissing = res.spawnError.code === "ENOENT";
    return buildErrorResult({
      status: isMissing ? "unavailable" : "error",
      message: isMissing
        ? "gh CLI not found in PATH"
        : `gh api failed: ${res.spawnError.message}`,
      nowMs,
      previousFailures,
    });
  }

  if (res.timedOut) {
    return buildErrorResult({
      status: "error",
      message: `gh api /copilot_internal/user timed out after ${timeoutMs}ms`,
      nowMs,
      previousFailures,
    });
  }

  if (res.stdoutOverflow) {
    return buildErrorResult({
      status: "error",
      message: "gh api /copilot_internal/user exceeded stdout cap",
      nowMs,
      previousFailures,
    });
  }

  if (res.code !== 0) {
    const cls = classifyGhHttpError(res.stderr, res.stdout, nowMs);
    return buildErrorResult({
      status: cls.status,
      message:
        res.stderr.trim() ||
        res.stdout.trim() ||
        `gh api exited with code ${res.code}`,
      nowMs,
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
      nowMs,
      previousFailures,
    });
  }

  const mapped = parseCopilotUserPayload(payload);
  if (!mapped) {
    return buildErrorResult({
      status: "error",
      message: "Unexpected response from /copilot_internal/user",
      nowMs,
      previousFailures,
    });
  }

  if (!mapped.ok) {
    return {
      provider: "copilot",
      status: mapped.status,
      error: mapped.error,
      retryAtMs:
        nowMs + computeExponentialBackoffMs(previousFailures, { baseMs: 60_000 }),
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

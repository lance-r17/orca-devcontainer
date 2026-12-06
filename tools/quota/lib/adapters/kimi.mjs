// Tier-1 CLI-delegated Kimi Code (`kimi:default`) 5h/7d/30d quota collector adapter.
// Never opens or parses local auth.json files directly; delegates OAuth/API-key resolution to `pi auth`.

import { runBoundedCommand } from "../exec.mjs";
import {
  WINDOW_MINUTES,
  clampPct,
  computeExponentialBackoffMs,
  normalizeSnapshot,
  parseRetryAfterMs,
  parseTimestampMs,
  sanitizeErrorMessage,
} from "../normalize.mjs";

export const KIMI_DEFAULT_BASE_URL = "https://api.kimi.com/coding/v1";
export const KIMI_AUTH_CHECK_ARGS = Object.freeze([
  "auth",
  "check",
  "--provider",
  "kimi-coding",
  "--json",
]);
// Kimi Code OAuth access tokens have a 15m (900s) lifetime whereas `pi auth print-bearer-token`
// defaults to `--min-expiry 30m`, which would trigger spurious refresh failures without `--min-expiry 1m`.
export const KIMI_BEARER_TOKEN_ARGS = Object.freeze([
  "auth",
  "print-bearer-token",
  "--provider",
  "kimi-coding",
  "--min-expiry",
  "1m",
]);
export const KIMI_API_KEY_ARGS = Object.freeze([
  "auth",
  "print-api-key",
  "--provider",
  "kimi-coding",
]);

export const KIMI_CLI_TIMEOUT_MS = 5_000;
export const KIMI_CLI_MAX_BYTES = 64 * 1024;
export const KIMI_API_TIMEOUT_MS = 10_000;
export const KIMI_API_MAX_BYTES = 64 * 1024;

function redactToken(message, token = "") {
  let text = String(message || "");
  if (token && typeof token === "string") {
    text = text.split(token).join("[REDACTED]");
  }
  return sanitizeErrorMessage(text);
}

function toFiniteNumber(value) {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function parseJsonStdout(stdout) {
  const trimmed = String(stdout ?? "").trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object") return parsed;
  } catch {
    // Fall back to scanning lines if CLI emitted preamble output.
  }
  const lines = trimmed.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === "object") return parsed;
    } catch {
      // Keep scanning backwards for a complete JSON object line.
    }
  }
  return null;
}

/**
 * Convert a Kimi `limit.window` (`duration` + `timeUnit`) object into minutes.
 */
export function kimiWindowToMinutes(win) {
  if (!win || typeof win !== "object") return null;
  const duration = toFiniteNumber(win.duration);
  if (duration === null || duration <= 0) return null;

  const unit = typeof win.timeUnit === "string" ? win.timeUnit.trim().toUpperCase() : "";
  let minutes;
  if (unit.includes("MINUTE")) {
    minutes = duration;
  } else if (unit.includes("HOUR")) {
    minutes = duration * 60;
  } else if (unit.includes("DAY")) {
    minutes = duration * 1440;
  } else if (unit.includes("SECOND")) {
    minutes = Math.round(duration / 60);
  } else {
    minutes = duration;
  }
  return Number.isFinite(minutes) && minutes > 0 ? minutes : null;
}

function mapDetailWindow(detail, windowMins) {
  if (!detail || typeof detail !== "object") return null;
  const limit = toFiniteNumber(detail.limit);
  if (limit === null || limit <= 0) return null;

  const remaining = toFiniteNumber(detail.remaining);
  const used = toFiniteNumber(detail.used);
  let remPct = null;
  if (remaining !== null) {
    remPct = clampPct((remaining / limit) * 100);
  } else if (used !== null) {
    remPct = clampPct(100 - (used / limit) * 100);
  }
  if (remPct === null) return null;

  const resetAtMs = parseTimestampMs(
    detail.resetTime ?? detail.resetAt ?? detail.reset_time
  );
  return {
    rem_pct: remPct,
    used_pct: clampPct(100 - remPct),
    reset_at_ms: resetAtMs,
    window_mins: windowMins,
    inactive: 0,
  };
}

function mapRatioWindow(entry, windowMins) {
  if (!entry || typeof entry !== "object") return null;
  const usedRatio = toFiniteNumber(entry.used_ratio);
  if (usedRatio === null) return null;

  const remPct = clampPct((1 - usedRatio) * 100);
  if (remPct === null) return null;

  const resetAtMs = parseTimestampMs(
    entry.reset_time ?? entry.resetTime ?? entry.resetAt
  );
  return {
    rem_pct: remPct,
    used_pct: clampPct(100 - remPct),
    reset_at_ms: resetAtMs,
    window_mins: windowMins,
    inactive: 0,
  };
}

/**
 * Normalize Kimi Code `/usages` response into `w5`, `w7`, and optional `w30` windows,
 * strictly stripping `booster_wallet` and all account/user/subscription identifiers.
 */
export function mapKimiUsagePayload(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return null;
  }

  let w5 = null;
  let bestDiff = Infinity;
  if (Array.isArray(data.limits)) {
    for (const entry of data.limits) {
      if (!entry || typeof entry !== "object") continue;
      const mins = kimiWindowToMinutes(entry.window) ?? WINDOW_MINUTES.w5;
      const mapped = mapDetailWindow(entry.detail, mins);
      if (!mapped) continue;
      const diff = Math.abs(mins - WINDOW_MINUTES.w5);
      if (w5 === null || diff < bestDiff) {
        w5 = mapped;
        bestDiff = diff;
      }
    }
  }
  if (w5 === null) {
    w5 = mapRatioWindow(data.usages?.limit_5h, WINDOW_MINUTES.w5);
  }

  const w7 =
    mapDetailWindow(data.usage, WINDOW_MINUTES.w7) ??
    mapRatioWindow(data.usages?.limit_7d, WINDOW_MINUTES.w7);

  const w30 = mapRatioWindow(
    data.usages?.limit_month_total,
    WINDOW_MINUTES.w30
  );

  if (!w5 && !w7 && !w30) {
    return null;
  }
  return { w5, w7, w30 };
}

/**
 * Resolve Kimi Code credential strictly via `KIMI_CODE_API_KEY` env or bounded `pi auth` subprocesses.
 */
export async function resolveKimiCredential({
  env = process.env,
  execCommand = runBoundedCommand,
  command = "pi",
  timeoutMs = KIMI_CLI_TIMEOUT_MS,
  maxBytes = KIMI_CLI_MAX_BYTES,
} = {}) {
  const rawEnvKey = env?.KIMI_CODE_API_KEY;
  if (typeof rawEnvKey === "string") {
    const trimmed = rawEnvKey.trim();
    if (trimmed.length > 0 && !/\s/.test(trimmed)) {
      return { ok: true, token: trimmed, credentialSource: "env" };
    }
  }

  const checkRes = await execCommand(command, [...KIMI_AUTH_CHECK_ARGS], {
    env,
    timeoutMs,
    maxStdoutBytes: maxBytes,
    maxStderrBytes: maxBytes,
  });

  if (checkRes.spawnError) {
    const isMissing = checkRes.spawnError.code === "ENOENT";
    return {
      ok: false,
      status: "unavailable",
      message: sanitizeErrorMessage(
        isMissing
          ? "pi CLI not found in PATH"
          : `pi auth check failed: ${checkRes.spawnError.message}`
      ),
    };
  }
  if (checkRes.timedOut) {
    return {
      ok: false,
      status: "unavailable",
      message: sanitizeErrorMessage(`pi auth check timed out after ${timeoutMs}ms`),
    };
  }
  if (checkRes.stdoutOverflow) {
    return {
      ok: false,
      status: "unavailable",
      message: sanitizeErrorMessage("pi auth check exceeded stdout cap"),
    };
  }

  const checkJson = parseJsonStdout(checkRes.stdout);
  if (!checkJson || checkJson.status !== "ready") {
    const statusLabel = checkJson?.status ? String(checkJson.status) : "unavailable";
    const fallbackErr =
      checkRes.code !== 0 && !checkJson
        ? checkRes.stderr?.trim() || `pi auth check exited with code ${checkRes.code}`
        : `Kimi Code auth not ready (${statusLabel}); run 'pi auth login kimi-coding'`;
    return {
      ok: false,
      status: "unavailable",
      message: sanitizeErrorMessage(fallbackErr),
    };
  }

  let printArgs;
  let credentialSource;
  if (checkJson.authType === "oauth") {
    printArgs = [...KIMI_BEARER_TOKEN_ARGS];
    credentialSource = "oauth";
  } else if (checkJson.authType === "api_key") {
    printArgs = [...KIMI_API_KEY_ARGS];
    credentialSource = "api_key";
  } else {
    return {
      ok: false,
      status: "unavailable",
      message: sanitizeErrorMessage(
        `Unsupported Kimi Code authType '${String(checkJson.authType || "unknown")}'`
      ),
    };
  }

  const printRes = await execCommand(command, printArgs, {
    env,
    timeoutMs,
    maxStdoutBytes: maxBytes,
    maxStderrBytes: maxBytes,
  });

  if (printRes.spawnError) {
    return {
      ok: false,
      status: "unavailable",
      message: sanitizeErrorMessage(
        `pi credential lookup failed: ${printRes.spawnError.message}`
      ),
    };
  }
  if (printRes.timedOut) {
    return {
      ok: false,
      status: "unavailable",
      message: sanitizeErrorMessage(
        `pi credential lookup timed out after ${timeoutMs}ms`
      ),
    };
  }
  if (printRes.stdoutOverflow) {
    return {
      ok: false,
      status: "unavailable",
      message: sanitizeErrorMessage("pi credential lookup exceeded stdout cap"),
    };
  }
  if (printRes.code !== 0) {
    const errText =
      printRes.stderr?.trim() || `pi credential lookup exited with code ${printRes.code}`;
    return {
      ok: false,
      status: "unavailable",
      message: redactToken(errText, printRes.stdout?.trim()),
    };
  }

  const token = String(printRes.stdout ?? "").trim();
  if (!token || /\s/.test(token)) {
    return {
      ok: false,
      status: "unavailable",
      message: sanitizeErrorMessage(
        "pi returned an empty or malformed Kimi Code credential"
      ),
    };
  }

  return { ok: true, token, credentialSource };
}

async function readBoundedJson(response, maxBytes = KIMI_API_MAX_BYTES) {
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

function buildKimiResult({
  status,
  message = null,
  w5 = null,
  w7 = null,
  w30 = null,
  retryAtMs = 0,
  retryReason = null,
  token = "",
}) {
  const safeMsg = message ? redactToken(message, token) : null;
  return {
    provider: "kimi",
    skipped: false,
    status,
    error: safeMsg,
    retryAtMs,
    retryReason: retryAtMs > 0 ? retryReason : null,
    snapshots: [
      normalizeSnapshot({
        provider: "kimi",
        pool_id: "kimi:default",
        pool_label: "Kimi Code",
        account_label: null,
        source_tier: "tier1_native",
        precision: "exact",
        w5,
        w7,
        w30,
        raw_status: status,
        error_message: safeMsg,
        extra: null,
      }),
    ],
  };
}

/**
 * Collect Kimi Code (`kimi:default`) 5h/7d/(30d) quota via CLI-delegated `pi auth` or `KIMI_CODE_API_KEY`.
 */
export async function collectKimi({
  env = process.env,
  now = Date.now,
  previousFailures = 0,
  execCommand = runBoundedCommand,
  fetchImpl = globalThis.fetch,
  command = "pi",
  cliTimeoutMs = KIMI_CLI_TIMEOUT_MS,
  apiTimeoutMs = KIMI_API_TIMEOUT_MS,
} = {}) {
  const cred = await resolveKimiCredential({
    env,
    execCommand,
    command,
    timeoutMs: cliTimeoutMs,
    maxBytes: KIMI_CLI_MAX_BYTES,
  });

  if (!cred.ok) {
    return buildKimiResult({
      status: "unavailable",
      message: cred.message || "Kimi Code credentials unavailable",
      retryAtMs: 0,
      retryReason: null,
    });
  }

  const rawBaseUrl =
    typeof env?.KIMI_CODE_BASE_URL === "string" && env.KIMI_CODE_BASE_URL.trim()
      ? env.KIMI_CODE_BASE_URL.trim()
      : KIMI_DEFAULT_BASE_URL;
  const baseUrl = rawBaseUrl.replace(/\/+$/, "");
  const usageUrl = `${baseUrl}/usages`;

  let response;
  const timeoutSig = AbortSignal.timeout(apiTimeoutMs);
  try {
    response = await fetchImpl(usageUrl, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${cred.token}`,
        Accept: "application/json",
      },
      redirect: "error",
      signal: timeoutSig,
    });
  } catch (err) {
    const completedAtMs = now();
    const isTimeout = err?.name === "TimeoutError" || timeoutSig.aborted;
    const retryAtMs =
      completedAtMs + computeExponentialBackoffMs(previousFailures, { baseMs: 60_000 });
    return buildKimiResult({
      status: "error",
      message: isTimeout
        ? `Kimi Code usage request timed out after ${apiTimeoutMs}ms`
        : `Kimi Code usage request failed: ${err?.message || "network error"}`,
      retryAtMs,
      retryReason: isTimeout ? "timeout" : "network_error",
      token: cred.token,
    });
  }

  const completedAtMs = now();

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

    if (response.status === 401 || response.status === 403) {
      return buildKimiResult({
        status: "unavailable",
        message: `Kimi Code authorization failed (HTTP ${response.status}); re-authenticate via 'pi auth login kimi-coding'`,
        retryAtMs: 0,
        retryReason: null,
        token: cred.token,
      });
    }

    if (response.status === 429) {
      const retryAtMs =
        completedAtMs +
        computeExponentialBackoffMs(previousFailures, {
          baseMs: 60_000,
          retryAfterMs,
        });
      return buildKimiResult({
        status: "rate_limited",
        message: "Kimi Code usage request rate-limited (HTTP 429)",
        retryAtMs,
        retryReason: "http_429",
        token: cred.token,
      });
    }

    if (response.status >= 500) {
      const retryAtMs =
        completedAtMs +
        computeExponentialBackoffMs(previousFailures, {
          baseMs: 60_000,
          retryAfterMs,
        });
      return buildKimiResult({
        status: "error",
        message: `Kimi Code usage endpoint returned HTTP ${response.status}`,
        retryAtMs,
        retryReason: hasRetryAfter
          ? `http_${response.status}_retry_after`
          : `http_${response.status}`,
        token: cred.token,
      });
    }

    return buildKimiResult({
      status: "error",
      message: `Kimi Code usage endpoint returned HTTP ${response.status}`,
      retryAtMs: hasRetryAfter ? completedAtMs + Math.ceil(retryAfterMs) : 0,
      retryReason: hasRetryAfter ? `http_${response.status}_retry_after` : null,
      token: cred.token,
    });
  }

  let payload;
  try {
    payload = await readBoundedJson(response);
  } catch (err) {
    return buildKimiResult({
      status: "error",
      message: `Kimi Code usage parse error: ${err?.message || "invalid JSON"}`,
      retryAtMs: 0,
      retryReason: null,
      token: cred.token,
    });
  }

  const mapped = mapKimiUsagePayload(payload);
  if (!mapped) {
    return buildKimiResult({
      status: "error",
      message: "Kimi Code usage response did not include quota windows",
      retryAtMs: 0,
      retryReason: null,
      token: cred.token,
    });
  }

  return buildKimiResult({
    status: "ok",
    w5: mapped.w5,
    w7: mapped.w7,
    w30: mapped.w30,
    retryAtMs: 0,
    retryReason: null,
  });
}

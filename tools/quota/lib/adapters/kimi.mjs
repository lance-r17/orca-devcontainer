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

export const KIMI_DIAGNOSTICS = Object.freeze({
  CLI_NOT_FOUND: "Kimi Code unavailable: pi CLI not found in PATH",
  CLI_SPAWN_ERROR: "Kimi Code unavailable: pi CLI invocation failed",
  CLI_CHECK_TIMEOUT: "Kimi Code unavailable: pi auth check timed out",
  CLI_CHECK_OVERFLOW: "Kimi Code unavailable: pi auth check exceeded output cap",
  CLI_CHECK_FAILED:
    "Kimi Code unavailable: pi auth check failed; run 'pi auth login kimi-coding'",
  AUTH_NOT_READY: "Kimi Code auth not ready; run 'pi auth login kimi-coding'",
  AUTH_UNSUPPORTED_TYPE: "Unsupported Kimi Code authType returned by pi CLI",
  CRED_SPAWN_ERROR: "Kimi Code credential lookup failed",
  CRED_TIMEOUT: "Kimi Code credential lookup timed out",
  CRED_OVERFLOW: "Kimi Code credential lookup exceeded output cap",
  CRED_FAILED:
    "Kimi Code credential lookup failed; run 'pi auth login kimi-coding'",
  CRED_EMPTY: "Kimi Code credential returned by pi CLI was invalid",
  CRED_UNAVAILABLE: "Kimi Code credentials unavailable",
  API_TIMEOUT: "Kimi Code usage request timed out",
  API_NETWORK_ERROR: "Kimi Code usage request failed",
  API_BODY_TIMEOUT: "Kimi Code usage body read timed out",
  API_BODY_TOO_LARGE: "Kimi Code usage response exceeded byte cap",
  API_BODY_READ_ERROR: "Kimi Code usage body read failed",
  API_INVALID_JSON: "Kimi Code usage response contained invalid JSON",
  API_MISSING_WINDOWS: "Kimi Code usage response did not include quota windows",
  HTTP_401:
    "Kimi Code authorization failed (HTTP 401); re-authenticate via 'pi auth login kimi-coding'",
  HTTP_403:
    "Kimi Code authorization failed (HTTP 403); re-authenticate via 'pi auth login kimi-coding'",
  HTTP_429: "Kimi Code usage request rate-limited (HTTP 429)",
  HTTP_5XX: "Kimi Code usage endpoint returned HTTP 5xx",
  HTTP_ERROR: "Kimi Code usage endpoint returned HTTP error",
});

const ALLOWED_DIAGNOSTIC_MESSAGES = new Set(Object.values(KIMI_DIAGNOSTICS));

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
 * Returns `null` when duration or timeUnit is missing, invalid, or unknown.
 */
export function kimiWindowToMinutes(win) {
  if (!win || typeof win !== "object") return null;
  const duration = toFiniteNumber(win.duration);
  if (duration === null || duration <= 0) return null;

  if (typeof win.timeUnit !== "string") return null;
  const unit = win.timeUnit.trim().toUpperCase();
  let minutes;
  if (
    unit === "MINUTE" ||
    unit === "MINUTES" ||
    unit === "TIME_UNIT_MINUTE" ||
    unit === "TIME_UNIT_MINUTES"
  ) {
    minutes = duration;
  } else if (
    unit === "HOUR" ||
    unit === "HOURS" ||
    unit === "TIME_UNIT_HOUR" ||
    unit === "TIME_UNIT_HOURS"
  ) {
    minutes = duration * 60;
  } else if (
    unit === "DAY" ||
    unit === "DAYS" ||
    unit === "TIME_UNIT_DAY" ||
    unit === "TIME_UNIT_DAYS"
  ) {
    minutes = duration * 1440;
  } else if (
    unit === "SECOND" ||
    unit === "SECONDS" ||
    unit === "TIME_UNIT_SECOND" ||
    unit === "TIME_UNIT_SECONDS"
  ) {
    minutes = Math.round(duration / 60);
  } else {
    return null;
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
 * Normalize Kimi Code `/usages` response into `w5`, `w7`, and optional `w30` windows
 * plus strictly boolean `hasPositiveBooster`, stripping `booster_wallet` and all identifiers.
 */
export function mapKimiUsagePayload(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return null;
  }

  let w5 = null;
  let w5Detail = null;
  let bestDiff = Infinity;
  if (Array.isArray(data.limits)) {
    for (const entry of data.limits) {
      if (!entry || typeof entry !== "object") continue;
      const mins = kimiWindowToMinutes(entry.window);
      if (mins === null) continue;
      const mapped = mapDetailWindow(entry.detail, mins);
      if (!mapped) continue;
      const diff = Math.abs(mins - WINDOW_MINUTES.w5);
      if (w5 === null || diff < bestDiff) {
        w5 = mapped;
        w5Detail = entry.detail;
        bestDiff = diff;
      }
    }
  }
  if (w5 === null) {
    w5 = mapRatioWindow(data.usages?.limit_5h, WINDOW_MINUTES.w5);
  }

  const detailUsed = toFiniteNumber(w5Detail?.used);
  const limit5hUsedRatio = toFiniteNumber(data.usages?.limit_5h?.used_ratio);
  if (
    w5 !== null &&
    w5.rem_pct === 100 &&
    (detailUsed === null || detailUsed === 0) &&
    (limit5hUsedRatio === null || limit5hUsedRatio === 0)
  ) {
    w5 = {
      ...w5,
      rem_pct: 100,
      used_pct: 0,
      reset_at_ms: null,
      inactive: 1,
    };
  }

  const w7 =
    mapDetailWindow(data.usage, WINDOW_MINUTES.w7) ??
    mapRatioWindow(data.usages?.limit_7d, WINDOW_MINUTES.w7);

  const w30 =
    mapRatioWindow(data.usages?.limit_month_total, WINDOW_MINUTES.w30) ??
    mapRatioWindow(data.usages?.limit_month_code, WINDOW_MINUTES.w30);

  if (!w5 && !w7 && !w30) {
    return null;
  }

  const boosterAmountLeft = toFiniteNumber(
    data.booster_wallet?.balance?.amountLeft
  );
  const hasPositiveBooster =
    boosterAmountLeft !== null && boosterAmountLeft > 0;

  return { w5, w7, w30, hasPositiveBooster };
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
      message: isMissing
        ? KIMI_DIAGNOSTICS.CLI_NOT_FOUND
        : KIMI_DIAGNOSTICS.CLI_SPAWN_ERROR,
    };
  }
  if (checkRes.timedOut) {
    return {
      ok: false,
      status: "unavailable",
      message: KIMI_DIAGNOSTICS.CLI_CHECK_TIMEOUT,
    };
  }
  if (checkRes.stdoutOverflow) {
    return {
      ok: false,
      status: "unavailable",
      message: KIMI_DIAGNOSTICS.CLI_CHECK_OVERFLOW,
    };
  }

  const checkJson = parseJsonStdout(checkRes.stdout);
  if (!checkJson || checkJson.status !== "ready") {
    const message =
      checkRes.code !== 0 && !checkJson
        ? KIMI_DIAGNOSTICS.CLI_CHECK_FAILED
        : KIMI_DIAGNOSTICS.AUTH_NOT_READY;
    return {
      ok: false,
      status: "unavailable",
      message,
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
      message: KIMI_DIAGNOSTICS.AUTH_UNSUPPORTED_TYPE,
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
      message: KIMI_DIAGNOSTICS.CRED_SPAWN_ERROR,
    };
  }
  if (printRes.timedOut) {
    return {
      ok: false,
      status: "unavailable",
      message: KIMI_DIAGNOSTICS.CRED_TIMEOUT,
    };
  }
  if (printRes.stdoutOverflow) {
    return {
      ok: false,
      status: "unavailable",
      message: KIMI_DIAGNOSTICS.CRED_OVERFLOW,
    };
  }
  if (printRes.code !== 0) {
    return {
      ok: false,
      status: "unavailable",
      message: KIMI_DIAGNOSTICS.CRED_FAILED,
    };
  }

  const token = String(printRes.stdout ?? "").trim();
  if (!token || /\s/.test(token)) {
    return {
      ok: false,
      status: "unavailable",
      message: KIMI_DIAGNOSTICS.CRED_EMPTY,
    };
  }

  return { ok: true, token, credentialSource };
}

function makeCodedError(code) {
  const err = new Error(code);
  err.code = code;
  return err;
}

async function readBoundedText(
  response,
  maxBytes = KIMI_API_MAX_BYTES,
  signal = null
) {
  if (signal?.aborted) {
    throw makeCodedError("KIMI_BODY_TIMEOUT");
  }

  if (!response.body || typeof response.body.getReader !== "function") {
    let onAbort = null;
    const textPromise = response.text();
    const text = await new Promise((resolve, reject) => {
      if (signal) {
        onAbort = () => reject(makeCodedError("KIMI_BODY_TIMEOUT"));
        signal.addEventListener("abort", onAbort, { once: true });
      }
      textPromise.then(resolve, reject);
    }).finally(() => {
      if (signal && onAbort) {
        signal.removeEventListener("abort", onAbort);
      }
    });
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw makeCodedError("KIMI_BODY_TOO_LARGE");
    }
    return text;
  }

  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  let onAbort = null;
  const abortPromise = signal
    ? new Promise((_, reject) => {
        onAbort = () => {
          void reader.cancel().catch(() => {});
          reject(makeCodedError("KIMI_BODY_TIMEOUT"));
        };
        signal.addEventListener("abort", onAbort, { once: true });
      })
    : null;

  try {
    while (true) {
      const readRes = abortPromise
        ? await Promise.race([reader.read(), abortPromise])
        : await reader.read();
      if (readRes.done) break;
      const buf = Buffer.from(readRes.value);
      total += buf.length;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw makeCodedError("KIMI_BODY_TOO_LARGE");
      }
      chunks.push(buf);
    }
  } finally {
    if (signal && onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
    reader.releaseLock?.();
  }
  return Buffer.concat(chunks).toString("utf8");
}

function buildKimiResult({
  status,
  message = null,
  w5 = null,
  w7 = null,
  w30 = null,
  extra = null,
  retryAtMs = 0,
  retryReason = null,
}) {
  const safeMsg =
    message === null
      ? null
      : ALLOWED_DIAGNOSTIC_MESSAGES.has(message)
        ? sanitizeErrorMessage(message)
        : KIMI_DIAGNOSTICS.HTTP_ERROR;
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
        extra,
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
      message: cred.message || KIMI_DIAGNOSTICS.CRED_UNAVAILABLE,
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

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, apiTimeoutMs);

  let response;
  try {
    try {
      response = await fetchImpl(usageUrl, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${cred.token}`,
          Accept: "application/json",
        },
        redirect: "error",
        signal: controller.signal,
      });
    } catch (err) {
      const completedAtMs = now();
      const isTimeout =
        timedOut ||
        controller.signal.aborted ||
        err?.name === "TimeoutError" ||
        err?.name === "AbortError";
      const retryAtMs =
        completedAtMs +
        computeExponentialBackoffMs(previousFailures, { baseMs: 60_000 });
      return buildKimiResult({
        status: "error",
        message: isTimeout
          ? KIMI_DIAGNOSTICS.API_TIMEOUT
          : KIMI_DIAGNOSTICS.API_NETWORK_ERROR,
        retryAtMs,
        retryReason: isTimeout ? "timeout" : "network_error",
      });
    }

    if (!response.ok) {
      const completedAtMs = now();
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
          message:
            response.status === 401
              ? KIMI_DIAGNOSTICS.HTTP_401
              : KIMI_DIAGNOSTICS.HTTP_403,
          retryAtMs: 0,
          retryReason: null,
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
          message: KIMI_DIAGNOSTICS.HTTP_429,
          retryAtMs,
          retryReason: "http_429",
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
          message: KIMI_DIAGNOSTICS.HTTP_5XX,
          retryAtMs,
          retryReason: hasRetryAfter ? "http_5xx_retry_after" : "http_5xx",
        });
      }

      return buildKimiResult({
        status: "error",
        message: KIMI_DIAGNOSTICS.HTTP_ERROR,
        retryAtMs: hasRetryAfter ? completedAtMs + Math.ceil(retryAfterMs) : 0,
        retryReason: hasRetryAfter ? "http_error_retry_after" : null,
      });
    }

    let rawText;
    try {
      rawText = await readBoundedText(
        response,
        KIMI_API_MAX_BYTES,
        controller.signal
      );
    } catch (err) {
      const completedAtMs = now();
      const isTooLarge = err?.code === "KIMI_BODY_TOO_LARGE";
      const isTimeout =
        !isTooLarge &&
        (timedOut ||
          controller.signal.aborted ||
          err?.code === "KIMI_BODY_TIMEOUT" ||
          err?.name === "TimeoutError" ||
          err?.name === "AbortError");
      const retryAtMs =
        completedAtMs +
        computeExponentialBackoffMs(previousFailures, { baseMs: 60_000 });
      return buildKimiResult({
        status: "error",
        message: isTooLarge
          ? KIMI_DIAGNOSTICS.API_BODY_TOO_LARGE
          : isTimeout
            ? KIMI_DIAGNOSTICS.API_BODY_TIMEOUT
            : KIMI_DIAGNOSTICS.API_BODY_READ_ERROR,
        retryAtMs,
        retryReason: isTooLarge
          ? "body_too_large"
          : isTimeout
            ? "body_timeout"
            : "body_read_error",
      });
    }

    let payload;
    try {
      payload = JSON.parse(rawText);
    } catch {
      const completedAtMs = now();
      const retryAtMs =
        completedAtMs +
        computeExponentialBackoffMs(previousFailures, { baseMs: 60_000 });
      return buildKimiResult({
        status: "error",
        message: KIMI_DIAGNOSTICS.API_INVALID_JSON,
        retryAtMs,
        retryReason: "invalid_json",
      });
    }

    const mapped = mapKimiUsagePayload(payload);
    if (!mapped) {
      const completedAtMs = now();
      const retryAtMs =
        completedAtMs +
        computeExponentialBackoffMs(previousFailures, { baseMs: 60_000 });
      return buildKimiResult({
        status: "error",
        message: KIMI_DIAGNOSTICS.API_MISSING_WINDOWS,
        retryAtMs,
        retryReason: "missing_windows",
      });
    }

    return buildKimiResult({
      status: "ok",
      w5: mapped.w5,
      w7: mapped.w7,
      w30: mapped.w30,
      extra: {
        has_positive_booster: Boolean(mapped.hasPositiveBooster),
      },
      retryAtMs: 0,
      retryReason: null,
    });
  } finally {
    clearTimeout(timer);
  }
}

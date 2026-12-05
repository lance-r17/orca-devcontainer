// OpenAI Codex (`codex app-server`) stdio JSON-RPC 2.0 collector adapter.

import { spawn } from "node:child_process";
import { terminateChildProcess } from "../exec.mjs";
import {
  clampPct,
  computeExponentialBackoffMs,
  normalizeSnapshot,
  parseTimestampMs,
  sanitizeErrorMessage,
} from "../normalize.mjs";

export const CODEX_INIT_TIMEOUT_MS = 5_000;
export const CODEX_RPC_TIMEOUT_MS = 8_000;
export const CODEX_RPC_MAX_STDOUT_BYTES = 512 * 1024;
export const CODEX_RPC_MAX_STDERR_BYTES = 64 * 1024;
const CODEX_SESSION_WINDOW_MINS = 300;
const CODEX_WEEKLY_WINDOW_MINS = 10080;
const CODEX_DURATION_TOLERANCE_MINS = 1;

/**
 * Thrown/classified when Codex is configured with an API key rather than ChatGPT OAuth.
 */
export class CodexUsageApiKeyAuthError extends Error {
  constructor(message = "API key authentication requires a ChatGPT account for usage") {
    super(message);
    this.name = "CodexUsageApiKeyAuthError";
  }
}

function classifyCodexWindowDuration(windowDurationMins) {
  if (typeof windowDurationMins !== "number" || !Number.isFinite(windowDurationMins)) {
    return null;
  }
  if (
    Math.abs(windowDurationMins - CODEX_SESSION_WINDOW_MINS) <=
    CODEX_DURATION_TOLERANCE_MINS
  ) {
    return "w5";
  }
  if (
    Math.abs(windowDurationMins - CODEX_WEEKLY_WINDOW_MINS) <=
    CODEX_DURATION_TOLERANCE_MINS
  ) {
    return "w7";
  }
  return null;
}

function mapCodexWindow(raw, defaultMins) {
  if (!raw || typeof raw !== "object") return null;
  if (typeof raw.usedPercent !== "number" || !Number.isFinite(raw.usedPercent)) {
    return null;
  }
  return {
    rem_pct: clampPct(100 - raw.usedPercent),
    reset_at_ms: parseTimestampMs(raw.resetsAt),
    window_mins: defaultMins,
    inactive: 0,
  };
}

function parseResetCredits(raw) {
  if (!raw || typeof raw !== "object") return null;
  if (typeof raw.availableCount !== "number" || !Number.isFinite(raw.availableCount)) {
    return null;
  }
  const out = {
    available_count: Math.max(0, Math.floor(raw.availableCount)),
  };
  if (
    typeof raw.totalEarnedCount === "number" &&
    Number.isFinite(raw.totalEarnedCount)
  ) {
    out.total_earned_count = Math.max(0, Math.floor(raw.totalEarnedCount));
  }
  const nextExpiry = parseTimestampMs(raw.nextExpiresAt);
  if (nextExpiry !== null) {
    out.next_expires_at_ms = nextExpiry;
  }
  return out;
}

function parseCreditsBalance(credits) {
  if (!credits || typeof credits !== "object") return null;
  const rawBal = credits.balance;
  if (typeof rawBal === "number" && Number.isFinite(rawBal)) {
    return rawBal;
  }
  if (typeof rawBal === "string" && rawBal.trim()) {
    const parsed = Number(rawBal.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

/**
 * Determine whether a Codex RPC error/payload indicates API-key authentication without ChatGPT limits.
 */
export function isCodexApiKeyAuthError(message = "", stderr = "", result = null) {
  if (
    result &&
    typeof result === "object" &&
    result.account &&
    typeof result.account === "object"
  ) {
    const acctType = String(result.account.type || "").toLowerCase();
    if ((acctType === "apikey" || acctType === "api_key") && !result.rateLimits) {
      return true;
    }
  }
  const combined = `${message}\n${stderr}`;
  return (
    /CodexUsageApiKeyAuthError/i.test(combined) ||
    /api[_ -]?key.*(chatgpt|usage|not supported|requires)/i.test(combined) ||
    /requires a chatgpt account/i.test(combined) ||
    /non-?chatgpt/i.test(combined)
  );
}

/**
 * Map a `codex app-server` `account/rateLimits/read` JSON-RPC result into a normalized snapshot.
 */
export function mapCodexRateLimitsResult(result) {
  if (isCodexApiKeyAuthError("", "", result)) {
    throw new CodexUsageApiKeyAuthError();
  }

  const wrapper = result && typeof result === "object" ? result : {};
  const rateLimits =
    wrapper.rateLimits && typeof wrapper.rateLimits === "object"
      ? wrapper.rateLimits
      : wrapper.primary || wrapper.secondary || wrapper.individualLimit
        ? wrapper
        : null;

  const primary =
    rateLimits?.primary && typeof rateLimits.primary === "object"
      ? rateLimits.primary
      : null;
  const secondary =
    rateLimits?.secondary && typeof rateLimits.secondary === "object"
      ? rateLimits.secondary
      : null;

  let raw5h = null;
  let raw7d = null;
  for (const win of [primary, secondary]) {
    if (!win) continue;
    const kind = classifyCodexWindowDuration(win.windowDurationMins);
    if (kind === "w5" && !raw5h) raw5h = win;
    else if (kind === "w7" && !raw7d) raw7d = win;
  }
  if (!raw5h && primary && classifyCodexWindowDuration(primary.windowDurationMins) === null) {
    raw5h = primary;
  }
  if (!raw7d && secondary && classifyCodexWindowDuration(secondary.windowDurationMins) === null) {
    raw7d = secondary;
  }

  const w5 = mapCodexWindow(raw5h, CODEX_SESSION_WINDOW_MINS);
  const w7 = mapCodexWindow(raw7d, CODEX_WEEKLY_WINDOW_MINS);

  let w30 = null;
  if (
    !w5 &&
    !w7 &&
    typeof rateLimits?.individualLimit?.remainingPercent === "number" &&
    Number.isFinite(rateLimits.individualLimit.remainingPercent)
  ) {
    w30 = {
      rem_pct: clampPct(rateLimits.individualLimit.remainingPercent),
      reset_at_ms: parseTimestampMs(rateLimits.individualLimit.resetsAt),
      window_mins: 43200,
      inactive: 0,
    };
  }

  const planType =
    typeof rateLimits?.planType === "string" && rateLimits.planType.trim()
      ? rateLimits.planType.trim()
      : typeof wrapper.account?.planType === "string" &&
          wrapper.account.planType.trim()
        ? wrapper.account.planType.trim()
        : null;

  const resetCredits = parseResetCredits(wrapper.rateLimitResetCredits);
  const balanceAmount = parseCreditsBalance(rateLimits?.credits);
  const extra = {};
  if (planType) extra.plan_type = planType;
  if (resetCredits) extra.rate_limit_reset_credits = resetCredits;
  if (rateLimits?.credits && typeof rateLimits.credits.unlimited === "boolean") {
    extra.credits_unlimited = rateLimits.credits.unlimited;
  }

  return normalizeSnapshot({
    provider: "codex",
    pool_id: "codex:default",
    pool_label: planType ? `Codex (${planType})` : "Codex",
    account_label: planType,
    source_tier: "tier1_native",
    precision: "exact",
    w5,
    w7,
    w30,
    balance_amount: balanceAmount,
    balance_currency: balanceAmount !== null ? "USD" : null,
    raw_status: "ok",
    error_message: null,
    extra: Object.keys(extra).length > 0 ? extra : null,
  });
}

function buildTelemetryDowngradeResult({ nowMs, previousFailures, message }) {
  const retryAtMs =
    nowMs +
    computeExponentialBackoffMs(previousFailures, {
      baseMs: 15 * 60_000,
    });
  const safeMsg = sanitizeErrorMessage(
    message || "API key authentication requires ChatGPT plan; telemetry only"
  );
  return {
    provider: "codex",
    status: "unavailable",
    error: safeMsg,
    retryAtMs,
    retryReason: "api_key_auth",
    snapshots: [
      normalizeSnapshot({
        provider: "codex",
        pool_id: "codex:default",
        pool_label: "Codex",
        account_label: "api_key",
        source_tier: "tier2_telemetry",
        precision: "telemetry_only",
        w5: null,
        w7: null,
        w30: null,
        raw_status: "unavailable",
        error_message: safeMsg,
      }),
    ],
  };
}

function buildFailureResult({ status, message, nowMs }) {
  const safeMsg = sanitizeErrorMessage(message);
  return {
    provider: "codex",
    status,
    error: safeMsg,
    retryAtMs: 0,
    retryReason: null,
    snapshots: [
      normalizeSnapshot({
        provider: "codex",
        pool_id: "codex:default",
        pool_label: "Codex",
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
 * Collect Codex rate limits via `codex app-server` stdio JSON-RPC 2.0 handshake.
 */
export async function collectCodexRpc({
  env = process.env,
  command = "codex",
  args = ["app-server"],
  spawnFn = spawn,
  initTimeoutMs = CODEX_INIT_TIMEOUT_MS,
  rpcTimeoutMs = CODEX_RPC_TIMEOUT_MS,
  maxStdoutBytes = CODEX_RPC_MAX_STDOUT_BYTES,
  maxStderrBytes = CODEX_RPC_MAX_STDERR_BYTES,
  killGraceMs = 500,
  now = Date.now,
  previousFailures = 0,
} = {}) {
  const nowMs = now();
  let child;
  try {
    child = spawnFn(command, args, {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (err) {
    const isMissing = err?.code === "ENOENT";
    return buildFailureResult({
      status: isMissing ? "unavailable" : "error",
      message: isMissing ? "codex CLI not found in PATH" : err.message,
      nowMs,
    });
  }

  return await new Promise((resolve) => {
    let buffer = "";
    let stderr = "";
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let phase = "init"; // strict one-way: "init" -> "rate_limits" -> "done"
    let settled = false;
    let timer = null;
    let rpcId = 0;
    let initId = null;
    let rateLimitsId = null;

    const clearTimer = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    };

    const noopStreamError = () => {};

    const cleanup = ({ destroyStreams = false } = {}) => {
      clearTimer();
      child.stdin?.off("error", onStreamError);
      child.stdout?.off("data", onStdout);
      child.stderr?.off("data", onStderr);
      child.off("error", onChildError);
      child.off("close", onClose);
      if (destroyStreams) {
        for (const stream of [child.stdin, child.stdout, child.stderr]) {
          if (!stream) continue;
          stream.on?.("error", noopStreamError);
          stream.destroy?.();
        }
      }
    };

    const finish = (outcome, { kill = false } = {}) => {
      if (settled) return;
      settled = true;
      phase = "done";
      cleanup({ destroyStreams: kill });
      if (kill) {
        void terminateChildProcess(child, killGraceMs).then(
          () => resolve(outcome),
          () => resolve(outcome)
        );
        return;
      }
      resolve(outcome);
    };

    const armTimer = (ms, label) => {
      clearTimer();
      timer = setTimeout(() => {
        finish(
          buildFailureResult({
            status: "error",
            message: `Codex app-server ${label} timed out after ${ms}ms`,
            nowMs: now(),
          }),
          { kill: true }
        );
      }, ms);
      timer.unref?.();
    };

    const sendJson = (payload) => {
      child.stdin.write(`${JSON.stringify(payload)}\n`);
    };

    const onStreamError = (err) => {
      if (settled) return;
      finish(
        buildFailureResult({
          status: "error",
          message: `Codex RPC stdin error: ${err.message}`,
          nowMs: now(),
        }),
        { kill: true }
      );
    };

    const onChildError = (err) => {
      const isMissing = err?.code === "ENOENT";
      finish(
        buildFailureResult({
          status: isMissing ? "unavailable" : "error",
          message: isMissing ? "codex CLI not found in PATH" : err.message,
          nowMs: now(),
        }),
        { kill: !isMissing }
      );
    };

    const onStderr = (chunk) => {
      if (settled || stderrBytes >= maxStderrBytes) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const remaining = maxStderrBytes - stderrBytes;
      const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
      stderr += slice.toString("utf8");
      stderrBytes += slice.length;
    };

    const onClose = (code, signal) => {
      if (settled) return;
      if (isCodexApiKeyAuthError("", stderr)) {
        finish(
          buildTelemetryDowngradeResult({
            nowMs: now(),
            previousFailures,
            message: "API key authentication requires a ChatGPT account; using telemetry_only",
          })
        );
        return;
      }
      const reason =
        code !== null ? `exit code ${code}` : signal ? `signal ${signal}` : "closed";
      finish(
        buildFailureResult({
          status: "error",
          message: stderr.trim()
            ? `Codex app-server exited (${reason}): ${stderr.trim()}`
            : `Codex app-server exited (${reason})`,
          nowMs: now(),
        })
      );
    };

    const onStdout = (chunk) => {
      if (settled || phase === "done") return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      stdoutBytes += buf.length;
      if (stdoutBytes > maxStdoutBytes) {
        buffer = "";
        finish(
          buildFailureResult({
            status: "error",
            message: `Codex app-server stdout exceeded ${maxStdoutBytes} byte cap`,
            nowMs: now(),
          }),
          { kill: true }
        );
        return;
      }

      buffer += buf.toString("utf8");
      let idx;
      while ((idx = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;

        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (!msg || typeof msg !== "object" || msg.id === undefined || msg.id === null) {
          continue;
        }

        if (phase === "init") {
          if (msg.id !== initId) {
            continue;
          }
          if (msg.error) {
            const errText = msg.error.message || JSON.stringify(msg.error);
            if (isCodexApiKeyAuthError(errText, stderr)) {
              finish(
                buildTelemetryDowngradeResult({
                  nowMs: now(),
                  previousFailures,
                  message: errText,
                }),
                { kill: true }
              );
            } else {
              finish(
                buildFailureResult({
                  status: "error",
                  message: errText,
                  nowMs: now(),
                }),
                { kill: true }
              );
            }
            return;
          }

          phase = "rate_limits";
          armTimer(rpcTimeoutMs, "rateLimits/read");
          try {
            sendJson({ jsonrpc: "2.0", method: "initialized", params: {} });
            rateLimitsId = ++rpcId;
            sendJson({
              jsonrpc: "2.0",
              id: rateLimitsId,
              method: "account/rateLimits/read",
              params: {},
            });
          } catch (err) {
            onStreamError(err);
          }
          continue;
        }

        if (phase === "rate_limits") {
          // Ignore duplicate initialize responses or unrelated IDs; never extend rpcTimeoutMs.
          if (rateLimitsId === null || msg.id !== rateLimitsId) {
            continue;
          }
          if (msg.error) {
            const errText = msg.error.message || JSON.stringify(msg.error);
            if (isCodexApiKeyAuthError(errText, stderr)) {
              finish(
                buildTelemetryDowngradeResult({
                  nowMs: now(),
                  previousFailures,
                  message: errText,
                }),
                { kill: true }
              );
            } else {
              const isAuthRequired =
                /account authentication required|not signed in|not logged in/i.test(
                  errText
                );
              finish(
                buildFailureResult({
                  status: isAuthRequired ? "unavailable" : "error",
                  message: errText,
                  nowMs: now(),
                }),
                { kill: true }
              );
            }
            return;
          }

          try {
            const snapshot = mapCodexRateLimitsResult(msg.result);
            finish(
              {
                provider: "codex",
                status: "ok",
                error: null,
                retryAtMs: 0,
                retryReason: null,
                snapshots: [snapshot],
              },
              { kill: true }
            );
          } catch (err) {
            if (err instanceof CodexUsageApiKeyAuthError) {
              finish(
                buildTelemetryDowngradeResult({
                  nowMs: now(),
                  previousFailures,
                  message: err.message,
                }),
                { kill: true }
              );
            } else {
              finish(
                buildFailureResult({
                  status: "error",
                  message: err.message,
                  nowMs: now(),
                }),
                { kill: true }
              );
            }
          }
          return;
        }
      }
    };

    child.stdin?.on("error", onStreamError);
    child.stdout?.on("data", onStdout);
    child.stderr?.on("data", onStderr);
    child.on("error", onChildError);
    child.on("close", onClose);

    armTimer(initTimeoutMs, "initialize");
    try {
      initId = ++rpcId;
      sendJson({
        jsonrpc: "2.0",
        id: initId,
        method: "initialize",
        params: { clientInfo: { name: "orca-quota", version: "1.0.0" } },
      });
    } catch (err) {
      onStreamError(err);
    }
  });
}

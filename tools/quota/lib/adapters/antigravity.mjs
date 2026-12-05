// Antigravity (`agy usage --json`) collector adapter with version guard and standby-window handling.

import { runBoundedCommand } from "../exec.mjs";
import {
  computeExponentialBackoffMs,
  isStandbyInactiveWindow,
  normalizeSnapshot,
  parseRetryAfterMs,
  parseTimestampMs,
  sanitizeErrorMessage,
} from "../normalize.mjs";

export const ANTIGRAVITY_MIN_VERSION = "1.1.11";
export const ANTIGRAVITY_VERSION_ARGS = Object.freeze(["--version"]);
// Never include --disable-slash-commands: that causes /usage to execute as a billed model prompt.
export const ANTIGRAVITY_USAGE_ARGS = Object.freeze(["usage", "--json"]);
export const ANTIGRAVITY_VERSION_TIMEOUT_MS = 5_000;
export const ANTIGRAVITY_USAGE_TIMEOUT_MS = 25_000;
export const ANTIGRAVITY_MAX_STDOUT_BYTES = 512 * 1024;

/**
 * Extract the first semantic version (x.y.z) from CLI version output.
 */
export function parseCliVersion(text) {
  if (!text) return null;
  const match = String(text).match(/\b(\d+\.\d+\.\d+)\b/);
  return match ? match[1] : null;
}

/**
 * Compare two dotted numeric version strings (returns -1, 0, or 1).
 */
export function compareSemver(a, b) {
  const pa = String(a).split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = String(b).split(".").map((n) => Number.parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const va = pa[i] ?? 0;
    const vb = pb[i] ?? 0;
    if (va < vb) return -1;
    if (va > vb) return 1;
  }
  return 0;
}

/**
 * Check whether detected `agy` version supports zero-cost `agy usage --json`.
 */
export function isSupportedAgyVersion(version) {
  return Boolean(version && compareSemver(version, ANTIGRAVITY_MIN_VERSION) >= 0);
}

function slugifyPool(name) {
  const slug = String(name || "default")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return slug || "default";
}

function derivePoolId(groupName, buckets) {
  const ids = buckets
    .map((b) => (typeof b?.id === "string" ? b.id.toLowerCase() : ""))
    .filter(Boolean);
  if (ids.some((id) => id.startsWith("gemini-")) || /gemini/i.test(groupName)) {
    return "antigravity:gemini";
  }
  if (
    ids.some((id) => id.startsWith("3p-")) ||
    /(claude|gpt)/i.test(groupName)
  ) {
    return "antigravity:claude_gpt";
  }
  return `antigravity:${slugifyPool(groupName)}`;
}

function didRunModelTurn(obj) {
  if (!obj || typeof obj !== "object") return false;
  if (typeof obj.num_turns === "number" && obj.num_turns > 0) return true;
  return typeof obj.conversation_id === "string" && obj.conversation_id.trim().length > 0;
}

function parseCandidateEnvelopes(stdout) {
  const envelopes = [];
  const raw = String(stdout ?? "");
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === "object") envelopes.push(obj);
    } catch {
      // Ignore partial or non-JSON log lines.
    }
  }
  if (envelopes.length === 0) {
    const trimmed = raw.trim();
    if (trimmed.startsWith("{")) {
      try {
        const obj = JSON.parse(trimmed);
        if (obj && typeof obj === "object") envelopes.push(obj);
      } catch {
        // Unparseable stdout.
      }
    }
  }
  return envelopes;
}

function pickMoreConstrainedWindow(current, candidate) {
  if (!current) return candidate;
  if (!candidate) return current;
  if (current.inactive && !candidate.inactive) return candidate;
  if (!current.inactive && candidate.inactive) return current;
  return candidate.rem_pct < current.rem_pct ? candidate : current;
}

/**
 * Parse `agy usage --json` stdout into normalized pool snapshots or error metadata.
 */
export function parseAntigravityEnvelope(stdout) {
  const envelopes = parseCandidateEnvelopes(stdout);
  let errorEnvelope = null;
  let sawModelTurn = false;

  for (const env of envelopes) {
    if (
      env.status === "SUCCESS" &&
      env.command?.name === "usage" &&
      Array.isArray(env.command?.data?.groups)
    ) {
      const snapshots = [];
      for (const group of env.command.data.groups) {
        if (!group || typeof group !== "object") continue;
        const groupName =
          typeof group.name === "string" && group.name.trim()
            ? group.name.trim()
            : null;
        if (!groupName) continue;
        const rawBuckets = Array.isArray(group.buckets) ? group.buckets : [];
        const enabledBuckets = rawBuckets.filter(
          (b) => b && typeof b === "object" && b.disabled !== true
        );
        if (enabledBuckets.length === 0) continue;

        let w5 = null;
        let w7 = null;
        for (const b of enabledBuckets) {
          const frac = b.remaining_fraction;
          if (typeof frac !== "number" || !Number.isFinite(frac)) continue;
          const winKind = typeof b.window === "string" ? b.window.trim().toLowerCase() : "";
          const resetMs = parseTimestampMs(b.reset_time);

          if (winKind === "5h") {
            const inactive = isStandbyInactiveWindow(frac, b.reset_time) ? 1 : 0;
            const win = inactive
              ? { rem_pct: 100, reset_at_ms: null, window_mins: 300, inactive: 1 }
              : {
                  rem_pct: frac * 100,
                  reset_at_ms: resetMs,
                  window_mins: 300,
                  inactive: 0,
                };
            w5 = pickMoreConstrainedWindow(w5, win);
          } else if (winKind === "weekly" || winKind === "7d") {
            const win = {
              rem_pct: frac * 100,
              reset_at_ms: resetMs,
              window_mins: 10080,
              inactive: 0,
            };
            w7 = pickMoreConstrainedWindow(w7, win);
          }
        }

        if (!w5 && !w7) continue;

        snapshots.push(
          normalizeSnapshot({
            provider: "antigravity",
            pool_id: derivePoolId(groupName, enabledBuckets),
            pool_label: groupName,
            account_label: null,
            source_tier: "tier1_native",
            precision: "exact",
            w5,
            w7,
            w30: null,
            raw_status: "ok",
            error_message: null,
          })
        );
      }

      return {
        ok: snapshots.length > 0,
        snapshots,
        error: snapshots.length === 0 ? "agy returned no enabled quota pools" : null,
        sawModelTurn: false,
      };
    }

    if (didRunModelTurn(env)) {
      sawModelTurn = true;
    }
    if (env.status === "ERROR" && typeof env.error === "string" && !errorEnvelope) {
      errorEnvelope = env.error;
    }
  }

  return {
    ok: false,
    snapshots: [],
    error: errorEnvelope,
    sawModelTurn,
  };
}

function buildFallbackResult({
  status,
  errorMessage,
  nowMs,
  previousFailures = 0,
  retryAfterMs = null,
  retryReason = null,
}) {
  const safeMsg = sanitizeErrorMessage(errorMessage);
  const retryAtMs = retryReason
    ? nowMs +
      computeExponentialBackoffMs(previousFailures, {
        baseMs: 60_000,
        retryAfterMs,
      })
    : 0;

  return {
    provider: "antigravity",
    status,
    error: safeMsg,
    retryAtMs,
    retryReason,
    snapshots: [
      normalizeSnapshot({
        provider: "antigravity",
        pool_id: "antigravity:default",
        pool_label: "Antigravity",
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
 * Collect Antigravity quota pools via `agy usage --json`.
 */
export async function collectAntigravity({
  env = process.env,
  command = "agy",
  runCommand = runBoundedCommand,
  now = Date.now,
  versionTimeoutMs = ANTIGRAVITY_VERSION_TIMEOUT_MS,
  timeoutMs = ANTIGRAVITY_USAGE_TIMEOUT_MS,
  maxStdoutBytes = ANTIGRAVITY_MAX_STDOUT_BYTES,
  previousFailures = 0,
} = {}) {
  if (ANTIGRAVITY_USAGE_ARGS.includes("--disable-slash-commands")) {
    throw new Error("Refusing --disable-slash-commands on agy usage invocation");
  }

  const nowMs = now();
  const childEnv = {
    ...env,
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
  };

  const versionRes = await runCommand(command, [...ANTIGRAVITY_VERSION_ARGS], {
    env: childEnv,
    timeoutMs: versionTimeoutMs,
    maxStdoutBytes: 64 * 1024,
  });

  if (versionRes.spawnError) {
    const isMissing = versionRes.spawnError.code === "ENOENT";
    return buildFallbackResult({
      status: isMissing ? "unavailable" : "error",
      errorMessage: isMissing
        ? "agy CLI not found in PATH"
        : `agy --version failed: ${versionRes.spawnError.message}`,
      nowMs,
      previousFailures,
    });
  }

  if (versionRes.timedOut) {
    return buildFallbackResult({
      status: "error",
      errorMessage: "agy --version timed out",
      nowMs,
      previousFailures,
    });
  }

  const versionText = `${versionRes.stdout}\n${versionRes.stderr}`;
  const version = parseCliVersion(versionText);
  if (!isSupportedAgyVersion(version)) {
    return buildFallbackResult({
      status: "unavailable",
      errorMessage: version
        ? `agy ${version} is older than required ${ANTIGRAVITY_MIN_VERSION}`
        : `Could not detect agy version (requires >= ${ANTIGRAVITY_MIN_VERSION})`,
      nowMs,
      previousFailures,
    });
  }

  const usageRes = await runCommand(command, [...ANTIGRAVITY_USAGE_ARGS], {
    env: childEnv,
    timeoutMs,
    maxStdoutBytes,
  });

  if (usageRes.spawnError) {
    return buildFallbackResult({
      status: "error",
      errorMessage: `agy usage failed: ${usageRes.spawnError.message}`,
      nowMs,
      previousFailures,
    });
  }

  if (usageRes.stdoutOverflow) {
    return buildFallbackResult({
      status: "error",
      errorMessage: `agy usage stdout exceeded ${ANTIGRAVITY_MAX_STDOUT_BYTES} byte cap`,
      nowMs,
      previousFailures,
    });
  }

  if (usageRes.timedOut) {
    return buildFallbackResult({
      status: "error",
      errorMessage: `agy usage timed out after ${timeoutMs}ms`,
      nowMs,
      previousFailures,
    });
  }

  const parsed = parseAntigravityEnvelope(usageRes.stdout);
  if (parsed.ok) {
    return {
      provider: "antigravity",
      status: "ok",
      error: null,
      retryAtMs: 0,
      retryReason: null,
      snapshots: parsed.snapshots,
    };
  }

  if (parsed.sawModelTurn) {
    return buildFallbackResult({
      status: "error",
      errorMessage: "agy executed a billed model turn instead of /usage",
      nowMs,
      previousFailures,
      retryReason: "model_turn_guard",
    });
  }

  const combinedDiag = `${parsed.error || ""}\n${usageRes.stderr || ""}\n${usageRes.stdout || ""}`;
  if (/\b429\b|rate[- ]?limit/i.test(combinedDiag)) {
    const retryMatch = combinedDiag.match(/retry[-_ ]after\s*[:=]\s*([^\r\n,;]+)/i);
    const retryAfterMs = parseRetryAfterMs(retryMatch?.[1], nowMs);
    return buildFallbackResult({
      status: "rate_limited",
      errorMessage: parsed.error || usageRes.stderr || "agy usage rate-limited (429)",
      nowMs,
      previousFailures,
      retryAfterMs,
      retryReason: "rate_limited",
    });
  }

  const status =
    /sign[- ]?in|not logged|unauthenticated|missing credentials|no quota/i.test(
      combinedDiag
    )
      ? "unavailable"
      : "error";

  return buildFallbackResult({
    status,
    errorMessage:
      parsed.error ||
      usageRes.stderr ||
      `agy usage exited with code ${usageRes.code ?? "unknown"}`,
    nowMs,
    previousFailures,
  });
}

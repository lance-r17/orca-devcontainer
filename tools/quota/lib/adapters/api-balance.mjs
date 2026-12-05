// Opt-in prepaid API balance adapters (DeepSeek & OpenRouter) projected onto a 30d budget cap.

import {
  clampPct,
  computeExponentialBackoffMs,
  normalizeSnapshot,
  parseRetryAfterMs,
  sanitizeErrorMessage,
} from "../normalize.mjs";
import {
  getMonthlySpendUsd,
  resolveEffectiveMonthlyCapUsd,
} from "../store.mjs";

export const DEEPSEEK_BALANCE_URL = "https://api.deepseek.com/user/balance";
export const OPENROUTER_CREDITS_URL = "https://openrouter.ai/api/v1/credits";
export const DEFAULT_MONTHLY_BUDGET_USD = 30;
export const API_BALANCE_TIMEOUT_MS = 15_000;
export const API_BALANCE_MAX_BYTES = 32 * 1024;

const PROVIDER_SPECS = Object.freeze({
  deepseek: {
    envKey: "DEEPSEEK_API_KEY",
    url: DEEPSEEK_BALANCE_URL,
    poolId: "deepseek:api",
    poolLabel: "DeepSeek API",
  },
  openrouter: {
    envKey: "OPENROUTER_API_KEY",
    url: OPENROUTER_CREDITS_URL,
    poolId: "openrouter:api",
    poolLabel: "OpenRouter API",
  },
});

function nextUtcMonthResetMs(nowMs) {
  const d = new Date(nowMs);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1, 0, 0, 0, 0);
}

/**
 * Project a prepaid balance and monthly local telemetry spend into a normalized 30d window.
 */
export function projectMonthlyCapWindow({
  balanceAmount,
  balanceCurrency = "USD",
  monthlyCapUsd = DEFAULT_MONTHLY_BUDGET_USD,
  monthlySpendUsd = 0,
  nowMs = Date.now(),
}) {
  const cap =
    typeof monthlyCapUsd === "number" &&
    Number.isFinite(monthlyCapUsd) &&
    monthlyCapUsd > 0
      ? monthlyCapUsd
      : DEFAULT_MONTHLY_BUDGET_USD;
  const spend =
    typeof monthlySpendUsd === "number" &&
    Number.isFinite(monthlySpendUsd) &&
    monthlySpendUsd > 0
      ? monthlySpendUsd
      : 0;
  const balance =
    typeof balanceAmount === "number" && Number.isFinite(balanceAmount)
      ? Math.max(0, balanceAmount)
      : 0;

  const budgetRemaining = Math.max(0, cap - spend);
  const currency = String(balanceCurrency || "USD").toUpperCase();
  const effectiveRemaining =
    currency === "USD"
      ? Math.min(balance, budgetRemaining)
      : balance <= 0
        ? 0
        : budgetRemaining;

  const remPct = clampPct((effectiveRemaining / cap) * 100);
  return {
    rem_pct: remPct,
    reset_at_ms: nextUtcMonthResetMs(nowMs),
    window_mins: 43200,
    inactive: 0,
    monthly_cap_usd: cap,
    monthly_spend_usd: Math.round(spend * 10000) / 10000,
  };
}

async function readBoundedJson(response, maxBytes = API_BALANCE_MAX_BYTES) {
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

function parseDeepSeekBalance(payload) {
  if (!payload || typeof payload !== "object" || !Array.isArray(payload.balance_infos)) {
    return null;
  }
  const entries = [];
  for (const row of payload.balance_infos) {
    if (!row || typeof row !== "object") continue;
    const currency =
      typeof row.currency === "string" ? row.currency.trim().toUpperCase() : "";
    if (!/^[A-Z]{3}$/.test(currency)) continue;
    const total = Number(row.total_balance);
    if (!Number.isFinite(total)) continue;
    entries.push({ currency, total });
  }
  if (entries.length === 0) {
    if (payload.is_available === false) {
      return { balanceAmount: 0, balanceCurrency: "USD" };
    }
    return null;
  }
  const rank = (c) => (c === "USD" ? 0 : c === "CNY" ? 1 : 2);
  entries.sort((a, b) => rank(a.currency) - rank(b.currency) || a.currency.localeCompare(b.currency));
  return {
    balanceAmount: entries[0].total,
    balanceCurrency: entries[0].currency,
  };
}

function parseOpenRouterCredits(payload) {
  const data = payload?.data;
  if (!data || typeof data !== "object") return null;
  const totalCredits = Number(data.total_credits);
  const totalUsage = Number(data.total_usage);
  if (!Number.isFinite(totalCredits) || !Number.isFinite(totalUsage)) {
    return null;
  }
  return {
    balanceAmount: Math.max(0, totalCredits - totalUsage),
    balanceCurrency: "USD",
  };
}

function buildErrorResult({
  provider,
  spec,
  status,
  message,
  nowMs,
  previousFailures = 0,
  cooldown = false,
  retryAfterMs = null,
  retryReason = null,
  apiKey = "",
}) {
  let cleanMsg = String(message || "");
  if (apiKey) {
    cleanMsg = cleanMsg.split(apiKey).join("[REDACTED]");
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
        baseMs: 60_000,
        retryAfterMs,
      });
  } else if (hasRetryAfter) {
    retryAtMs = nowMs + Math.ceil(retryAfterMs);
    effectiveRetryReason = retryReason || "retry_after";
  }

  return {
    provider,
    skipped: false,
    status,
    error: safeMsg,
    retryAtMs,
    retryReason: retryAtMs > 0 ? effectiveRetryReason : null,
    snapshots: [
      normalizeSnapshot({
        provider,
        pool_id: spec.poolId,
        pool_label: spec.poolLabel,
        account_label: null,
        source_tier: "manual_budget",
        precision: "estimated",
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
 * Collect prepaid balance for a single opt-in API provider (`deepseek` or `openrouter`).
 */
export async function collectApiBalanceProvider(
  provider,
  {
    env = process.env,
    config = null,
    db = null,
    fetchFn = globalThis.fetch,
    now = Date.now,
    timeoutMs = API_BALANCE_TIMEOUT_MS,
    previousFailures = 0,
  } = {}
) {
  const spec = PROVIDER_SPECS[provider];
  if (!spec) {
    throw new Error(`Unsupported api-balance provider: ${provider}`);
  }

  const rawKey = env[spec.envKey];
  const apiKey = typeof rawKey === "string" ? rawKey.trim() : "";
  if (!apiKey) {
    return {
      provider,
      skipped: true,
      status: "skipped",
      error: null,
      retryAtMs: 0,
      retryReason: null,
      snapshots: [],
    };
  }

  let response;
  const timeoutSig = AbortSignal.timeout(timeoutMs);
  try {
    response = await fetchFn(spec.url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: "application/json",
      },
      redirect: "error",
      signal: timeoutSig,
    });
  } catch (err) {
    const completedAtMs = now();
    const isTimeout = err?.name === "TimeoutError" || timeoutSig.aborted;
    return buildErrorResult({
      provider,
      spec,
      status: "error",
      message: isTimeout
        ? `${spec.poolLabel} balance request timed out`
        : `${spec.poolLabel} balance request failed: ${err?.message || "network error"}`,
      nowMs: completedAtMs,
      previousFailures,
      apiKey,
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
      return buildErrorResult({
        provider,
        spec,
        status: "unavailable",
        message: `${spec.poolLabel} rejected API key (HTTP ${response.status})`,
        nowMs: completedAtMs,
        previousFailures,
        cooldown: true,
        retryAfterMs,
        retryReason: `http_${response.status}`,
        apiKey,
      });
    }
    if (response.status === 429) {
      return buildErrorResult({
        provider,
        spec,
        status: "rate_limited",
        message: `${spec.poolLabel} balance request rate-limited (HTTP 429)`,
        nowMs: completedAtMs,
        previousFailures,
        cooldown: true,
        retryAfterMs,
        retryReason: "http_429",
        apiKey,
      });
    }
    return buildErrorResult({
      provider,
      spec,
      status: "error",
      message: `${spec.poolLabel} balance endpoint returned HTTP ${response.status}`,
      nowMs: completedAtMs,
      previousFailures,
      retryAfterMs,
      retryReason: hasRetryAfter ? `http_${response.status}_retry_after` : null,
      apiKey,
    });
  }

  let payload;
  try {
    payload = await readBoundedJson(response);
  } catch (err) {
    return buildErrorResult({
      provider,
      spec,
      status: "error",
      message: `${spec.poolLabel} balance parse error: ${err.message}`,
      nowMs: completedAtMs,
      previousFailures,
      apiKey,
    });
  }

  const parsed =
    provider === "deepseek"
      ? parseDeepSeekBalance(payload)
      : parseOpenRouterCredits(payload);

  if (!parsed) {
    return buildErrorResult({
      provider,
      spec,
      status: "error",
      message: `${spec.poolLabel} returned an unexpected balance schema`,
      nowMs: completedAtMs,
      previousFailures,
      apiKey,
    });
  }

  const monthlyCapUsd = resolveEffectiveMonthlyCapUsd(
    config,
    provider,
    DEFAULT_MONTHLY_BUDGET_USD
  );
  const monthlySpendUsd = db ? getMonthlySpendUsd(db, provider, completedAtMs) : 0;
  const projection = projectMonthlyCapWindow({
    balanceAmount: parsed.balanceAmount,
    balanceCurrency: parsed.balanceCurrency,
    monthlyCapUsd,
    monthlySpendUsd,
    nowMs: completedAtMs,
  });

  const snapshot = normalizeSnapshot({
    provider,
    pool_id: spec.poolId,
    pool_label: spec.poolLabel,
    account_label: null,
    source_tier: "manual_budget",
    precision: "estimated",
    w5: null,
    w7: null,
    w30: {
      rem_pct: projection.rem_pct,
      reset_at_ms: projection.reset_at_ms,
      window_mins: projection.window_mins,
      inactive: 0,
    },
    balance_amount: parsed.balanceAmount,
    balance_currency: parsed.balanceCurrency,
    raw_status: "ok",
    error_message: null,
    extra: {
      monthly_cap_usd: projection.monthly_cap_usd,
      monthly_spend_usd: projection.monthly_spend_usd,
    },
  });

  return {
    provider,
    skipped: false,
    status: "ok",
    error: null,
    retryAtMs: 0,
    retryReason: null,
    snapshots: [snapshot],
  };
}

/**
 * Collect both opt-in API balance providers (`deepseek`, `openrouter`).
 */
export async function collectApiBalance(options = {}) {
  const results = await Promise.all([
    collectApiBalanceProvider("deepseek", options),
    collectApiBalanceProvider("openrouter", options),
  ]);
  return results;
}

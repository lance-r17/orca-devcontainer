// Phase 2 task tier calibration (P75 shrinkage), Two-Gate pre-flight router,
// 3-level degradation, run lifecycle recording, and history aggregation.

import { projectMonthlyCapWindow } from "./adapters/api-balance.mjs";
import { ALL_PROVIDERS, collectQuota } from "./cache.mjs";
import { WINDOW_MINUTES, parseTimestampMs } from "./normalize.mjs";
import {
  clearPoolLatch,
  computeEffectiveLatchResetMs,
  defaultQuotaConfig,
  defaultQuotaStateDir,
  formatLatchStaticReason,
  getCalibrationSamples,
  getLatestSnapshots,
  getMonthlySpendUsd,
  getTaskRun,
  insertTaskRunStart,
  isValidLatchPoolId,
  listActivePoolLatches,
  listTaskRunsSince,
  listTelemetrySince,
  normalizeLatchWindowKind,
  readQuotaConfig,
  resolveEffectiveMonthlyCapUsd,
  updateTaskRunFinish,
  upsertPoolLatch,
  upsertPoolSuccessActivity,
  withQuotaStore,
} from "./store.mjs";

export const VALID_TASK_SIZES = Object.freeze(["S", "M", "L", "XL"]);
export const VALID_TASK_ROLES = Object.freeze([
  "coding",
  "reasoning",
  "audit",
  "design",
  "fast",
]);
export const VALID_RUN_OUTCOMES = Object.freeze([
  "success",
  "usage_limited",
  "failed",
]);
export const VALID_HISTORY_GROUPS = Object.freeze(["model", "task_size", "day"]);

export const COLD_START_PRIORS = Object.freeze({
  S: Object.freeze({ w5: 2.0, w7: 0.5, w30: 1.0 }),
  M: Object.freeze({ w5: 8.0, w7: 2.0, w30: 3.5 }),
  L: Object.freeze({ w5: 20.0, w7: 6.0, w30: 9.5 }),
  XL: Object.freeze({ w5: 40.0, w7: 12.0, w30: 18.0 }),
});

export const SHRINKAGE_K = 5;
export const CALIBRATION_LOOKBACK_DAYS = 30;
export const CALIBRATION_MAX_SAMPLES = 30;
export const NEAR_RESET_EXEMPTION_MS = 15 * 60 * 1000;
export const INACTIVE_5H_DEFAULT_PRESSURE = 0.15;

export const POOL_PROFILES = Object.freeze({
  "codex:default": Object.freeze({
    capabilities: Object.freeze({
      coding: 0.95,
      reasoning: 0.9,
      audit: 0.9,
      design: 0.8,
      fast: 0.55,
    }),
    isFrontier7d: true,
    isOverflowApi: false,
    defaultModel: "gpt-5.3-codex",
    downgradeModel: "gpt-5.1-codex-mini",
    defaultEffort: "high",
    downgradeEffort: "low",
    downgradeFactor: 0.55,
  }),
  "antigravity:claude_gpt": Object.freeze({
    capabilities: Object.freeze({
      coding: 0.92,
      reasoning: 0.95,
      audit: 0.95,
      design: 0.95,
      fast: 0.45,
    }),
    isFrontier7d: true,
    isOverflowApi: false,
    defaultModel: "claude-opus-4-6",
    downgradeModel: "claude-sonnet-4-6",
    defaultEffort: "high",
    downgradeEffort: "low",
    downgradeFactor: 0.55,
  }),
  "antigravity:gemini": Object.freeze({
    capabilities: Object.freeze({
      coding: 0.85,
      reasoning: 0.85,
      audit: 0.82,
      design: 0.88,
      fast: 0.92,
    }),
    isFrontier7d: false,
    isOverflowApi: false,
    defaultModel: "gemini-2.5-pro",
    downgradeModel: "gemini-2.5-flash",
    defaultEffort: "medium",
    downgradeEffort: "low",
    downgradeFactor: 0.5,
  }),
  "copilot:premium": Object.freeze({
    capabilities: Object.freeze({
      coding: 0.82,
      reasoning: 0.78,
      audit: 0.8,
      design: 0.78,
      fast: 0.9,
    }),
    isFrontier7d: false,
    isOverflowApi: false,
    defaultModel: "copilot-premium",
    downgradeModel: "copilot-standard",
    defaultEffort: "medium",
    downgradeEffort: "low",
    downgradeFactor: 0.6,
  }),
  "claude:default": Object.freeze({
    capabilities: Object.freeze({
      coding: 0.92,
      reasoning: 0.95,
      audit: 0.95,
      design: 0.95,
      fast: 0.45,
    }),
    isFrontier7d: true,
    isOverflowApi: false,
    defaultModel: "claude-opus-4-6",
    downgradeModel: "claude-sonnet-4-6",
    defaultEffort: "high",
    downgradeEffort: "low",
    downgradeFactor: 0.55,
  }),
  "kimi:default": Object.freeze({
    capabilities: Object.freeze({
      coding: 0.9,
      reasoning: 0.91,
      audit: 0.92,
      design: 0.85,
      fast: 0.82,
    }),
    isFrontier7d: true,
    isOverflowApi: false,
    defaultModel: "kimi-for-coding",
    downgradeModel: "kimi-k2-turbo-preview",
    defaultEffort: "high",
    downgradeEffort: "low",
    downgradeFactor: 0.55,
  }),
  "deepseek:api": Object.freeze({
    capabilities: Object.freeze({
      coding: 0.82,
      reasoning: 0.85,
      audit: 0.78,
      design: 0.75,
      fast: 0.85,
    }),
    isFrontier7d: false,
    isOverflowApi: true,
    defaultModel: "deepseek-reasoner",
    downgradeModel: "deepseek-chat",
    defaultEffort: "medium",
    downgradeEffort: "low",
    downgradeFactor: 0.6,
  }),
  "openrouter:api": Object.freeze({
    capabilities: Object.freeze({
      coding: 0.84,
      reasoning: 0.86,
      audit: 0.84,
      design: 0.84,
      fast: 0.85,
    }),
    isFrontier7d: false,
    isOverflowApi: true,
    defaultModel: "openrouter/auto",
    downgradeModel: "openrouter/auto-fast",
    defaultEffort: "medium",
    downgradeEffort: "low",
    downgradeFactor: 0.6,
  }),
});

const PREFERRED_AGENT_ALIASES = Object.freeze({
  agy: ["antigravity"],
  antigravity: ["antigravity"],
  gemini: ["antigravity:gemini"],
  "claude-gpt": ["antigravity:claude_gpt"],
  claude_gpt: ["antigravity:claude_gpt"],
  codex: ["codex"],
  openai: ["codex"],
  copilot: ["copilot"],
  "github-copilot": ["copilot"],
  gh: ["copilot"],
  claude: ["claude"],
  kimi: ["kimi"],
  "kimi-coding": ["kimi"],
  moonshot: ["kimi"],
  deepseek: ["deepseek"],
  openrouter: ["openrouter"],
});

function usageError(message) {
  const err = new Error(message);
  err.isUsageError = true;
  return err;
}

function roundN(value, digits = 4) {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const scale = 10 ** digits;
  return Math.round(value * scale) / scale;
}

function clip(value, minVal, maxVal) {
  return Math.min(maxVal, Math.max(minVal, value));
}

function cleanLabel(value, label, { required = true, maxLen = 128 } = {}) {
  if (value === null || value === undefined) {
    if (required) throw usageError(`${label} is required`);
    return null;
  }
  if (typeof value !== "string") {
    throw usageError(`${label} must be a string`);
  }
  const trimmed = value.trim();
  if (!trimmed) {
    if (required) throw usageError(`${label} cannot be empty`);
    return null;
  }
  // oxlint-disable-next-line no-control-regex -- intentional ASCII control-char rejection
  if (/[\x00-\x1f\x7f]/.test(trimmed)) {
    throw usageError(`${label} contains invalid control characters`);
  }
  if (trimmed.length > maxLen) {
    throw usageError(`${label} exceeds ${maxLen} characters`);
  }
  return trimmed;
}

/**
 * Strictly validate task_size enum ("S" | "M" | "L" | "XL").
 */
export function validateTaskSize(value) {
  if (typeof value !== "string") {
    throw usageError(
      `Invalid task_size '${value}'. Expected one of: ${VALID_TASK_SIZES.join(", ")}`
    );
  }
  const trimmed = value.trim();
  if (!VALID_TASK_SIZES.includes(trimmed)) {
    throw usageError(
      `Invalid task_size '${value}'. Expected one of: ${VALID_TASK_SIZES.join(", ")}`
    );
  }
  return trimmed;
}

/**
 * Strictly validate task_role enum ("coding" | "reasoning" | "audit" | "design" | "fast").
 */
export function validateTaskRole(value) {
  if (typeof value !== "string") {
    throw usageError(
      `Invalid task_role '${value}'. Expected one of: ${VALID_TASK_ROLES.join(", ")}`
    );
  }
  const trimmed = value.trim();
  if (!VALID_TASK_ROLES.includes(trimmed)) {
    throw usageError(
      `Invalid task_role '${value}'. Expected one of: ${VALID_TASK_ROLES.join(", ")}`
    );
  }
  return trimmed;
}

/**
 * Strictly validate run outcome enum ("success" | "usage_limited" | "failed").
 */
export function validateRunOutcome(value) {
  if (typeof value !== "string") {
    throw usageError(
      `Invalid outcome '${value}'. Expected one of: ${VALID_RUN_OUTCOMES.join(", ")}`
    );
  }
  const trimmed = value.trim();
  if (!VALID_RUN_OUTCOMES.includes(trimmed)) {
    throw usageError(
      `Invalid outcome '${value}'. Expected one of: ${VALID_RUN_OUTCOMES.join(", ")}`
    );
  }
  return trimmed;
}

/**
 * Strictly validate history grouping enum ("model" | "task_size" | "day").
 */
export function validateHistoryGroup(value) {
  if (value === undefined || value === null || value === "") {
    return "model";
  }
  if (typeof value !== "string") {
    throw usageError(
      `Invalid group_by '${value}'. Expected one of: ${VALID_HISTORY_GROUPS.join(", ")}`
    );
  }
  const trimmed = value.trim();
  if (!VALID_HISTORY_GROUPS.includes(trimmed)) {
    throw usageError(
      `Invalid group_by '${value}'. Expected one of: ${VALID_HISTORY_GROUPS.join(", ")}`
    );
  }
  return trimmed;
}

/**
 * Compute linear-interpolated 75th percentile (P75) over finite non-negative deltas.
 */
export function computeP75(values) {
  if (!Array.isArray(values)) return null;
  const sorted = values
    .filter((v) => typeof v === "number" && Number.isFinite(v) && v >= 0)
    .sort((a, b) => a - b);
  const n = sorted.length;
  if (n === 0) return null;
  if (n === 1) return sorted[0];
  const pos = 0.75 * (n - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (pos - lo) * (sorted[hi] - sorted[lo]);
}

function getPoolProfile(pool) {
  const poolId = String(pool?.pool_id || "");
  if (POOL_PROFILES[poolId]) {
    return POOL_PROFILES[poolId];
  }
  const isOverflowApi =
    pool?.source_tier === "manual_budget" ||
    pool?.provider === "deepseek" ||
    pool?.provider === "openrouter";
  return {
    capabilities: {
      coding: 0.7,
      reasoning: 0.7,
      audit: 0.7,
      design: 0.7,
      fast: 0.7,
    },
    isFrontier7d: false,
    isOverflowApi,
    defaultModel: `${pool?.provider || "unknown"}-default`,
    downgradeModel: `${pool?.provider || "unknown"}-lite`,
    defaultEffort: "medium",
    downgradeEffort: "low",
    downgradeFactor: 0.55,
  };
}

/**
 * Check if a pool matches the caller's `--preferred-agent` hint.
 */
export function matchesPreferredAgent(pool, preferredAgent) {
  if (!preferredAgent || !pool) return false;
  const pref = String(preferredAgent).trim().toLowerCase();
  if (!pref) return false;
  const poolId = String(pool.pool_id || "").toLowerCase();
  const provider = String(pool.provider || "").toLowerCase();
  if (poolId === pref || provider === pref) {
    return true;
  }
  const aliases = PREFERRED_AGENT_ALIASES[pref];
  if (!aliases) return false;
  return aliases.includes(poolId) || aliases.includes(provider);
}

/**
 * Calibrate expected quota deltas using cold-start priors + k=5 empirical P75 shrinkage
 * over the last 30 days (up to 30 completed non-crossed runs per `(pool_id, task_size)`).
 */
export function calibratePoolTaskDelta(
  db,
  poolId,
  taskSize,
  nowMs = Date.now(),
  { k = SHRINKAGE_K } = {}
) {
  const size = validateTaskSize(taskSize);
  const priors = COLD_START_PRIORS[size];
  const cohort = db
    ? getCalibrationSamples(db, poolId, size, {
        nowMs,
        days: CALIBRATION_LOOKBACK_DAYS,
        limit: CALIBRATION_MAX_SAMPLES,
      })
    : [];

  const extractCohortDeltas = (field) => {
    const out = [];
    for (const row of cohort) {
      const val = row?.[field];
      if (typeof val === "number" && Number.isFinite(val) && val >= 0) {
        out.push(val);
      }
    }
    return out;
  };

  const deltas5 = extractCohortDeltas("delta_5h_pct");
  const deltas7 = extractCohortDeltas("delta_7d_pct");
  const deltas30 = extractCohortDeltas("delta_30d_pct");

  const blend = (priorVal, arr) => {
    const n = arr.length;
    if (n === 0) {
      return { p75: null, n: 0, est: priorVal };
    }
    const p75 = computeP75(arr);
    const est = (k * priorVal + n * p75) / (k + n);
    return { p75: roundN(p75, 4), n, est: roundN(est, 4) };
  };

  const b5 = blend(priors.w5, deltas5);
  const b7 = blend(priors.w7, deltas7);
  const b30 = blend(priors.w30, deltas30);

  return {
    pool_id: poolId,
    task_size: size,
    k,
    samples_total: cohort.length,
    priors: { ...priors },
    p75: { w5: b5.p75, w7: b7.p75, w30: b30.p75 },
    sample_counts: { w5: b5.n, w7: b7.n, w30: b30.n },
    est_delta: { w5: b5.est, w7: b7.est, w30: b30.est },
  };
}

/**
 * Evaluate Gate 1 (Hard Headroom Gate) + <=15m near-reset exemption.
 */
export function evaluateGate1(
  pool,
  estDelta,
  taskSize,
  nowMs = Date.now(),
  { allowNearReset = true, overrideW30RemPct = null } = {}
) {
  const size = validateTaskSize(taskSize);
  const mult5 = size === "S" || size === "M" ? 1.25 : 1.35;
  const required = {
    w5: pool?.w5 ? roundN(estDelta.w5 * mult5, 4) : null,
    w7: pool?.w7 ? roundN(estDelta.w7 * 1.25, 4) : null,
    w30: pool?.w30 ? roundN(estDelta.w30 * 1.15, 4) : null,
  };

  if (!pool || pool.raw_status !== "ok") {
    return {
      passed: false,
      borderline_near_reset: false,
      gate1_status: "unavailable",
      required,
      failing_windows: [],
      failure_reasons: [
        `pool status is '${pool?.raw_status || "unavailable"}'${pool?.error_message ? `: ${pool.error_message}` : ""}`,
      ],
    };
  }

  if (pool.exhaustion_latch?.active) {
    const latchWin = pool.exhaustion_latch.window_kind || "w30";
    return {
      passed: false,
      borderline_near_reset: false,
      gate1_status: "quota_latched",
      required,
      failing_windows: [latchWin],
      failure_reasons: [formatLatchStaticReason(pool.exhaustion_latch)],
      exhaustion_latch: pool.exhaustion_latch,
    };
  }

  const w30Rem =
    typeof overrideW30RemPct === "number" && Number.isFinite(overrideW30RemPct)
      ? overrideW30RemPct
      : pool.w30?.rem_pct ?? null;

  if (!pool.w5 && !pool.w7 && !pool.w30) {
    return {
      passed: false,
      borderline_near_reset: false,
      gate1_status: "no_windows",
      required,
      failing_windows: [],
      failure_reasons: ["pool exposes no active quota windows"],
    };
  }

  const failingWindows = [];
  const failureReasons = [];

  if (pool.w5 && pool.w5.rem_pct < required.w5) {
    failingWindows.push("w5");
    failureReasons.push(
      `5h remaining ${pool.w5.rem_pct}% < required ${required.w5}%`
    );
  }
  if (pool.w7 && pool.w7.rem_pct < required.w7) {
    failingWindows.push("w7");
    failureReasons.push(
      `7d remaining ${pool.w7.rem_pct}% < required ${required.w7}%`
    );
  }
  if (pool.w30 && w30Rem !== null && w30Rem < required.w30) {
    failingWindows.push("w30");
    failureReasons.push(
      `30d remaining ${roundN(w30Rem, 2)}% < required ${required.w30}%`
    );
  }

  if (failingWindows.length === 0) {
    return {
      passed: true,
      borderline_near_reset: false,
      gate1_status: "pass",
      required,
      failing_windows: [],
      failure_reasons: [],
    };
  }

  // Near-reset exemption: 5h misses narrowly while reset_5h_at_ms is within <=15m
  // and 7d (plus any active 30d) headroom passes cleanly.
  const only5hFailed = failingWindows.length === 1 && failingWindows[0] === "w5";
  const is5hActive = Boolean(pool.w5) && pool.win_5h_inactive !== 1 && pool.w5.inactive !== 1;
  const reset5hAtMs = pool.w5?.reset_at_ms ?? null;
  const timeTo5hResetMs =
    typeof reset5hAtMs === "number" && reset5hAtMs > nowMs
      ? reset5hAtMs - nowMs
      : null;
  const narrowlyMisses =
    is5hActive &&
    pool.w5.rem_pct > 0 &&
    pool.w5.rem_pct >= estDelta.w5 * 0.5;

  if (
    allowNearReset &&
    only5hFailed &&
    narrowlyMisses &&
    timeTo5hResetMs !== null &&
    timeTo5hResetMs <= NEAR_RESET_EXEMPTION_MS
  ) {
    return {
      passed: true,
      borderline_near_reset: true,
      gate1_status: "borderline_near_reset",
      required,
      failing_windows: [],
      failure_reasons: [],
    };
  }

  return {
    passed: false,
    borderline_near_reset: false,
    gate1_status: "fail",
    required,
    failing_windows: failingWindows,
    failure_reasons: failureReasons,
  };
}

function computeWindowPressure(win, defaultWindowMins, nowMs) {
  if (!win || typeof win.rem_pct !== "number") return null;
  const windowMs = (win.window_mins || defaultWindowMins) * 60_000;
  const timeFraction =
    typeof win.reset_at_ms === "number" && win.reset_at_ms > 0
      ? Math.max(0.05, Math.max(0, win.reset_at_ms - nowMs) / windowMs)
      : 1.0;
  const raw = ((win.rem_pct / 100) / timeFraction) - 0.8;
  return clip(raw, 0, 2) / 2;
}

/**
 * Compute Gate 2 Expiry-Aware Anti-Waste Urgency in [0, 1].
 */
export function computeWasteUrgency(pool, nowMs = Date.now()) {
  const is5hInactive = pool?.win_5h_inactive === 1 || pool?.w5?.inactive === 1;
  const pressure5h = is5hInactive
    ? INACTIVE_5H_DEFAULT_PRESSURE
    : pool?.w5
      ? computeWindowPressure(pool.w5, WINDOW_MINUTES.w5, nowMs)
      : null;

  const pressure7d = pool?.w7
    ? computeWindowPressure(pool.w7, WINDOW_MINUTES.w7, nowMs)
    : null;
  const pressure30d = pool?.w30
    ? computeWindowPressure(pool.w30, WINDOW_MINUTES.w30, nowMs)
    : null;

  const longPressures = [pressure7d, pressure30d].filter((v) => v !== null);
  const pressureLong = longPressures.length > 0 ? Math.max(...longPressures) : null;

  let wasteUrgency = 0;
  if (pressure5h !== null && pressureLong !== null) {
    wasteUrgency = 0.6 * pressure5h + 0.4 * pressureLong;
  } else if (pressure5h !== null) {
    wasteUrgency = pressure5h;
  } else if (pressureLong !== null) {
    wasteUrgency = pressureLong;
  }

  return {
    waste_urgency: roundN(clip(wasteUrgency, 0, 1), 4),
    pressure_5h: pressure5h === null ? null : roundN(pressure5h, 4),
    pressure_7d: pressure7d === null ? null : roundN(pressure7d, 4),
    pressure_30d: pressure30d === null ? null : roundN(pressure30d, 4),
  };
}

/**
 * Score a Gate-1 passing pool via Gate 2:
 * score = 0.45 * waste_urgency + 0.35 * capability_fit + 0.20 * headroom_margin
 */
export function scoreCandidate(
  pool,
  gate1,
  {
    taskSize,
    taskRole,
    preferredAgent = null,
    nowMs = Date.now(),
    overrideW30RemPct = null,
  }
) {
  const profile = getPoolProfile(pool);
  const urgency = computeWasteUrgency(pool, nowMs);
  const isPreferred = matchesPreferredAgent(pool, preferredAgent);

  let capabilityFit = profile.capabilities[taskRole] ?? 0.7;
  // Protect scarce 7d frontier pools from trivial S tasks unless explicitly preferred or 7d is urgent.
  if (
    profile.isFrontier7d &&
    taskSize === "S" &&
    !isPreferred &&
    (urgency.pressure_7d ?? 0) < 0.6
  ) {
    capabilityFit = Math.max(0, capabilityFit - 0.2);
  }
  capabilityFit = roundN(clip(capabilityFit, 0, 1), 4);

  const margins = [];
  if (pool.w5 && gate1.required.w5 !== null) {
    margins.push(clip((pool.w5.rem_pct - gate1.required.w5) / 50, 0, 1));
  }
  if (pool.w7 && gate1.required.w7 !== null) {
    margins.push(clip((pool.w7.rem_pct - gate1.required.w7) / 50, 0, 1));
  }
  if (pool.w30 && gate1.required.w30 !== null) {
    const rem30 =
      typeof overrideW30RemPct === "number" && Number.isFinite(overrideW30RemPct)
        ? overrideW30RemPct
        : pool.w30.rem_pct;
    margins.push(clip((rem30 - gate1.required.w30) / 50, 0, 1));
  }
  const headroomMargin =
    margins.length > 0 ? roundN(Math.min(...margins), 4) : 0;

  const score = roundN(
    0.45 * urgency.waste_urgency +
      0.35 * capabilityFit +
      0.2 * headroomMargin,
    4
  );

  return {
    score,
    waste_urgency: urgency.waste_urgency,
    pressure_5h: urgency.pressure_5h,
    pressure_7d: urgency.pressure_7d,
    pressure_30d: urgency.pressure_30d,
    capability_fit: capabilityFit,
    headroom_margin: headroomMargin,
    is_preferred: isPreferred,
  };
}

function sortScoredCandidates(list) {
  return [...list].sort(
    (a, b) =>
      b.score - a.score ||
      b.waste_urgency - a.waste_urgency ||
      b.capability_fit - a.capability_fit ||
      b.headroom_margin - a.headroom_margin ||
      a.pool_id.localeCompare(b.pool_id)
  );
}

function pickWinningCandidate(passingList, preferredAgent) {
  const sorted = sortScoredCandidates(passingList);
  if (sorted.length === 0) return { winner: null, preferredHonored: false, sorted };
  if (preferredAgent) {
    const preferredPassing = sorted.filter((c) => c.is_preferred);
    if (preferredPassing.length > 0) {
      return { winner: preferredPassing[0], preferredHonored: true, sorted };
    }
  }
  return { winner: sorted[0], preferredHonored: false, sorted };
}

function buildCandidateRecord({
  pool,
  calibration,
  estDelta,
  gate1,
  scored,
  degradeMode,
  modelId,
  effort,
  extra = {},
}) {
  return {
    provider: pool.provider,
    pool_id: pool.pool_id,
    pool_label: pool.pool_label,
    model: modelId,
    effort,
    degrade_mode: degradeMode,
    precision: pool.precision,
    source_tier: pool.source_tier,
    win_5h_inactive: pool.win_5h_inactive ?? 0,
    rem_pct: {
      w5: pool.w5?.rem_pct ?? null,
      w7: pool.w7?.rem_pct ?? null,
      w30: pool.w30?.rem_pct ?? null,
    },
    reset_at_ms: {
      w5: pool.w5?.reset_at_ms ?? null,
      w7: pool.w7?.reset_at_ms ?? null,
      w30: pool.w30?.reset_at_ms ?? null,
    },
    est_delta: estDelta,
    calibration_samples: calibration.samples_total,
    p75_delta: calibration.p75,
    required_pct: gate1.required,
    gate1_status: gate1.gate1_status,
    borderline_near_reset: gate1.borderline_near_reset,
    ...scored,
    ...extra,
  };
}

function resolveOverflowPolicy(pool, config, monthlySpendByProvider = {}) {
  const provider = String(pool?.provider || "").toLowerCase();
  const globalOptIn =
    config?.overflow_api?.enabled === true &&
    Array.isArray(config?.overflow_api?.providers) &&
    config.overflow_api.providers.includes(provider);
  const providerOptIn = config?.providers?.[provider]?.overflow_enabled === true;
  const optedIn = globalOptIn || providerOptIn;

  const monthlyCapUsd = resolveEffectiveMonthlyCapUsd(config, provider, 30);

  const monthlySpendUsd = Number(monthlySpendByProvider[provider] ?? 0);
  const capRemainingUsd = Math.max(0, monthlyCapUsd - monthlySpendUsd);
  const capRemainingPct = roundN((capRemainingUsd / monthlyCapUsd) * 100, 4);

  return {
    opted_in: optedIn,
    monthly_cap_usd: monthlyCapUsd,
    monthly_spend_usd: roundN(monthlySpendUsd, 4),
    cap_remaining_usd: roundN(capRemainingUsd, 4),
    cap_remaining_pct: capRemainingPct,
  };
}

function projectOverflowEffectiveRemPct(pool, policy, nowMs) {
  if (typeof pool?.balance_amount === "number" && Number.isFinite(pool.balance_amount)) {
    return projectMonthlyCapWindow({
      balanceAmount: pool.balance_amount,
      balanceCurrency: pool.balance_currency || "USD",
      monthlyCapUsd: policy.monthly_cap_usd,
      monthlySpendUsd: policy.monthly_spend_usd,
      nowMs,
    }).rem_pct;
  }
  if (pool?.w30 && typeof pool.w30.rem_pct === "number") {
    const snapCap = pool.extra?.monthly_cap_usd;
    if (typeof snapCap === "number" && snapCap !== policy.monthly_cap_usd) {
      return policy.cap_remaining_pct;
    }
    return Math.min(pool.w30.rem_pct, policy.cap_remaining_pct);
  }
  return null;
}

function collectPoolLatchResetTimes(pool, nowMs) {
  if (!pool?.exhaustion_latch?.active) {
    return { hasActiveLatch: false, maxResetMs: null, missingReset: false };
  }
  const list =
    Array.isArray(pool.exhaustion_latch.active_latches) &&
    pool.exhaustion_latch.active_latches.length > 0
      ? pool.exhaustion_latch.active_latches
      : [pool.exhaustion_latch];
  let maxResetMs = null;
  for (const l of list) {
    const effMs =
      typeof l?.effective_reset_at_ms === "number" &&
      Number.isFinite(l.effective_reset_at_ms) &&
      l.effective_reset_at_ms > 0
        ? Math.trunc(l.effective_reset_at_ms)
        : computeEffectiveLatchResetMs(l);
    if (typeof effMs !== "number" || effMs <= nowMs) {
      return { hasActiveLatch: true, maxResetMs: null, missingReset: true };
    }
    if (maxResetMs === null || effMs > maxResetMs) {
      maxResetMs = effMs;
    }
  }
  if (
    typeof pool.exhaustion_latch.max_effective_reset_at_ms === "number" &&
    Number.isFinite(pool.exhaustion_latch.max_effective_reset_at_ms) &&
    pool.exhaustion_latch.max_effective_reset_at_ms > nowMs
  ) {
    const m = Math.trunc(pool.exhaustion_latch.max_effective_reset_at_ms);
    if (maxResetMs === null || m > maxResetMs) {
      maxResetMs = m;
    }
  }
  return {
    hasActiveLatch: maxResetMs !== null,
    maxResetMs,
    missingReset: false,
  };
}

function computePoolSafeResetMs(
  pool,
  estDelta,
  size,
  nowMs,
  { collectorRetryAtMs = 0 } = {}
) {
  if (!pool || pool.raw_status !== "ok") return null;
  if (!pool.w5 && !pool.w7 && !pool.w30 && !pool.exhaustion_latch?.active) {
    return null;
  }

  const gate1 = evaluateGate1(pool, estDelta, size, nowMs, {
    allowNearReset: false,
  });

  // Impossible even after a full 100% reset if any required headroom exceeds 100%.
  for (const w of ["w5", "w7", "w30"]) {
    if (gate1.required[w] !== null && gate1.required[w] > 100) {
      return null;
    }
  }

  const effectiveRetryAtMs = Math.max(
    Number(pool?.retry_at_ms || 0),
    Number(collectorRetryAtMs || 0)
  );

  if (gate1.gate1_status === "quota_latched") {
    const blockingTimes = [];
    const activeLatches =
      Array.isArray(pool.exhaustion_latch?.active_latches) &&
      pool.exhaustion_latch.active_latches.length > 0
        ? pool.exhaustion_latch.active_latches
        : pool.exhaustion_latch
          ? [pool.exhaustion_latch]
          : [];
    for (const l of activeLatches) {
      const effMs =
        typeof l?.effective_reset_at_ms === "number" &&
        Number.isFinite(l.effective_reset_at_ms) &&
        l.effective_reset_at_ms > 0
          ? Math.trunc(l.effective_reset_at_ms)
          : computeEffectiveLatchResetMs(l);
      if (typeof effMs !== "number" || effMs <= nowMs) {
        return null;
      }
      blockingTimes.push(effMs);
    }

    const nativeWinMap = pool.exhaustion_latch?.native_windows;
    if (nativeWinMap && typeof nativeWinMap === "object") {
      for (const w of ["w5", "w7", "w30"]) {
        const nw = nativeWinMap[w];
        const reqW = gate1.required[w];
        if (
          nw &&
          typeof nw.rem_pct === "number" &&
          reqW !== null &&
          nw.rem_pct < reqW
        ) {
          const resetMs = nw.reset_at_ms ?? null;
          if (typeof resetMs === "number" && resetMs > nowMs) {
            blockingTimes.push(resetMs);
          } else {
            return null;
          }
        }
      }
    } else {
      const covered = new Set();
      for (const l of activeLatches) {
        if (l?.window_kind === "w30") {
          covered.add("w30");
          covered.add("w7");
          covered.add("w5");
        } else if (l?.window_kind === "w7") {
          covered.add("w7");
          covered.add("w5");
        } else if (l?.window_kind === "w5") {
          covered.add("w5");
        }
      }
      for (const w of ["w5", "w7", "w30"]) {
        const win = pool[w];
        const reqW = gate1.required[w];
        if (!win || typeof win.rem_pct !== "number" || reqW === null) continue;
        const independentlyFails =
          (win.rem_pct > 0 && win.rem_pct < reqW) ||
          (win.rem_pct === 0 && !covered.has(w));
        if (independentlyFails) {
          const resetMs = win.reset_at_ms ?? null;
          if (typeof resetMs === "number" && resetMs > nowMs) {
            blockingTimes.push(resetMs);
          } else {
            return null;
          }
        }
      }
    }

    if (effectiveRetryAtMs > nowMs) {
      blockingTimes.push(effectiveRetryAtMs);
    }
    return blockingTimes.length > 0 ? Math.max(...blockingTimes) : null;
  }

  if (gate1.failing_windows.length === 0) {
    return null;
  }

  const windowResetTimes = [];
  for (const w of gate1.failing_windows) {
    const resetMs = pool[w]?.reset_at_ms ?? null;
    if (typeof resetMs === "number" && resetMs > nowMs) {
      windowResetTimes.push(resetMs);
    } else {
      return null;
    }
  }
  if (effectiveRetryAtMs > nowMs) {
    windowResetTimes.push(effectiveRetryAtMs);
  }
  return windowResetTimes.length > 0 ? Math.max(...windowResetTimes) : null;
}

function computeNextSafeAt({
  subscriptionPools,
  overflowPools,
  calibrations,
  size,
  effectiveAllowDegrade,
  effectiveConfig,
  monthlySpendByProvider,
  collectors,
  db = null,
  nowMs,
}) {
  const safeCandidateTimes = [];

  for (const pool of subscriptionPools) {
    const profile = getPoolProfile(pool);
    const cal = calibrations.get(pool.pool_id);
    const collectorRetryAtMs = Number(collectors?.[pool.provider]?.retry_at_ms || 0);

    // Path A: full-effort subscription recovery
    const fullSafe = computePoolSafeResetMs(pool, cal.est_delta, size, nowMs, {
      collectorRetryAtMs,
    });
    if (fullSafe !== null) {
      safeCandidateTimes.push(fullSafe);
    }

    // Path B: eligible downgrade subscription recovery when allow_degrade is enabled
    if (effectiveAllowDegrade) {
      const factor = profile.downgradeFactor ?? 0.55;
      const reducedDelta = {
        w5: roundN(cal.est_delta.w5 * factor, 4),
        w7: roundN(cal.est_delta.w7 * factor, 4),
        w30: roundN(cal.est_delta.w30 * factor, 4),
      };
      const degradeSafe = computePoolSafeResetMs(pool, reducedDelta, size, nowMs, {
        collectorRetryAtMs,
      });
      if (degradeSafe !== null) {
        safeCandidateTimes.push(degradeSafe);
      }
    }
  }

  // Path C: eligible opt-in overflow_api monthly reset paths
  const optedInOverflowPools = [];
  for (const pool of overflowPools) {
    const policy = resolveOverflowPolicy(pool, effectiveConfig, monthlySpendByProvider);
    if (!policy.opted_in) continue;
    optedInOverflowPools.push(pool);
    if (pool.raw_status !== "ok") continue;

    if (typeof pool.balance_amount === "number" && Number.isFinite(pool.balance_amount) && pool.balance_amount <= 0) {
      continue;
    }

    const cal = calibrations.get(pool.pool_id);
    const required30d = roundN(cal.est_delta.w30 * 1.15, 4);
    const effectiveRetryAtMs = Math.max(
      Number(pool?.retry_at_ms || 0),
      Number(collectors?.[pool.provider]?.retry_at_ms || 0)
    );
    const overflowBlocking = [];

    if (pool.exhaustion_latch?.active) {
      const activeLatches =
        Array.isArray(pool.exhaustion_latch.active_latches) &&
        pool.exhaustion_latch.active_latches.length > 0
          ? pool.exhaustion_latch.active_latches
          : [pool.exhaustion_latch];
      let missingReset = false;
      for (const l of activeLatches) {
        const effMs =
          typeof l?.effective_reset_at_ms === "number" &&
          Number.isFinite(l.effective_reset_at_ms) &&
          l.effective_reset_at_ms > 0
            ? Math.trunc(l.effective_reset_at_ms)
            : computeEffectiveLatchResetMs(l);
        if (typeof effMs !== "number" || effMs <= nowMs) {
          missingReset = true;
          break;
        }
        overflowBlocking.push(effMs);
      }
      if (missingReset) continue;
    }

    const nativeW30 =
      pool.exhaustion_latch?.native_windows?.w30 !== undefined
        ? pool.exhaustion_latch.native_windows.w30
        : pool.w30;
    const nativeW30Fails =
      policy.cap_remaining_pct < required30d ||
      (typeof nativeW30?.rem_pct === "number" && nativeW30.rem_pct < required30d);

    if (!pool.exhaustion_latch?.active || nativeW30Fails) {
      const w30ResetMs = nativeW30?.reset_at_ms ?? pool.w30?.reset_at_ms ?? null;
      if (typeof w30ResetMs !== "number" || w30ResetMs <= nowMs) continue;
      overflowBlocking.push(w30ResetMs);
    }

    if (effectiveRetryAtMs > nowMs) {
      overflowBlocking.push(effectiveRetryAtMs);
    }
    const resetMs = overflowBlocking.length > 0 ? Math.max(...overflowBlocking) : null;
    if (typeof resetMs !== "number" || resetMs <= nowMs) continue;

    let postResetRemPct = 100;
    if (typeof pool.balance_amount === "number" && Number.isFinite(pool.balance_amount)) {
      postResetRemPct = projectMonthlyCapWindow({
        balanceAmount: pool.balance_amount,
        balanceCurrency: pool.balance_currency || "USD",
        monthlyCapUsd: policy.monthly_cap_usd,
        monthlySpendUsd: 0,
        nowMs: resetMs,
      }).rem_pct;
    }

    if (required30d <= 100 && postResetRemPct >= required30d) {
      safeCandidateTimes.push(resetMs);
    }
  }

  if (safeCandidateTimes.length > 0) {
    return Math.min(...safeCandidateTimes);
  }

  const computeRequiredWindows = (pool) => {
    const cal = calibrations.get(pool.pool_id);
    if (!cal) return { w5: null, w7: null, w30: null };
    const est = effectiveAllowDegrade
      ? (() => {
          const factor = getPoolProfile(pool).downgradeFactor ?? 0.55;
          return {
            w5: roundN(cal.est_delta.w5 * factor, 4),
            w7: roundN(cal.est_delta.w7 * factor, 4),
            w30: roundN(cal.est_delta.w30 * factor, 4),
          };
        })()
      : cal.est_delta;
    const mult5 = size === "S" || size === "M" ? 1.25 : 1.35;
    return {
      w5: roundN(est.w5 * mult5, 4),
      w7: roundN(est.w7 * 1.25, 4),
      w30: roundN(est.w30 * 1.15, 4),
    };
  };

  const retryTimes = [];
  const representedProviders = new Set();

  for (const p of [...subscriptionPools, ...optedInOverflowPools]) {
    representedProviders.add(p.provider);
    if (
      typeof p.balance_amount === "number" &&
      Number.isFinite(p.balance_amount) &&
      p.balance_amount <= 0
    ) {
      continue;
    }
    const effectiveRetryAtMs = Math.max(
      Number(p.retry_at_ms || 0),
      Number(collectors?.[p.provider]?.retry_at_ms || 0)
    );
    if (effectiveRetryAtMs <= nowMs) continue;

    const blockingTimes = [effectiveRetryAtMs];
    const latchInfo = collectPoolLatchResetTimes(p, nowMs);
    if (latchInfo.hasActiveLatch) {
      if (latchInfo.missingReset) continue;
      blockingTimes.push(latchInfo.maxResetMs);
    } else if (p.pool_id === "antigravity:default" && db) {
      const agyLatches = listActivePoolLatches(db, { provider: "antigravity" });
      const maxBySub = new Map();
      for (const l of agyLatches) {
        const eff = computeEffectiveLatchResetMs(l);
        if (typeof eff !== "number" || eff <= nowMs) continue;
        const cur = maxBySub.get(l.pool_id) ?? 0;
        if (eff > cur) maxBySub.set(l.pool_id, eff);
      }
      const gemMax = maxBySub.get("antigravity:gemini") ?? 0;
      const cgMax = maxBySub.get("antigravity:claude_gpt") ?? 0;
      if (gemMax > nowMs && cgMax > nowMs) {
        blockingTimes.push(Math.min(gemMax, cgMax));
      }
    }

    const req = computeRequiredWindows(p);
    const nativeWins = p.exhaustion_latch?.native_windows;
    for (const w of ["w5", "w7", "w30"]) {
      const win = nativeWins ? nativeWins[w] : p[w];
      const reqW = req[w];
      if (!win || typeof win.rem_pct !== "number" || reqW === null) continue;
      if (win.rem_pct < reqW) {
        const rMs = win.reset_at_ms ?? null;
        if (typeof rMs === "number" && rMs > nowMs) {
          blockingTimes.push(rMs);
        }
      }
    }

    retryTimes.push(Math.max(...blockingTimes));
  }

  for (const [prov, st] of Object.entries(collectors || {})) {
    if (representedProviders.has(prov)) continue;
    const normProv = String(prov || "").toLowerCase();
    if (normProv === "deepseek" || normProv === "openrouter") {
      const policy = resolveOverflowPolicy(
        { provider: normProv },
        effectiveConfig,
        monthlySpendByProvider
      );
      if (!policy.opted_in) continue;
    }
    const retryMs = Number(st?.retry_at_ms || 0);
    if (retryMs <= nowMs) continue;

    let candidateMs = retryMs;
    if (db) {
      const provLatches = listActivePoolLatches(db, { provider: normProv });
      if (normProv === "antigravity") {
        const maxByPool = new Map();
        for (const l of provLatches) {
          const eff = computeEffectiveLatchResetMs(l);
          if (typeof eff !== "number" || eff <= nowMs) continue;
          const cur = maxByPool.get(l.pool_id) ?? 0;
          if (eff > cur) maxByPool.set(l.pool_id, eff);
        }
        const defMax = maxByPool.get("antigravity:default") ?? 0;
        const gemMax = maxByPool.get("antigravity:gemini") ?? 0;
        const cgMax = maxByPool.get("antigravity:claude_gpt") ?? 0;
        if (defMax > candidateMs) candidateMs = defMax;
        if (gemMax > nowMs && cgMax > nowMs) {
          candidateMs = Math.max(candidateMs, Math.min(gemMax, cgMax));
        }
      } else {
        for (const l of provLatches) {
          const eff = computeEffectiveLatchResetMs(l);
          if (typeof eff === "number" && eff > candidateMs) {
            candidateMs = eff;
          }
        }
      }
    }
    retryTimes.push(candidateMs);
  }
  if (retryTimes.length > 0) {
    return Math.min(...retryTimes);
  }
  return null;
}

/**
 * Pure two-gate + 3-level degradation evaluation over collected pool snapshots.
 */
export function evaluateRecommendation({
  pools = [],
  collectors = {},
  db = null,
  config = null,
  task_size,
  task_role,
  preferred_agent = null,
  allow_degrade = undefined,
  caller = null,
  nowMs = Date.now(),
  monthlySpendByProvider = {},
} = {}) {
  const effectiveConfig = config || defaultQuotaConfig();
  const size = validateTaskSize(task_size);
  const role = validateTaskRole(task_role);
  const cleanCaller = cleanLabel(caller, "caller", { required: false, maxLen: 64 });
  const effectivePreferred = cleanLabel(
    preferred_agent ?? effectiveConfig?.preferred_agent ?? null,
    "preferred_agent",
    { required: false, maxLen: 64 }
  );
  const effectiveAllowDegrade =
    allow_degrade !== undefined && allow_degrade !== null
      ? Boolean(allow_degrade)
      : Boolean(effectiveConfig?.default_allow_degrade);

  const subscriptionPools = [];
  const overflowPools = [];
  for (const pool of pools) {
    const profile = getPoolProfile(pool);
    if (profile.isOverflowApi) overflowPools.push(pool);
    else subscriptionPools.push(pool);
  }

  const calibrations = new Map();
  for (const pool of pools) {
    calibrations.set(pool.pool_id, calibratePoolTaskDelta(db, pool.pool_id, size, nowMs));
  }

  // Level 0: Normal subscription pools (Gate 1 + Gate 2)
  const level0Passing = [];
  const level0Rejected = [];
  for (const pool of subscriptionPools) {
    const profile = getPoolProfile(pool);
    const cal = calibrations.get(pool.pool_id);
    const gate1 = evaluateGate1(pool, cal.est_delta, size, nowMs, {
      allowNearReset: true,
    });
    if (gate1.passed) {
      const scored = scoreCandidate(pool, gate1, {
        taskSize: size,
        taskRole: role,
        preferredAgent: effectivePreferred,
        nowMs,
      });
      level0Passing.push(
        buildCandidateRecord({
          pool,
          profile,
          calibration: cal,
          estDelta: cal.est_delta,
          gate1,
          scored,
          degradeMode: "none",
          modelId: profile.defaultModel,
          effort: profile.defaultEffort,
        })
      );
    } else {
      level0Rejected.push({
        provider: pool.provider,
        pool_id: pool.pool_id,
        pool_label: pool.pool_label,
        gate1_status: gate1.gate1_status,
        failing_windows: gate1.failing_windows,
        required_pct: gate1.required,
        reasons: gate1.failure_reasons,
        ...(gate1.exhaustion_latch
          ? { exhaustion_latch: gate1.exhaustion_latch }
          : {}),
      });
    }
  }

  if (level0Passing.length > 0) {
    const { winner, preferredHonored, sorted } = pickWinningCandidate(
      level0Passing,
      effectivePreferred
    );
    return {
      action: "proceed",
      degrade_level: 0,
      task_size: size,
      task_role: role,
      caller: cleanCaller,
      preferred_agent: effectivePreferred,
      preferred_agent_honored: preferredHonored,
      allow_degrade: effectiveAllowDegrade,
      borderline_near_reset: winner.borderline_near_reset,
      selected: winner,
      next_safe_at_ms: null,
      next_safe_at_iso: null,
      delay_minutes: 0,
      candidates: sorted,
      rejected: level0Rejected,
      evaluated_at_ms: Math.trunc(nowMs),
    };
  }

  // Level 1: Downgrade effort/sub-model within a qualified subscription pool
  if (effectiveAllowDegrade) {
    const downgradePassing = [];
    for (const pool of subscriptionPools) {
      const profile = getPoolProfile(pool);
      const cal = calibrations.get(pool.pool_id);
      const factor = profile.downgradeFactor ?? 0.55;
      const reducedDelta = {
        w5: roundN(cal.est_delta.w5 * factor, 4),
        w7: roundN(cal.est_delta.w7 * factor, 4),
        w30: roundN(cal.est_delta.w30 * factor, 4),
      };
      const gate1 = evaluateGate1(pool, reducedDelta, size, nowMs, {
        allowNearReset: true,
      });
      if (gate1.passed) {
        const scored = scoreCandidate(pool, gate1, {
          taskSize: size,
          taskRole: role,
          preferredAgent: effectivePreferred,
          nowMs,
        });
        downgradePassing.push(
          buildCandidateRecord({
            pool,
            profile,
            calibration: cal,
            estDelta: reducedDelta,
            gate1,
            scored,
            degradeMode: "downgrade",
            modelId: profile.downgradeModel,
            effort: profile.downgradeEffort,
            extra: {
              burn_reduction_pct: Math.round((1 - factor) * 100),
            },
          })
        );
      }
    }

    if (downgradePassing.length > 0) {
      const { winner, preferredHonored, sorted } = pickWinningCandidate(
        downgradePassing,
        effectivePreferred
      );
      return {
        action: "downgrade",
        degrade_level: 1,
        task_size: size,
        task_role: role,
        caller: cleanCaller,
        preferred_agent: effectivePreferred,
        preferred_agent_honored: preferredHonored,
        allow_degrade: effectiveAllowDegrade,
        borderline_near_reset: winner.borderline_near_reset,
        selected: winner,
        next_safe_at_ms: null,
        next_safe_at_iso: null,
        delay_minutes: 0,
        candidates: sorted,
        rejected: level0Rejected,
        evaluated_at_ms: Math.trunc(nowMs),
      };
    }
  }

  // Level 2: Opt-in overflow API pool under configured monthly USD budget cap
  const overflowPassing = [];
  const allRejected = [...level0Rejected];
  for (const pool of overflowPools) {
    const profile = getPoolProfile(pool);
    const cal = calibrations.get(pool.pool_id);
    const policy = resolveOverflowPolicy(pool, effectiveConfig, monthlySpendByProvider);

    if (!policy.opted_in) {
      allRejected.push({
        provider: pool.provider,
        pool_id: pool.pool_id,
        pool_label: pool.pool_label,
        gate1_status: "opt_in_required",
        failing_windows: [],
        required_pct: null,
        reasons: ["overflow_api not opted in via config"],
      });
      continue;
    }

    if (policy.cap_remaining_usd <= 0) {
      allRejected.push({
        provider: pool.provider,
        pool_id: pool.pool_id,
        pool_label: pool.pool_label,
        gate1_status: "budget_cap_exhausted",
        failing_windows: ["w30"],
        required_pct: null,
        reasons: [
          `monthly spend $${policy.monthly_spend_usd.toFixed(2)} reached cap $${policy.monthly_cap_usd.toFixed(2)}`,
        ],
      });
      continue;
    }

    if (typeof pool.balance_amount === "number" && pool.balance_amount <= 0) {
      allRejected.push({
        provider: pool.provider,
        pool_id: pool.pool_id,
        pool_label: pool.pool_label,
        gate1_status: "balance_exhausted",
        failing_windows: ["w30"],
        required_pct: null,
        reasons: ["API prepaid balance is $0.00"],
      });
      continue;
    }

    const effectiveW30Rem = projectOverflowEffectiveRemPct(pool, policy, nowMs);

    const gate1 = evaluateGate1(pool, cal.est_delta, size, nowMs, {
      allowNearReset: false,
      overrideW30RemPct: effectiveW30Rem,
    });

    if (gate1.passed) {
      const scored = scoreCandidate(pool, gate1, {
        taskSize: size,
        taskRole: role,
        preferredAgent: effectivePreferred,
        nowMs,
        overrideW30RemPct: effectiveW30Rem,
      });
      overflowPassing.push(
        buildCandidateRecord({
          pool,
          profile,
          calibration: cal,
          estDelta: cal.est_delta,
          gate1,
          scored,
          degradeMode: "overflow_api",
          modelId: profile.defaultModel,
          effort: profile.defaultEffort,
          extra: {
            monthly_cap_usd: policy.monthly_cap_usd,
            monthly_spend_usd: policy.monthly_spend_usd,
            cap_remaining_pct: policy.cap_remaining_pct,
          },
        })
      );
    } else {
      allRejected.push({
        provider: pool.provider,
        pool_id: pool.pool_id,
        pool_label: pool.pool_label,
        gate1_status: gate1.gate1_status,
        failing_windows: gate1.failing_windows,
        required_pct: gate1.required,
        reasons: gate1.failure_reasons,
        ...(gate1.exhaustion_latch
          ? { exhaustion_latch: gate1.exhaustion_latch }
          : {}),
      });
    }
  }

  if (overflowPassing.length > 0) {
    const { winner, preferredHonored, sorted } = pickWinningCandidate(
      overflowPassing,
      effectivePreferred
    );
    return {
      action: "overflow_api",
      degrade_level: 2,
      task_size: size,
      task_role: role,
      caller: cleanCaller,
      preferred_agent: effectivePreferred,
      preferred_agent_honored: preferredHonored,
      allow_degrade: effectiveAllowDegrade,
      borderline_near_reset: false,
      selected: winner,
      next_safe_at_ms: null,
      next_safe_at_iso: null,
      delay_minutes: 0,
      candidates: sorted,
      rejected: allRejected,
      evaluated_at_ms: Math.trunc(nowMs),
    };
  }

  // Level 3: Defer cleanly with earliest safe reset timestamp & delay minutes
  const nextSafeAtMs = computeNextSafeAt({
    subscriptionPools,
    overflowPools,
    calibrations,
    size,
    effectiveAllowDegrade,
    effectiveConfig,
    monthlySpendByProvider,
    collectors,
    db,
    nowMs,
  });
  const delayMinutes =
    typeof nextSafeAtMs === "number" && nextSafeAtMs > nowMs
      ? Math.max(1, Math.ceil((nextSafeAtMs - nowMs) / 60_000))
      : null;

  return {
    action: "defer",
    degrade_level: 3,
    task_size: size,
    task_role: role,
    caller: cleanCaller,
    preferred_agent: effectivePreferred,
    preferred_agent_honored: false,
    allow_degrade: effectiveAllowDegrade,
    borderline_near_reset: false,
    selected: null,
    next_safe_at_ms: nextSafeAtMs,
    next_safe_at_iso: nextSafeAtMs ? new Date(nextSafeAtMs).toISOString() : null,
    delay_minutes: delayMinutes,
    candidates: [],
    rejected: allRejected,
    evaluated_at_ms: Math.trunc(nowMs),
  };
}

/**
 * Collect quota pools and return the pre-flight routing recommendation.
 */
export async function recommendQuota({
  stateDir = null,
  task_size,
  task_role,
  preferred_agent = null,
  allow_degrade = undefined,
  caller = null,
  fresh = false,
  env = process.env,
  now = Date.now,
  adapters = null,
  syncLogs = null,
  homeDir = undefined,
} = {}) {
  const size = validateTaskSize(task_size);
  const role = validateTaskRole(task_role);
  const resolvedStateDir = stateDir || defaultQuotaStateDir(env);
  const config = readQuotaConfig(resolvedStateDir);

  const collected = await collectQuota({
    stateDir: resolvedStateDir,
    fresh: Boolean(fresh),
    ttlMs: config.cache_ttl_ms,
    env,
    now,
    adapters,
    syncLogs,
    ...(homeDir !== undefined ? { homeDir } : {}),
  });

  const evalNowMs = now();
  return await withQuotaStore(resolvedStateDir, (db) => {
    const monthlySpendByProvider = {
      deepseek: getMonthlySpendUsd(db, "deepseek", evalNowMs),
      openrouter: getMonthlySpendUsd(db, "openrouter", evalNowMs),
    };
    const rec = evaluateRecommendation({
      pools: collected.pools,
      collectors: collected.collectors,
      db,
      config,
      task_size: size,
      task_role: role,
      preferred_agent,
      allow_degrade,
      caller,
      nowMs: evalNowMs,
      monthlySpendByProvider,
    });
    return {
      state_dir: collected.state_dir,
      ...rec,
    };
  });
}

function findMatchingOkPool(pools, poolId) {
  return (pools || []).find((p) => p.pool_id === poolId && p.raw_status === "ok") || null;
}

/**
 * Record the start of a task run with pre-run quota window snapshots.
 */
export async function recordRunStart({
  stateDir = null,
  run_id,
  task_size,
  task_role,
  pool_id,
  model_id,
  effort = null,
  caller = null,
  env = process.env,
  now = Date.now,
  adapters = null,
  skipCollect = false,
} = {}) {
  const runId = cleanLabel(run_id, "run_id", { required: true, maxLen: 128 });
  const size = validateTaskSize(task_size);
  const role = validateTaskRole(task_role);
  const poolId = cleanLabel(pool_id, "pool_id", { required: true, maxLen: 128 });
  const modelId = cleanLabel(model_id, "model_id", { required: true, maxLen: 128 });
  const cleanEffort = cleanLabel(effort, "effort", { required: false, maxLen: 32 });
  const cleanCaller = cleanLabel(caller, "caller", { required: false, maxLen: 64 });
  const provider = poolId.split(":")[0].trim().toLowerCase();
  if (!provider) {
    throw usageError(`Invalid pool_id '${poolId}': expected <provider>:<pool>`);
  }

  const resolvedStateDir = stateDir || defaultQuotaStateDir(env);
  let preSnap = null;

  if (!skipCollect && ALL_PROVIDERS.includes(provider)) {
    const collected = await collectQuota({
      stateDir: resolvedStateDir,
      provider,
      fresh: false,
      env,
      now,
      adapters,
      applyLatches: false,
    });
    preSnap = findMatchingOkPool(collected.pools, poolId);
  }

  return await withQuotaStore(resolvedStateDir, (db) => {
    if (!preSnap) {
      preSnap = findMatchingOkPool(getLatestSnapshots(db, { provider }), poolId);
    }
    const startedAtMs = Math.trunc(now());
    const row = insertTaskRunStart(db, {
      task_id: runId,
      size_class: size,
      role,
      provider,
      pool_id: poolId,
      model: modelId,
      effort: cleanEffort,
      caller: cleanCaller,
      started_at_ms: startedAtMs,
      pre_rem_5h_pct: preSnap?.w5?.rem_pct ?? null,
      pre_rem_7d_pct: preSnap?.w7?.rem_pct ?? null,
      pre_rem_30d_pct: preSnap?.w30?.rem_pct ?? null,
      pre_reset_5h_at_ms: preSnap?.w5?.reset_at_ms ?? null,
      pre_reset_7d_at_ms: preSnap?.w7?.reset_at_ms ?? null,
      pre_reset_30d_at_ms: preSnap?.w30?.reset_at_ms ?? null,
    });
    return {
      phase: "start",
      state_dir: resolvedStateDir,
      snapshot_captured: Boolean(preSnap),
      run: row,
    };
  });
}

function computeWindowDelta(preRem, postRem, preReset, postReset) {
  if (
    typeof preRem !== "number" ||
    !Number.isFinite(preRem) ||
    typeof postRem !== "number" ||
    !Number.isFinite(postRem)
  ) {
    return { crossed: false, delta: null };
  }
  const resetAdvanced =
    typeof preReset === "number" &&
    Number.isFinite(preReset) &&
    preReset > 0 &&
    typeof postReset === "number" &&
    Number.isFinite(postReset) &&
    postReset > preReset;
  const remIncreased = postRem > preRem;

  if (remIncreased || resetAdvanced) {
    return { crossed: true, delta: null };
  }
  return { crossed: false, delta: roundN(Math.max(0, preRem - postRem), 4) };
}

/**
 * Capture a fresh post-run snapshot (respecting adapter/cache/cooldown architecture),
 * compute delta %, flag crossed windows so they never enter P75, update exhaustion
 * latches/activity, and finalize task_runs.
 */
export async function recordRunFinish({
  stateDir = null,
  run_id,
  outcome,
  total_tokens = null,
  window_kind = null,
  window = null,
  reset_at = null,
  reset_at_ms = null,
  env = process.env,
  now = Date.now,
  adapters = null,
  skipCollect = false,
  syncLogs = null,
  homeDir = undefined,
} = {}) {
  const runId = cleanLabel(run_id, "run_id", { required: true, maxLen: 128 });
  const validOutcome = validateRunOutcome(outcome);

  const rawWindow = window_kind ?? window;
  const normalizedLatchWindow =
    rawWindow !== null &&
    rawWindow !== undefined &&
    String(rawWindow).trim() !== ""
      ? normalizeLatchWindowKind(String(rawWindow))
      : null;

  const rawResetAt = reset_at_ms ?? reset_at;
  let explicitResetAtMs = null;
  if (
    rawResetAt !== null &&
    rawResetAt !== undefined &&
    String(rawResetAt).trim() !== ""
  ) {
    explicitResetAtMs = parseTimestampMs(rawResetAt);
    if (explicitResetAtMs === null) {
      throw usageError(
        "Invalid reset_at timestamp: expected ISO-8601 string or positive epoch ms"
      );
    }
  }

  let parsedTokens = null;
  if (total_tokens !== null && total_tokens !== undefined && total_tokens !== "") {
    let n = NaN;
    if (typeof total_tokens === "number") {
      n = total_tokens;
    } else if (typeof total_tokens === "string" && /^\d+$/.test(total_tokens.trim())) {
      n = Number(total_tokens.trim());
    }
    if (!Number.isInteger(n) || n < 0) {
      throw usageError("total_tokens must be a non-negative integer");
    }
    parsedTokens = n;
  }

  const resolvedStateDir = stateDir || defaultQuotaStateDir(env);

  const existing = await withQuotaStore(resolvedStateDir, (db) => {
    const row = getTaskRun(db, runId);
    if (!row) {
      throw usageError(`Unknown run_id '${runId}'`);
    }
    if (row.finished_at_ms !== null && row.finished_at_ms !== undefined) {
      throw usageError(`Task run '${runId}' is already finished`);
    }
    return row;
  });

  let postSnap = null;
  let snapshotStatus = "unavailable";

  if (!skipCollect && ALL_PROVIDERS.includes(existing.provider)) {
    const collected = await collectQuota({
      stateDir: resolvedStateDir,
      provider: existing.provider,
      fresh: true,
      env,
      now,
      adapters,
      syncLogs,
      ...(homeDir !== undefined ? { homeDir } : {}),
      applyLatches: false,
    });
    const candidate = findMatchingOkPool(collected.pools, existing.pool_id);
    if (candidate) {
      const capturedAt = Number(candidate.captured_at_ms ?? candidate.fetched_at_ms ?? 0);
      if (candidate.source_tier === "tier2_telemetry" && capturedAt < existing.started_at_ms) {
        snapshotStatus = "passive_stale";
      } else if (candidate.cooldown_active && capturedAt < existing.started_at_ms) {
        snapshotStatus = "cooldown_stale";
      } else {
        postSnap = candidate;
        snapshotStatus = candidate.cooldown_active ? "cooldown_cached" : "ok";
      }
    }
  }

  return await withQuotaStore(resolvedStateDir, (db) => {
    if (!postSnap && (skipCollect || !ALL_PROVIDERS.includes(existing.provider))) {
      const latest = findMatchingOkPool(
        getLatestSnapshots(db, { provider: existing.provider }),
        existing.pool_id
      );
      if (latest && Number(latest.fetched_at_ms || 0) >= existing.started_at_ms) {
        postSnap = latest;
        snapshotStatus = "cached_after_start";
      }
    }

    const finishedAtMs = Math.trunc(now());
    const d5 = computeWindowDelta(
      existing.pre_rem_5h_pct,
      postSnap?.w5?.rem_pct ?? null,
      existing.pre_reset_5h_at_ms,
      postSnap?.w5?.reset_at_ms ?? null
    );
    const d7 = computeWindowDelta(
      existing.pre_rem_7d_pct,
      postSnap?.w7?.rem_pct ?? null,
      existing.pre_reset_7d_at_ms,
      postSnap?.w7?.reset_at_ms ?? null
    );
    const d30 = computeWindowDelta(
      existing.pre_rem_30d_pct,
      postSnap?.w30?.rem_pct ?? null,
      existing.pre_reset_30d_at_ms,
      postSnap?.w30?.reset_at_ms ?? null
    );

    const windowCrossed = d5.crossed || d7.crossed || d30.crossed ? 1 : 0;

    const updated = updateTaskRunFinish(db, runId, {
      finished_at_ms: finishedAtMs,
      total_tokens: parsedTokens,
      post_rem_5h_pct: postSnap?.w5?.rem_pct ?? null,
      post_rem_7d_pct: postSnap?.w7?.rem_pct ?? null,
      post_rem_30d_pct: postSnap?.w30?.rem_pct ?? null,
      delta_5h_pct: d5.delta,
      delta_7d_pct: d7.delta,
      delta_30d_pct: d30.delta,
      post_reset_5h_at_ms: postSnap?.w5?.reset_at_ms ?? null,
      post_reset_7d_at_ms: postSnap?.w7?.reset_at_ms ?? null,
      post_reset_30d_at_ms: postSnap?.w30?.reset_at_ms ?? null,
      window_crossed: windowCrossed,
      outcome: validOutcome,
      estimated_usd: null,
    });

    let latch = null;
    let latchesCleared = 0;

    if (validOutcome === "usage_limited" && isValidLatchPoolId(existing.pool_id)) {
      let targetWindow = normalizedLatchWindow;
      if (!targetWindow) {
        if (postSnap?.w30?.rem_pct === 0) {
          targetWindow = "w30";
        } else if (postSnap?.w7?.rem_pct === 0) {
          targetWindow = "w7";
        } else if (postSnap?.w5?.rem_pct === 0) {
          targetWindow = "w5";
        } else {
          // Catch unexposed monthly billing limits when native 5h/7d windows still show > 0%.
          targetWindow = "w30";
        }
      }
      const latchResetAtMs =
        explicitResetAtMs ?? postSnap?.[targetWindow]?.reset_at_ms ?? null;
      latch = upsertPoolLatch(db, {
        pool_id: existing.pool_id,
        window_kind: targetWindow,
        provider: existing.provider,
        reason_code: "usage_limited_run",
        source: "task_run",
        latched_at_ms: finishedAtMs,
        reset_at_ms: latchResetAtMs,
        updated_at_ms: finishedAtMs,
      });
    } else if (
      validOutcome === "success" &&
      (parsedTokens === null || parsedTokens > 0) &&
      isValidLatchPoolId(existing.pool_id)
    ) {
      upsertPoolSuccessActivity(db, {
        pool_id: existing.pool_id,
        provider: existing.provider,
        last_success_at_ms: finishedAtMs,
        updated_at_ms: finishedAtMs,
      });
      latchesCleared = clearPoolLatch(db, existing.pool_id);
    }

    return {
      phase: "finish",
      state_dir: resolvedStateDir,
      snapshot_captured: Boolean(postSnap),
      snapshot_status: snapshotStatus,
      window_crossed: windowCrossed,
      ...(latch ? { latch } : {}),
      ...(latchesCleared > 0 ? { latches_cleared: latchesCleared } : {}),
      run: updated,
    };
  });
}

function avgNums(values) {
  if (!values.length) return null;
  const sum = values.reduce((acc, v) => acc + v, 0);
  return roundN(sum / values.length, 4);
}

/**
 * Aggregate historical task runs and session telemetry over the past `days` days.
 */
export async function getQuotaHistory({
  stateDir = null,
  days = 30,
  group_by = "model",
  env = process.env,
  now = Date.now,
} = {}) {
  let daysNum = 30;
  if (days !== undefined && days !== null && days !== "") {
    if (typeof days === "number") {
      daysNum = days;
    } else if (typeof days === "string" && /^\d+$/.test(days.trim())) {
      daysNum = Number(days.trim());
    } else {
      daysNum = NaN;
    }
  }
  if (!Number.isInteger(daysNum) || daysNum < 1 || daysNum > 365) {
    throw usageError("days must be an integer between 1 and 365");
  }
  const groupBy = validateHistoryGroup(group_by);
  const resolvedStateDir = stateDir || defaultQuotaStateDir(env);
  const nowMs = Math.trunc(now());
  const sinceMs = nowMs - daysNum * 86_400_000;

  return await withQuotaStore(resolvedStateDir, (db) => {
    const runs = listTaskRunsSince(db, sinceMs);
    const telemetry = listTelemetrySince(db, sinceMs);

    const groupMap = new Map();
    const ensureGroup = (key) => {
      if (!groupMap.has(key)) {
        groupMap.set(key, {
          key,
          runs: 0,
          completed_runs: 0,
          success_runs: 0,
          usage_limited_runs: 0,
          failed_runs: 0,
          crossed_runs: 0,
          total_tokens: 0,
          d5: [],
          d7: [],
          d30: [],
          telemetry_rows: 0,
          telemetry_tokens: 0,
          estimated_usd: 0,
        });
      }
      return groupMap.get(key);
    };

    for (const r of runs) {
      let key;
      if (groupBy === "task_size") {
        key = r.size_class || "unknown";
      } else if (groupBy === "day") {
        key = new Date(r.started_at_ms).toISOString().slice(0, 10);
      } else {
        key = r.model || r.pool_id || "unknown";
      }
      const g = ensureGroup(key);
      g.runs++;
      if (r.finished_at_ms !== null && r.finished_at_ms !== undefined) {
        g.completed_runs++;
      }
      if (r.outcome === "success") g.success_runs++;
      else if (r.outcome === "usage_limited") g.usage_limited_runs++;
      else if (r.outcome === "failed") g.failed_runs++;

      if (Number(r.window_crossed || 0) === 1) {
        g.crossed_runs++;
      } else {
        if (typeof r.delta_5h_pct === "number") g.d5.push(r.delta_5h_pct);
        if (typeof r.delta_7d_pct === "number") g.d7.push(r.delta_7d_pct);
        if (typeof r.delta_30d_pct === "number") g.d30.push(r.delta_30d_pct);
      }

      if (typeof r.total_tokens === "number" && r.total_tokens > 0) {
        g.total_tokens += r.total_tokens;
      }
    }

    let telemetryTokensTotal = 0;
    let estimatedUsdTotal = 0;
    for (const t of telemetry) {
      const tok =
        (t.input_tokens || 0) +
        (t.output_tokens || 0) +
        (t.cache_read_tokens || 0) +
        (t.cache_write_tokens || 0);
      const usd = Number(t.estimated_usd || 0);
      telemetryTokensTotal += tok;
      estimatedUsdTotal += usd;

      if (groupBy === "model" || groupBy === "day") {
        const key =
          groupBy === "day"
            ? new Date(t.timestamp_ms).toISOString().slice(0, 10)
            : t.model || t.pool_id || "unknown";
        const g = ensureGroup(key);
        g.telemetry_rows++;
        g.telemetry_tokens += tok;
        g.estimated_usd += usd;
      }
    }

    const groups = [...groupMap.values()]
      .sort((a, b) =>
        groupBy === "day"
          ? b.key.localeCompare(a.key)
          : b.runs - a.runs || b.telemetry_tokens - a.telemetry_tokens || a.key.localeCompare(b.key)
      )
      .map((g) => ({
        key: g.key,
        runs: g.runs,
        completed_runs: g.completed_runs,
        success_runs: g.success_runs,
        usage_limited_runs: g.usage_limited_runs,
        failed_runs: g.failed_runs,
        crossed_runs: g.crossed_runs,
        total_tokens: g.total_tokens,
        p75_delta_5h_pct: g.d5.length ? roundN(computeP75(g.d5), 4) : null,
        p75_delta_7d_pct: g.d7.length ? roundN(computeP75(g.d7), 4) : null,
        p75_delta_30d_pct: g.d30.length ? roundN(computeP75(g.d30), 4) : null,
        avg_delta_5h_pct: avgNums(g.d5),
        avg_delta_7d_pct: avgNums(g.d7),
        avg_delta_30d_pct: avgNums(g.d30),
        telemetry_rows: g.telemetry_rows,
        telemetry_tokens: g.telemetry_tokens,
        estimated_usd: roundN(g.estimated_usd, 6),
      }));

    return {
      state_dir: resolvedStateDir,
      days: daysNum,
      group_by: groupBy,
      since_ms: sinceMs,
      totals: {
        runs: runs.length,
        completed_runs: runs.filter((r) => r.finished_at_ms !== null).length,
        crossed_runs: runs.filter((r) => Number(r.window_crossed || 0) === 1).length,
        telemetry_rows: telemetry.length,
        telemetry_tokens: telemetryTokensTotal,
        estimated_usd: roundN(estimatedUsdTotal, 6),
      },
      groups,
      recent_runs: runs.slice(0, 20),
    };
  });
}

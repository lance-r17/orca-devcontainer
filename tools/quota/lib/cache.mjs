// Single-flight file lock (kernel-held flock(2)), 60s TTL snapshot cache, and Retry-After cooldown enforcement.

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { collectAntigravity } from "./adapters/antigravity.mjs";
import { collectApiBalanceProvider } from "./adapters/api-balance.mjs";
import {
  CLAUDE_STATUSLINE_FILENAME,
  MAX_CLAUDE_STATUSLINE_AGE_MS,
  collectClaude,
} from "./adapters/claude.mjs";
import { collectCodexRpc } from "./adapters/codex-rpc.mjs";
import { collectCopilotGh } from "./adapters/copilot-gh.mjs";
import { collectKimi } from "./adapters/kimi.mjs";
import { syncSessionLogs } from "./adapters/session-logs.mjs";
import { WINDOW_MINUTES, normalizeSnapshot } from "./normalize.mjs";
import {
  assertSafeRegularPath,
  clearPoolLatch,
  computeEffectiveLatchResetMs,
  defaultQuotaStateDir,
  ensureSafeStateDir,
  getAllCollectorStates,
  getCollectorState,
  getLatestSnapshots,
  getPoolActivityMap,
  getQuotaMeta,
  listActivePoolLatches,
  readQuotaConfig,
  recordCollectorResult,
  saveSnapshots,
  setQuotaMeta,
  withQuotaStore,
} from "./store.mjs";

export const DEFAULT_TTL_MS = 60_000;
export const DEFAULT_LOG_SYNC_INTERVAL_MS = 15_000;
export const DEFAULT_STALE_LOCK_MS = 60_000;
export const DEFAULT_LOCK_TIMEOUT_MS = 30_000;
export const DEFAULT_LOCK_POLL_MS = 25;

const FLOCK_BIN = "/usr/bin/flock";
const FLOCK_CONFLICT_CODE = 75;
const FLOCK_STDERR_CAP = 4096;

export const ALL_PROVIDERS = Object.freeze([
  "antigravity",
  "claude",
  "codex",
  "copilot",
  "deepseek",
  "kimi",
  "openrouter",
]);

const inProcessMutexes = new Map();

function acquireInProcessMutex(mutexKey, timeoutMs) {
  let state = inProcessMutexes.get(mutexKey);
  if (!state) {
    state = { locked: false, waiters: [] };
    inProcessMutexes.set(mutexKey, state);
  }

  const makeRelease = () => {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      while (state.waiters.length > 0) {
        const next = state.waiters.shift();
        if (!next.cancelled) {
          next.wake();
          return;
        }
      }
      state.locked = false;
      if (inProcessMutexes.get(mutexKey) === state && state.waiters.length === 0) {
        inProcessMutexes.delete(mutexKey);
      }
    };
  };

  if (!state.locked) {
    state.locked = true;
    return Promise.resolve({
      waited: false,
      releaseLocal: makeRelease(),
    });
  }

  return new Promise((resolve, reject) => {
    const entry = {
      cancelled: false,
      timer: null,
      wake() {
        if (entry.timer) {
          clearTimeout(entry.timer);
          entry.timer = null;
        }
        resolve({
          waited: true,
          releaseLocal: makeRelease(),
        });
      },
    };

    entry.timer = setTimeout(() => {
      entry.cancelled = true;
      const idx = state.waiters.indexOf(entry);
      if (idx !== -1) state.waiters.splice(idx, 1);
      if (!state.locked && state.waiters.length === 0 && inProcessMutexes.get(mutexKey) === state) {
        inProcessMutexes.delete(mutexKey);
      }
      reject(
        new Error(
          `Timed out waiting for single-flight lock after ${timeoutMs}ms: ${mutexKey}`
        )
      );
    }, timeoutMs);
    entry.timer.unref?.();

    state.waiters.push(entry);
  });
}

function runFlock(fd, args, { killAfterMs = null } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(FLOCK_BIN, args, {
        stdio: ["ignore", "ignore", "pipe", fd],
      });
    } catch (spawnError) {
      resolve({ code: null, signal: null, stderr: "", spawnError });
      return;
    }

    const stderrChunks = [];
    let stderrBytes = 0;
    let settled = false;
    let killTimer = null;

    if (typeof killAfterMs === "number" && Number.isFinite(killAfterMs) && killAfterMs > 0) {
      killTimer = setTimeout(() => {
        if (settled) return;
        try {
          child.kill("SIGKILL");
        } catch {
          // Process already exited.
        }
      }, killAfterMs);
      killTimer.unref?.();
    }

    const finish = (res) => {
      if (settled) return;
      settled = true;
      if (killTimer) clearTimeout(killTimer);
      child.stderr?.removeAllListeners();
      child.removeAllListeners();
      resolve(res);
    };

    child.stderr?.on("data", (chunk) => {
      if (stderrBytes >= FLOCK_STDERR_CAP) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const slice = buf.subarray(0, FLOCK_STDERR_CAP - stderrBytes);
      stderrChunks.push(slice);
      stderrBytes += slice.length;
    });

    child.on("error", (spawnError) => {
      finish({ code: null, signal: null, stderr: "", spawnError });
    });

    child.on("close", (code, signal) => {
      finish({
        code,
        signal,
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        spawnError: null,
      });
    });
  });
}

/**
 * Acquire a kernel-held `flock(2)` single-flight lock on `collect.lock`.
 * Never unlinks `collect.lock` and never preempts a live lock holder; when a holder
 * crashes (`SIGKILL`), the kernel closes its file descriptor and releases `flock`.
 */
export async function acquireSingleFlightLock(
  lockPath,
  {
    now = Date.now,
    timeoutMs = DEFAULT_LOCK_TIMEOUT_MS,
    onWaiting = null,
  } = {}
) {
  const parentDir = ensureSafeStateDir(path.dirname(lockPath));
  const resolvedLockPath = path.join(fs.realpathSync(parentDir), path.basename(lockPath));
  assertSafeRegularPath(resolvedLockPath, "collect lock");

  const token = crypto.randomUUID();
  const wallStartMs = Date.now();
  const local = await acquireInProcessMutex(resolvedLockPath, timeoutMs);
  let waited = local.waited;
  let fd = null;

  const openFlags =
    fs.constants.O_RDWR |
    fs.constants.O_CREAT |
    (fs.constants.O_NOFOLLOW ?? 0);

  try {
    assertSafeRegularPath(resolvedLockPath, "collect lock");
    fd = fs.openSync(resolvedLockPath, openFlags, 0o600);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      throw new Error(`Refusing non-regular collect lock: ${resolvedLockPath}`);
    }

    const nb = await runFlock(fd, [
      "-x",
      "-n",
      "-E",
      String(FLOCK_CONFLICT_CODE),
      "3",
    ]);
    if (nb.spawnError) {
      throw new Error(`Failed to execute ${FLOCK_BIN}: ${nb.spawnError.message}`);
    }

    if (nb.code === FLOCK_CONFLICT_CODE) {
      waited = true;
      if (typeof onWaiting === "function") {
        onWaiting();
      }
      const remainingMs = timeoutMs - (Date.now() - wallStartMs);
      if (remainingMs <= 0) {
        throw new Error(
          `Timed out waiting for single-flight lock after ${timeoutMs}ms: ${resolvedLockPath}`
        );
      }
      const waitSecs = Math.max(0.05, remainingMs / 1000).toFixed(3);
      const blk = await runFlock(
        fd,
        ["-x", "-w", waitSecs, "-E", String(FLOCK_CONFLICT_CODE), "3"],
        { killAfterMs: remainingMs + 2_000 }
      );
      if (blk.spawnError) {
        throw new Error(`Failed to execute ${FLOCK_BIN}: ${blk.spawnError.message}`);
      }
      if (blk.code === FLOCK_CONFLICT_CODE || blk.signal === "SIGKILL") {
        throw new Error(
          `Timed out waiting for single-flight lock after ${timeoutMs}ms: ${resolvedLockPath}`
        );
      }
      if (blk.code !== 0) {
        throw new Error(
          `flock failed with exit code ${blk.code}: ${blk.stderr.trim()}`
        );
      }
    } else if (nb.code !== 0) {
      throw new Error(
        `flock failed with exit code ${nb.code}: ${nb.stderr.trim()}`
      );
    }

    const payload = JSON.stringify({
      pid: process.pid,
      token,
      createdAtMs: now(),
    });
    fs.ftruncateSync(fd, 0);
    fs.writeSync(fd, payload, 0, "utf8");

    let released = false;
    const heldFd = fd;
    fd = null;

    return {
      waited,
      release() {
        if (released) return;
        released = true;
        try {
          fs.closeSync(heldFd);
        } catch {
          // Best-effort fd close if already closed.
        } finally {
          local.releaseLocal();
        }
      },
    };
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error on cleanup path.
      }
    }
    local.releaseLocal();
    throw err;
  }
}

function defaultAdapters() {
  return {
    antigravity: (ctx) =>
      collectAntigravity({
        env: ctx.env,
        now: ctx.now,
        previousFailures: ctx.previousFailures,
      }),
    claude: (ctx) =>
      collectClaude({
        stateDir: ctx.stateDir,
        db: ctx.db,
        env: ctx.env,
        config: ctx.config,
        now: ctx.now,
        previousFailures: ctx.previousFailures,
      }),
    codex: (ctx) =>
      collectCodexRpc({
        env: ctx.env,
        now: ctx.now,
        previousFailures: ctx.previousFailures,
      }),
    copilot: (ctx) =>
      collectCopilotGh({
        env: ctx.env,
        now: ctx.now,
        previousFailures: ctx.previousFailures,
      }),
    deepseek: (ctx) =>
      collectApiBalanceProvider("deepseek", {
        env: ctx.env,
        config: ctx.config,
        db: ctx.db,
        now: ctx.now,
        previousFailures: ctx.previousFailures,
      }),
    kimi: (ctx) =>
      collectKimi({
        env: ctx.env,
        now: ctx.now,
        previousFailures: ctx.previousFailures,
      }),
    openrouter: (ctx) =>
      collectApiBalanceProvider("openrouter", {
        env: ctx.env,
        config: ctx.config,
        db: ctx.db,
        now: ctx.now,
        previousFailures: ctx.previousFailures,
      }),
  };
}

function defaultErrorPoolId(provider) {
  if (provider === "copilot") return "copilot:premium";
  if (provider === "deepseek") return "deepseek:api";
  if (provider === "openrouter") return "openrouter:api";
  return `${provider}:default`;
}

function synthesizeCooldownSnapshot(provider, state) {
  return {
    ...normalizeSnapshot({
      provider,
      pool_id: defaultErrorPoolId(provider),
      pool_label: provider,
      account_label: null,
      source_tier: "tier1_native",
      precision: "exact",
      w5: null,
      w7: null,
      w30: null,
      raw_status: state?.last_status || "unavailable",
      error_message: state?.last_error || "Provider in retry cooldown",
    }),
    fetched_at_ms: state?.last_attempt_at_ms ?? state?.updated_at_ms ?? null,
  };
}

function annotateSnapshots(snapshots, meta) {
  return snapshots.map((s) => ({
    ...s,
    from_cache: Boolean(meta.from_cache),
    coalesced: Boolean(meta.coalesced),
    cooldown_active: Boolean(meta.cooldown_active),
    retry_at_ms: Number(meta.retry_at_ms || 0),
  }));
}

const LATCH_WINDOW_PRECEDENCE = Object.freeze({ w30: 0, w7: 1, w5: 2 });

function isExplicitTier1WindowRecovered(latch, pool) {
  // Never auto-clear monthly (`w30`) blind-spot latches from Tier-1 polling.
  if (latch.window_kind !== "w5" && latch.window_kind !== "w7") {
    return false;
  }
  if (!pool || pool.raw_status !== "ok" || pool.source_tier !== "tier1_native") {
    return false;
  }
  const snapTs = Number(pool.captured_at_ms ?? pool.fetched_at_ms ?? 0);
  if (!Number.isFinite(snapTs) || snapTs <= latch.latched_at_ms + 60_000) {
    return false;
  }
  const win = pool[latch.window_kind];
  if (!win || typeof win.rem_pct !== "number" || win.rem_pct <= 0) {
    return false;
  }
  if (
    latch.window_kind === "w5" &&
    (pool.win_5h_inactive === 1 || win.inactive === 1)
  ) {
    return false;
  }
  const winResetMs =
    typeof win.reset_at_ms === "number" &&
    Number.isFinite(win.reset_at_ms) &&
    win.reset_at_ms > 0
      ? Math.trunc(win.reset_at_ms)
      : null;
  if (winResetMs === null) {
    return false;
  }
  if (
    typeof latch.reset_at_ms === "number" &&
    Number.isFinite(latch.reset_at_ms) &&
    latch.reset_at_ms > 0
  ) {
    return winResetMs > Math.trunc(latch.reset_at_ms);
  }
  const winDurationMs =
    (win.window_mins || WINDOW_MINUTES[latch.window_kind]) * 60_000;
  return winResetMs > latch.latched_at_ms + winDurationMs;
}

/**
 * Evaluate active SQLite exhaustion latches against auto-clear rules and overlay
 * nested envelope clamping (`5h <= 7d <= 30d`) onto collected pool snapshots
 * without mutating persisted raw `quota_snapshots` rows.
 */
export function applyPoolLatches(db, pools, nowMs = Date.now()) {
  if (!db || !Array.isArray(pools) || pools.length === 0) {
    return pools;
  }
  const allLatches = listActivePoolLatches(db);
  if (allLatches.length === 0) {
    return pools;
  }

  const latchesByPool = new Map();
  for (const latch of allLatches) {
    let list = latchesByPool.get(latch.pool_id);
    if (!list) {
      list = [];
      latchesByPool.set(latch.pool_id, list);
    }
    list.push(latch);
  }

  const activityMap = getPoolActivityMap(db);
  const evalNow = Math.trunc(nowMs);

  return pools.map((pool) => {
    const poolLatches = latchesByPool.get(pool.pool_id);
    if (!poolLatches || poolLatches.length === 0) {
      return pool;
    }

    const lastSuccessAtMs = activityMap.get(pool.pool_id)?.last_success_at_ms ?? 0;
    const surviving = [];

    for (const latch of poolLatches) {
      const effectiveResetMs = computeEffectiveLatchResetMs(latch);
      const clearedByActivity = lastSuccessAtMs > latch.latched_at_ms;
      const clearedByExpiry =
        effectiveResetMs !== null && evalNow >= effectiveResetMs;
      const clearedByTier1 = isExplicitTier1WindowRecovered(latch, pool);

      if (clearedByActivity || clearedByExpiry || clearedByTier1) {
        clearPoolLatch(db, latch.pool_id, { windowKind: latch.window_kind });
      } else {
        surviving.push(latch);
      }
    }

    if (surviving.length === 0) {
      return pool;
    }

    surviving.sort(
      (a, b) =>
        (LATCH_WINDOW_PRECEDENCE[a.window_kind] ?? 9) -
          (LATCH_WINDOW_PRECEDENCE[b.window_kind] ?? 9) ||
        b.latched_at_ms - a.latched_at_ms
    );
    const primary = surviving[0];
    const next = { ...pool };

    if (pool.raw_status === "ok") {
      if (primary.window_kind === "w30") {
        next.w30 = {
          ...(pool.w30 || {}),
          rem_pct: 0,
          used_pct: 100,
          reset_at_ms: primary.reset_at_ms ?? pool.w30?.reset_at_ms ?? null,
          window_mins: pool.w30?.window_mins || WINDOW_MINUTES.w30,
          inactive: 0,
        };
        if (pool.w7) {
          next.w7 = {
            ...pool.w7,
            rem_pct: 0,
            used_pct: 100,
            inactive: 0,
          };
        }
        if (pool.w5) {
          next.w5 = {
            ...pool.w5,
            rem_pct: 0,
            used_pct: 100,
            inactive: 0,
          };
          next.win_5h_inactive = 0;
        }
      } else if (primary.window_kind === "w7") {
        next.w7 = {
          ...(pool.w7 || {}),
          rem_pct: 0,
          used_pct: 100,
          reset_at_ms: primary.reset_at_ms ?? pool.w7?.reset_at_ms ?? null,
          window_mins: pool.w7?.window_mins || WINDOW_MINUTES.w7,
          inactive: 0,
        };
        if (pool.w5) {
          next.w5 = {
            ...pool.w5,
            rem_pct: 0,
            used_pct: 100,
            inactive: 0,
          };
          next.win_5h_inactive = 0;
        }
      } else if (primary.window_kind === "w5") {
        next.w5 = {
          ...(pool.w5 || {}),
          rem_pct: 0,
          used_pct: 100,
          reset_at_ms: primary.reset_at_ms ?? pool.w5?.reset_at_ms ?? null,
          window_mins: pool.w5?.window_mins || WINDOW_MINUTES.w5,
          inactive: 0,
        };
        next.win_5h_inactive = 0;
      }
    }

    const nativeWindowMeta = (win) =>
      win && typeof win.rem_pct === "number" && Number.isFinite(win.rem_pct)
        ? {
            rem_pct: win.rem_pct,
            reset_at_ms:
              typeof win.reset_at_ms === "number" &&
              Number.isFinite(win.reset_at_ms) &&
              win.reset_at_ms > 0
                ? Math.trunc(win.reset_at_ms)
                : null,
            inactive: win.inactive ? 1 : 0,
          }
        : null;

    const activeLatches = surviving.map((l) => ({
      window_kind: l.window_kind,
      reason_code: l.reason_code,
      source: l.source,
      first_latched_at_ms: l.first_latched_at_ms,
      latched_at_ms: l.latched_at_ms,
      reset_at_ms: l.reset_at_ms ?? null,
      effective_reset_at_ms: computeEffectiveLatchResetMs(l),
    }));
    let maxEffectiveResetMs = null;
    for (const l of activeLatches) {
      if (
        typeof l.effective_reset_at_ms === "number" &&
        Number.isFinite(l.effective_reset_at_ms) &&
        l.effective_reset_at_ms > 0
      ) {
        if (
          maxEffectiveResetMs === null ||
          l.effective_reset_at_ms > maxEffectiveResetMs
        ) {
          maxEffectiveResetMs = l.effective_reset_at_ms;
        }
      }
    }

    next.exhaustion_latch = {
      active: true,
      window_kind: primary.window_kind,
      reason_code: primary.reason_code,
      source: primary.source,
      first_latched_at_ms: primary.first_latched_at_ms,
      latched_at_ms: primary.latched_at_ms,
      reset_at_ms: primary.reset_at_ms ?? null,
      effective_reset_at_ms: computeEffectiveLatchResetMs(primary),
      max_effective_reset_at_ms: maxEffectiveResetMs,
      active_latches: activeLatches,
      native_windows: {
        w5: nativeWindowMeta(pool.w5),
        w7: nativeWindowMeta(pool.w7),
        w30: nativeWindowMeta(pool.w30),
      },
    };

    return next;
  });
}

/**
 * Collect or return cached quota snapshots across providers under a single-flight lock.
 */
export async function collectQuota({
  stateDir = null,
  fresh = false,
  provider = null,
  ttlMs = DEFAULT_TTL_MS,
  staleLockMs = DEFAULT_STALE_LOCK_MS,
  lockTimeoutMs = DEFAULT_LOCK_TIMEOUT_MS,
  lockPollMs = DEFAULT_LOCK_POLL_MS,
  now = Date.now,
  env = process.env,
  adapters = null,
  syncLogs = null,
  homeDir = undefined,
  applyLatches = true,
} = {}) {
  const targetProvider =
    provider !== null && provider !== undefined && String(provider).trim() !== ""
      ? String(provider).trim().toLowerCase()
      : null;

  if (targetProvider && !ALL_PROVIDERS.includes(targetProvider)) {
    const err = new Error(
      `Unknown provider '${targetProvider}'. Expected one of: ${ALL_PROVIDERS.join(", ")}`
    );
    err.isUsageError = true;
    throw err;
  }

  const resolvedStateDir = ensureSafeStateDir(
    stateDir || defaultQuotaStateDir(env)
  );
  const lockPath = path.join(resolvedStateDir, "collect.lock");
  const callStartedAtMs = now();

  const lock = await acquireSingleFlightLock(lockPath, {
    now,
    staleLockMs,
    timeoutMs: lockTimeoutMs,
    pollMs: lockPollMs,
  });

  try {
    return await withQuotaStore(resolvedStateDir, async (db) => {
      const config = readQuotaConfig(resolvedStateDir);
      const shouldSyncLogs =
        syncLogs !== null && syncLogs !== undefined
          ? Boolean(syncLogs)
          : adapters === null;
      if (shouldSyncLogs) {
        const syncNowMs = Math.trunc(now());
        const lastRaw = getQuotaMeta(db, "last_log_sync_ms");
        const lastSyncMs = lastRaw !== null ? Number(lastRaw) : NaN;
        const dueForLogSync =
          Boolean(fresh) ||
          !Number.isFinite(lastSyncMs) ||
          lastSyncMs <= 0 ||
          syncNowMs < lastSyncMs ||
          syncNowMs - lastSyncMs >= DEFAULT_LOG_SYNC_INTERVAL_MS;
        if (dueForLogSync) {
          try {
            syncSessionLogs({
              db,
              ...(homeDir !== undefined ? { homeDir } : {}),
              env,
              now,
            });
          } catch {
            // Transient session-log FS errors must not block quota collection.
          }
          try {
            setQuotaMeta(db, "last_log_sync_ms", String(syncNowMs));
          } catch {
            // Best-effort throttle timestamp persistence.
          }
        }
      }

      const adapterMap = {
        ...defaultAdapters(),
        ...(adapters || {}),
      };
      const providersToCheck = targetProvider ? [targetProvider] : [...ALL_PROVIDERS];
      const byProviderPools = new Map();
      const dueProviders = [];

      for (const p of providersToCheck) {
        const state = getCollectorState(db, p);
        const cached = getLatestSnapshots(db, { provider: p });
        const currentNow = now();
        const activeCooldown = Boolean(state && state.retry_at_ms > currentNow);

        let hasPassiveClaudeTelemetry =
          p === "claude" && cached[0]?.source_tier === "tier2_telemetry";
        if (p === "claude" && !hasPassiveClaudeTelemetry) {
          const slPath = path.join(resolvedStateDir, CLAUDE_STATUSLINE_FILENAME);
          try {
            const st = fs.lstatSync(slPath);
            if (!st.isSymbolicLink() && st.isFile()) {
              hasPassiveClaudeTelemetry = true;
            }
          } catch {
            // Absent or unreadable passive file falls through to normal cooldown short-circuit.
          }
        }

        // Cooldown windows strictly block upstream retries, even when --fresh is set,
        // while allowing passive Claude statusLine evaluation without clearing OAuth cooldown.
        if (activeCooldown && (p !== "claude" || !hasPassiveClaudeTelemetry)) {
          const baseSnaps =
            cached.length > 0 ? cached : [synthesizeCooldownSnapshot(p, state)];
          byProviderPools.set(
            p,
            annotateSnapshots(baseSnaps, {
              from_cache: true,
              coalesced: false,
              cooldown_active: true,
              retry_at_ms: state.retry_at_ms,
            })
          );
          continue;
        }

        // Coalesce callers that waited on an in-flight collection.
        if (
          lock.waited &&
          cached.length > 0 &&
          cached[0].fetched_at_ms >= callStartedAtMs
        ) {
          byProviderPools.set(
            p,
            annotateSnapshots(cached, {
              from_cache: true,
              coalesced: true,
              cooldown_active: activeCooldown,
              retry_at_ms: activeCooldown ? state.retry_at_ms : 0,
            })
          );
          continue;
        }

        // Serve fresh-enough cached snapshots within TTL unless --fresh was passed
        // or a newer claude-statusline.json passive push arrived / became stale or expired.
        let claudeCacheStale = false;
        if (p === "claude") {
          const slPath = path.join(resolvedStateDir, CLAUDE_STATUSLINE_FILENAME);
          try {
            const st = fs.lstatSync(slPath);
            if (st.isSymbolicLink() || !st.isFile()) {
              claudeCacheStale = true;
            } else {
              const recordedMtime = cached[0]?.extra?.statusline_mtime_ms;
              if (
                cached.length === 0 ||
                typeof recordedMtime !== "number" ||
                Math.trunc(st.mtimeMs) !== recordedMtime
              ) {
                claudeCacheStale = true;
              }
            }
          } catch (err) {
            if (err?.code === "ENOENT") {
              if (cached[0]?.source_tier === "tier2_telemetry") {
                claudeCacheStale = true;
              }
            } else {
              claudeCacheStale = true;
            }
          }

          if (!claudeCacheStale && cached.length > 0 && cached[0]?.source_tier === "tier2_telemetry") {
            const snap = cached[0];
            const observedAt =
              typeof snap.captured_at_ms === "number" && snap.captured_at_ms > 0
                ? snap.captured_at_ms
                : snap.fetched_at_ms;
            if (currentNow - observedAt > MAX_CLAUDE_STATUSLINE_AGE_MS) {
              claudeCacheStale = true;
            } else {
              for (const wk of ["w5", "w7", "w30"]) {
                const win = snap[wk];
                if (
                  win &&
                  win.inactive !== 1 &&
                  typeof win.reset_at_ms === "number" &&
                  win.reset_at_ms > 0 &&
                  win.reset_at_ms <= currentNow
                ) {
                  claudeCacheStale = true;
                  break;
                }
              }
            }
          }
        }

        const cachedRefTs =
          cached.length > 0
            ? Math.max(
                Number(cached[0].fetched_at_ms || 0),
                Number(cached[0].captured_at_ms || 0)
              )
            : 0;

        if (
          !fresh &&
          !claudeCacheStale &&
          cached.length > 0 &&
          currentNow - cachedRefTs < ttlMs
        ) {
          byProviderPools.set(
            p,
            annotateSnapshots(cached, {
              from_cache: true,
              coalesced: false,
              cooldown_active: activeCooldown,
              retry_at_ms: activeCooldown ? state.retry_at_ms : 0,
            })
          );
          continue;
        }

        dueProviders.push({
          provider: p,
          previousFailures: state?.consecutive_failures ?? 0,
        });
      }

      if (dueProviders.length > 0) {
        const persistSettledProvider = (res) => {
          const p = res.provider;
          const settledAtMs = Math.trunc(now());

          if (res.skipped) {
            if (!res.collectorPersisted) {
              const existing = p === "claude" ? getCollectorState(db, p) : null;
              if (!existing || existing.retry_at_ms <= settledAtMs) {
                recordCollectorResult(db, {
                  provider: p,
                  status: "skipped",
                  error: null,
                  nowMs: settledAtMs,
                  retryAtMs: 0,
                  retryReason: null,
                });
              }
            }
            byProviderPools.set(p, []);
            return;
          }

          const rawSnaps = Array.isArray(res.snapshots) ? res.snapshots : [];
          const normalizedSnaps = rawSnaps.map((s) => normalizeSnapshot(s));
          if (normalizedSnaps.length > 0) {
            saveSnapshots(db, normalizedSnaps, settledAtMs);
          }

          const status = res.status || (normalizedSnaps[0]?.raw_status ?? "ok");
          const isPassiveClaude =
            p === "claude" &&
            (Boolean(res.preserveCooldown) ||
              normalizedSnaps[0]?.source_tier === "tier2_telemetry");
          const existing = isPassiveClaude ? getCollectorState(db, p) : null;
          const activeExistingCooldown = Boolean(
            existing && existing.retry_at_ms > settledAtMs
          );

          const retryAtMs = activeExistingCooldown
            ? existing.retry_at_ms
            : Number(res.retryAtMs || 0);
          if (!res.collectorPersisted && !activeExistingCooldown) {
            recordCollectorResult(db, {
              provider: p,
              status,
              error: res.error ?? normalizedSnaps[0]?.error_message ?? null,
              nowMs: settledAtMs,
              retryAtMs,
              retryReason: res.retryReason ?? null,
            });
          }

          const hydrated = normalizedSnaps.map((s) => {
            const effectiveTs = s.captured_at_ms ?? settledAtMs;
            return {
              ...s,
              captured_at_ms: effectiveTs,
              fetched_at_ms: effectiveTs,
            };
          });
          const finalSnaps =
            hydrated.length > 0
              ? hydrated
              : retryAtMs > settledAtMs
                ? [
                    synthesizeCooldownSnapshot(p, {
                      last_status: status,
                      last_error: res.error ?? null,
                      last_attempt_at_ms: settledAtMs,
                      updated_at_ms: settledAtMs,
                    }),
                  ]
                : [];
          byProviderPools.set(
            p,
            annotateSnapshots(finalSnaps, {
              from_cache: false,
              coalesced: false,
              cooldown_active: retryAtMs > settledAtMs,
              retry_at_ms: retryAtMs,
            })
          );
        };

        await Promise.all(
          dueProviders.map(async ({ provider: p, previousFailures }) => {
            const runner = adapterMap[p];
            let res;
            if (typeof runner !== "function") {
              res = {
                provider: p,
                skipped: true,
                status: "skipped",
                error: null,
                retryAtMs: 0,
                retryReason: null,
                snapshots: [],
              };
            } else {
              try {
                const rawRes = await runner({
                  env,
                  config,
                  db,
                  now,
                  stateDir: resolvedStateDir,
                  previousFailures,
                });
                res = { provider: p, ...(rawRes || {}) };
              } catch (err) {
                res = {
                  provider: p,
                  skipped: false,
                  status: "error",
                  error: err?.message || String(err),
                  retryAtMs: 0,
                  retryReason: null,
                  snapshots: [
                    normalizeSnapshot({
                      provider: p,
                      pool_id: defaultErrorPoolId(p),
                      pool_label: p,
                      account_label: null,
                      source_tier: "tier1_native",
                      precision: "exact",
                      w5: null,
                      w7: null,
                      w30: null,
                      raw_status: "error",
                      error_message: err?.message || String(err),
                    }),
                  ],
                };
              }
            }
            // Commit each settled provider to SQLite immediately before slower siblings finish.
            persistSettledProvider(res);
          })
        );
      }

      const rawPools = [];
      for (const p of providersToCheck) {
        const list = byProviderPools.get(p) || [];
        rawPools.push(...list);
      }
      const pools = applyLatches
        ? applyPoolLatches(db, rawPools, now())
        : rawPools;

      const collectorRows = getAllCollectorStates(db);
      const collectors = {};
      for (const row of collectorRows) {
        if (targetProvider && row.provider !== targetProvider) continue;
        collectors[row.provider] = {
          last_attempt_at_ms: row.last_attempt_at_ms,
          last_success_at_ms: row.last_success_at_ms,
          last_status: row.last_status,
          last_error: row.last_error,
          consecutive_failures: row.consecutive_failures,
          retry_at_ms: row.retry_at_ms,
          retry_reason: row.retry_reason,
          cooldown_active: row.retry_at_ms > now(),
        };
      }

      return {
        collected_at_ms: now(),
        state_dir: resolvedStateDir,
        ttl_ms: ttlMs,
        fresh: Boolean(fresh),
        pools,
        collectors,
      };
    });
  } finally {
    lock.release();
  }
}

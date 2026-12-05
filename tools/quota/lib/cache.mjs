// Single-flight file lock, 60s TTL snapshot cache, and Retry-After cooldown enforcement.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { collectAntigravity } from "./adapters/antigravity.mjs";
import { collectApiBalanceProvider } from "./adapters/api-balance.mjs";
import { collectCodexRpc } from "./adapters/codex-rpc.mjs";
import { collectCopilotGh } from "./adapters/copilot-gh.mjs";
import { normalizeSnapshot } from "./normalize.mjs";
import {
  assertSafeRegularPath,
  defaultQuotaStateDir,
  ensureSafeStateDir,
  getAllCollectorStates,
  getCollectorState,
  getLatestSnapshots,
  readQuotaConfig,
  recordCollectorResult,
  saveSnapshots,
  withQuotaStore,
} from "./store.mjs";

export const DEFAULT_TTL_MS = 60_000;
export const DEFAULT_STALE_LOCK_MS = 60_000;
export const DEFAULT_LOCK_TIMEOUT_MS = 30_000;
export const DEFAULT_LOCK_POLL_MS = 25;

export const ALL_PROVIDERS = Object.freeze([
  "antigravity",
  "codex",
  "copilot",
  "deepseek",
  "openrouter",
]);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isProcessAlive(pid) {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function readLockMetadata(lockPath) {
  let st;
  try {
    st = fs.lstatSync(lockPath);
  } catch (err) {
    if (err?.code === "ENOENT") return { missing: true };
    throw err;
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`Refusing unsafe or symlinked collect lock: ${lockPath}`);
  }
  let raw = "";
  try {
    raw = fs.readFileSync(lockPath, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return { missing: true };
    throw err;
  }
  let parsed = null;
  if (raw.trim()) {
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null;
    }
  }
  return {
    missing: false,
    mtimeMs: st.mtimeMs,
    raw,
    parsed,
  };
}

function tryUnlinkIfUnchanged(lockPath, expectedRaw) {
  try {
    const cur = fs.lstatSync(lockPath);
    if (cur.isSymbolicLink() || !cur.isFile()) return false;
    const content = fs.readFileSync(lockPath, "utf8");
    if (content !== expectedRaw) return false;
    fs.unlinkSync(lockPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Acquire an atomic O_CREAT|O_EXCL single-flight lock with stale-lock recovery.
 */
export async function acquireSingleFlightLock(
  lockPath,
  {
    now = Date.now,
    staleLockMs = DEFAULT_STALE_LOCK_MS,
    timeoutMs = DEFAULT_LOCK_TIMEOUT_MS,
    pollMs = DEFAULT_LOCK_POLL_MS,
  } = {}
) {
  const token = crypto.randomUUID();
  const wallStartMs = Date.now();
  let waited = false;
  const openFlags =
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    fs.constants.O_WRONLY |
    (fs.constants.O_NOFOLLOW ?? 0);

  while (true) {
    assertSafeRegularPath(lockPath, "collect lock");
    let fd = null;
    try {
      fd = fs.openSync(lockPath, openFlags, 0o600);
      const payload = JSON.stringify({
        pid: process.pid,
        token,
        createdAtMs: now(),
      });
      fs.writeSync(fd, payload, 0, "utf8");
      fs.closeSync(fd);
      fd = null;

      let released = false;
      return {
        waited,
        release() {
          if (released) return;
          released = true;
          try {
            const info = readLockMetadata(lockPath);
            if (!info.missing && info.parsed?.token === token) {
              fs.unlinkSync(lockPath);
            }
          } catch {
            // Best-effort cleanup if lock already removed or inaccessible.
          }
        },
      };
    } catch (err) {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // Ignore close error.
        }
      }
      if (err?.code !== "EEXIST") {
        throw err;
      }

      waited = true;
      const meta = readLockMetadata(lockPath);
      if (meta.missing) {
        continue;
      }

      const ageMs = meta.parsed?.createdAtMs
        ? now() - Number(meta.parsed.createdAtMs)
        : Date.now() - meta.mtimeMs;
      const ownerDead =
        meta.parsed && typeof meta.parsed.pid === "number"
          ? !isProcessAlive(meta.parsed.pid)
          : Date.now() - meta.mtimeMs > 500;
      const expired = Number.isFinite(ageMs) && ageMs > staleLockMs;

      if (ownerDead || expired) {
        if (tryUnlinkIfUnchanged(lockPath, meta.raw)) {
          continue;
        }
      }

      if (Date.now() - wallStartMs >= timeoutMs) {
        throw new Error(
          `Timed out waiting for single-flight lock after ${timeoutMs}ms: ${lockPath}`
        );
      }

      await sleep(pollMs);
    }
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

function synthesizeCooldownSnapshot(provider, state) {
  return {
    ...normalizeSnapshot({
      provider,
      pool_id: `${provider}:default`,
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

        // Cooldown windows strictly block upstream retries, even when --fresh is set.
        if (state && state.retry_at_ms > currentNow) {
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
              cooldown_active: false,
              retry_at_ms: 0,
            })
          );
          continue;
        }

        // Serve fresh-enough cached snapshots within TTL unless --fresh was passed.
        if (
          !fresh &&
          cached.length > 0 &&
          currentNow - cached[0].fetched_at_ms < ttlMs
        ) {
          byProviderPools.set(
            p,
            annotateSnapshots(cached, {
              from_cache: true,
              coalesced: false,
              cooldown_active: false,
              retry_at_ms: 0,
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
        const results = await Promise.all(
          dueProviders.map(async ({ provider: p, previousFailures }) => {
            const runner = adapterMap[p];
            if (typeof runner !== "function") {
              return {
                provider: p,
                skipped: true,
                status: "skipped",
                error: null,
                retryAtMs: 0,
                retryReason: null,
                snapshots: [],
              };
            }
            try {
              const res = await runner({
                env,
                config,
                db,
                now,
                stateDir: resolvedStateDir,
                previousFailures,
              });
              return { provider: p, ...(res || {}) };
            } catch (err) {
              return {
                provider: p,
                skipped: false,
                status: "error",
                error: err?.message || String(err),
                retryAtMs: 0,
                retryReason: null,
                snapshots: [
                  normalizeSnapshot({
                    provider: p,
                    pool_id: `${p}:default`,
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
          })
        );

        for (const res of results) {
          const p = res.provider;
          const fetchedAtMs = now();

          if (res.skipped) {
            recordCollectorResult(db, {
              provider: p,
              status: "skipped",
              error: null,
              nowMs: fetchedAtMs,
              retryAtMs: 0,
              retryReason: null,
            });
            byProviderPools.set(p, []);
            continue;
          }

          const rawSnaps = Array.isArray(res.snapshots) ? res.snapshots : [];
          const normalizedSnaps = rawSnaps.map((s) => normalizeSnapshot(s));
          if (normalizedSnaps.length > 0) {
            saveSnapshots(db, normalizedSnaps, fetchedAtMs);
          }

          const status = res.status || (normalizedSnaps[0]?.raw_status ?? "ok");
          const retryAtMs = Number(res.retryAtMs || 0);
          recordCollectorResult(db, {
            provider: p,
            status,
            error: res.error ?? normalizedSnaps[0]?.error_message ?? null,
            nowMs: fetchedAtMs,
            retryAtMs,
            retryReason: res.retryReason ?? null,
          });

          const hydrated = normalizedSnaps.map((s) => ({
            ...s,
            fetched_at_ms: fetchedAtMs,
          }));
          byProviderPools.set(
            p,
            annotateSnapshots(hydrated, {
              from_cache: false,
              coalesced: false,
              cooldown_active: retryAtMs > fetchedAtMs,
              retry_at_ms: retryAtMs,
            })
          );
        }
      }

      const pools = [];
      for (const p of providersToCheck) {
        const list = byProviderPools.get(p) || [];
        pools.push(...list);
      }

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

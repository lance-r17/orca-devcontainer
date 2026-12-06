// HTTP server for :6771 (GET /, /health, /api/state; POST /mcp, /statusline/claude).

import http from "node:http";
import { ingestClaudeStatusLine } from "./adapters/claude.mjs";
import { collectQuota } from "./cache.mjs";
import {
  MAX_MCP_BATCH_SIZE,
  MAX_MCP_LINE_BYTES,
  QUOTA_VERSION,
  handleMcpMessage,
} from "./mcp.mjs";
import { sanitizeErrorMessage } from "./normalize.mjs";
import {
  VALID_TASK_SIZES,
  calibratePoolTaskDelta,
  evaluateRecommendation,
  validateTaskRole,
  validateTaskSize,
} from "./router.mjs";
import {
  defaultQuotaStateDir,
  getLatestSnapshots,
  getMonthlySpendUsd,
  listTaskRunsSince,
  listTelemetrySince,
  openQuotaStore,
  readQuotaConfig,
  withQuotaStore,
} from "./store.mjs";
import { renderDashboardHtml } from "./ui.mjs";

export const DEFAULT_QUOTA_PORT = 6771;
export const DEFAULT_QUOTA_HOST = "0.0.0.0";
export const MAX_MCP_HTTP_BODY_BYTES = MAX_MCP_LINE_BYTES; // 1 MiB
export const MAX_STATUSLINE_BODY_BYTES = 64 * 1024; // 64 KiB
export const HTTP_BODY_TIMEOUT_MS = 15_000;

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const HTML_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'";

function securityHeaders(extraHeaders = {}) {
  return {
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
    "Cache-Control": "no-store",
    ...extraHeaders,
  };
}

function sendJson(res, statusCode, data, extraHeaders = {}) {
  const payload = JSON.stringify(data);
  res.writeHead(
    statusCode,
    securityHeaders({
      "Content-Type": "application/json; charset=utf-8",
      ...extraHeaders,
    })
  );
  res.end(payload);
}

function sendHtml(res, statusCode, html) {
  res.writeHead(
    statusCode,
    securityHeaders({
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": HTML_CSP,
    })
  );
  res.end(html);
}

function redactPublicText(input, maxLen = 240) {
  if (input === null || input === undefined) return null;
  const cleaned = sanitizeErrorMessage(String(input), maxLen);
  if (!cleaned) return null;
  return cleaned.replace(EMAIL_RE, "[REDACTED_EMAIL]");
}

function sanitizePublicPool(pool) {
  return {
    provider: pool.provider,
    pool_id: pool.pool_id,
    pool_label: redactPublicText(pool.pool_label, 96) || pool.pool_id,
    account_label: null,
    source_tier: pool.source_tier,
    precision: pool.precision,
    w5: pool.w5 ? { ...pool.w5 } : null,
    w7: pool.w7 ? { ...pool.w7 } : null,
    w30: pool.w30 ? { ...pool.w30 } : null,
    win_5h_inactive: pool.win_5h_inactive ? 1 : 0,
    balance_amount: pool.balance_amount ?? null,
    balance_currency: pool.balance_currency ?? null,
    raw_status: pool.raw_status,
    error_message: redactPublicText(pool.error_message, 180),
    fetched_at_ms: pool.fetched_at_ms ?? null,
    from_cache: Boolean(pool.from_cache),
    coalesced: Boolean(pool.coalesced),
    cooldown_active: Boolean(pool.cooldown_active),
    retry_at_ms: Number(pool.retry_at_ms || 0),
    extra: pool.extra ? { ...pool.extra } : null,
  };
}

function sanitizePublicCollectors(collectors) {
  const out = {};
  for (const [provider, st] of Object.entries(collectors || {})) {
    if (!st || typeof st !== "object") continue;
    out[provider] = {
      last_attempt_at_ms: st.last_attempt_at_ms ?? null,
      last_success_at_ms: st.last_success_at_ms ?? null,
      last_status: st.last_status || "unknown",
      last_error: redactPublicText(st.last_error, 180),
      consecutive_failures: Number(st.consecutive_failures || 0),
      retry_at_ms: Number(st.retry_at_ms || 0),
      retry_reason: redactPublicText(st.retry_reason, 80),
      cooldown_active: Boolean(st.cooldown_active),
    };
  }
  return out;
}

/**
 * Reject untrusted cross-origin browser requests while permitting same-origin
 * requests and non-browser clients (CLI, curl, hooks) that omit Origin.
 */
export function isAllowedOrigin(req) {
  const originHeader = req.headers?.origin;
  if (originHeader === undefined) return true;
  const origin = Array.isArray(originHeader) ? originHeader[0] : originHeader;
  if (!origin || typeof origin !== "string") return false;
  const hostHeader = Array.isArray(req.headers?.host)
    ? req.headers.host[0]
    : req.headers?.host;
  if (!hostHeader || typeof hostHeader !== "string") return false;

  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return false;
  }
  return parsed.host.toLowerCase() === hostHeader.trim().toLowerCase();
}

function hasJsonContentType(req) {
  const raw = Array.isArray(req.headers?.["content-type"])
    ? req.headers["content-type"][0]
    : req.headers?.["content-type"];
  if (!raw || typeof raw !== "string") return false;
  const mediaType = raw.split(";")[0].trim().toLowerCase();
  return mediaType === "application/json";
}

function httpError(statusCode, message, { isJsonParseError = false } = {}) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.isJsonParseError = isJsonParseError;
  return err;
}

function readBoundedJsonBody(
  req,
  { maxBytes, timeoutMs = HTTP_BODY_TIMEOUT_MS }
) {
  return new Promise((resolve, reject) => {
    const contentLengthHeader = req.headers?.["content-length"];
    if (contentLengthHeader !== undefined) {
      const len = Number(
        Array.isArray(contentLengthHeader) ? contentLengthHeader[0] : contentLengthHeader
      );
      if (Number.isFinite(len) && len > maxBytes) {
        req.pause();
        reject(httpError(413, `Request body exceeds ${maxBytes} byte cap`));
        return;
      }
    }

    const chunks = [];
    let total = 0;
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      req.pause();
      reject(httpError(408, "Request body timed out"));
    }, timeoutMs);
    timer.unref?.();

    const cleanup = () => {
      clearTimeout(timer);
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("close", onClose);
    };

    const onClose = () => {
      if (settled || req.complete) return;
      settled = true;
      cleanup();
      reject(httpError(400, "Request aborted"));
    };

    const onData = (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        settled = true;
        cleanup();
        req.pause();
        reject(httpError(413, `Request body exceeds ${maxBytes} byte cap`));
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        reject(httpError(400, "Empty request body", { isJsonParseError: true }));
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(httpError(400, "Invalid JSON body", { isJsonParseError: true }));
      }
    };

    const onError = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(httpError(400, "Request read failed"));
    };

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("close", onClose);
  });
}

/**
 * Collect and sanitize live dashboard state (pools, calibrations, recommendation, ledger summary).
 */
export async function buildDashboardState({
  stateDir,
  fresh = false,
  size = "M",
  role = "coding",
  env = process.env,
  now = Date.now,
  adapters = null,
} = {}) {
  const validSize = validateTaskSize(size);
  const validRole = validateTaskRole(role);
  const config = readQuotaConfig(stateDir);

  const collected = await collectQuota({
    stateDir,
    fresh: Boolean(fresh),
    ttlMs: config.cache_ttl_ms,
    env,
    now,
    adapters,
  });

  const evalNowMs = Math.trunc(now());
  const sanitizedPools = collected.pools.map(sanitizePublicPool);
  const sanitizedCollectors = sanitizePublicCollectors(collected.collectors);

  return await withQuotaStore(stateDir, (db) => {
    const monthlySpendByProvider = {
      deepseek: getMonthlySpendUsd(db, "deepseek", evalNowMs),
      openrouter: getMonthlySpendUsd(db, "openrouter", evalNowMs),
    };
    const recommendation = evaluateRecommendation({
      pools: sanitizedPools,
      collectors: sanitizedCollectors,
      db,
      config,
      task_size: validSize,
      task_role: validRole,
      nowMs: evalNowMs,
      monthlySpendByProvider,
    });

    const calibrations = {};
    const poolIds = new Set(sanitizedPools.map((p) => p.pool_id));
    for (const defaultPid of [
      "antigravity:gemini",
      "antigravity:claude_gpt",
      "claude:default",
      "codex:default",
      "copilot:premium",
      "deepseek:api",
    ]) {
      poolIds.add(defaultPid);
    }
    for (const pid of poolIds) {
      const bySize = {};
      for (const s of VALID_TASK_SIZES) {
        bySize[s] = calibratePoolTaskDelta(db, pid, s, evalNowMs);
      }
      calibrations[pid] = bySize;
    }

    const sinceMs = evalNowMs - 30 * 86_400_000;
    const runs = listTaskRunsSince(db, sinceMs);
    const telemetry = listTelemetrySince(db, sinceMs);

    return {
      service: "quota-mcp",
      version: QUOTA_VERSION,
      collected_at_ms: collected.collected_at_ms,
      ttl_ms: collected.ttl_ms,
      fresh: Boolean(fresh),
      active_size: validSize,
      active_role: validRole,
      overflow_enabled: Boolean(config.overflow_api?.enabled),
      allow_degrade: Boolean(config.default_allow_degrade),
      pools: sanitizedPools,
      collectors: sanitizedCollectors,
      calibrations,
      recommendation,
      ledger_summary: {
        runs: runs.length,
        completed_runs: runs.filter((r) => r.finished_at_ms !== null).length,
        telemetry_rows: telemetry.length,
      },
    };
  });
}

function parseBoolParam(raw, name) {
  if (raw === null || raw === undefined || raw === "") return false;
  if (raw === "1" || raw === "true") return true;
  if (raw === "0" || raw === "false") return false;
  throw httpError(400, `Invalid query parameter '${name}': expected 0 or 1`);
}

/**
 * Create the Quota HTTP Server implementing GET /, /health, /api/state
 * and POST /mcp, /statusline/claude.
 */
export function createHttpServer({
  stateDir = null,
  env = process.env,
  now = Date.now,
  adapters = null,
  bodyTimeoutMs = HTTP_BODY_TIMEOUT_MS,
  maxMcpBodyBytes = MAX_MCP_HTTP_BODY_BYTES,
  maxStatusLineBodyBytes = MAX_STATUSLINE_BODY_BYTES,
} = {}) {
  const resolvedStateDir = stateDir || defaultQuotaStateDir(env);
  const initDb = openQuotaStore(resolvedStateDir);
  initDb.close();

  const mcpCtx = {
    stateDir: resolvedStateDir,
    env,
    now,
    adapters,
  };

  return http.createServer(async (req, res) => {
    try {
      const parsedUrl = new URL(req.url || "/", "http://127.0.0.1");
      const pathname = parsedUrl.pathname;

      if (pathname === "/health") {
        if (req.method !== "GET") {
          return sendJson(
            res,
            405,
            { error: "Method Not Allowed" },
            { Allow: "GET" }
          );
        }
        const db = openQuotaStore(resolvedStateDir);
        let poolsCount = 0;
        try {
          poolsCount = getLatestSnapshots(db).length;
        } finally {
          db.close();
        }
        return sendJson(res, 200, {
          ok: true,
          service: "quota-mcp",
          version: QUOTA_VERSION,
          pools: poolsCount,
        });
      }

      if (pathname === "/api/state") {
        if (req.method !== "GET") {
          return sendJson(
            res,
            405,
            { error: "Method Not Allowed" },
            { Allow: "GET" }
          );
        }
        if (!isAllowedOrigin(req)) {
          return sendJson(res, 403, { error: "Forbidden cross-origin request" });
        }
        const fresh = parseBoolParam(parsedUrl.searchParams.get("fresh"), "fresh");
        const sizeParam = parsedUrl.searchParams.get("size");
        const roleParam = parsedUrl.searchParams.get("role");
        let size = "M";
        let role = "coding";
        try {
          if (sizeParam) size = validateTaskSize(sizeParam);
          if (roleParam) role = validateTaskRole(roleParam);
        } catch {
          return sendJson(res, 400, {
            error:
              "Invalid query parameter: expected size (S|M|L|XL) and role (coding|reasoning|audit|design|fast)",
          });
        }
        const state = await buildDashboardState({
          stateDir: resolvedStateDir,
          fresh,
          size,
          role,
          env,
          now,
          adapters,
        });
        return sendJson(res, 200, state);
      }

      if (pathname === "/") {
        if (req.method !== "GET") {
          return sendJson(
            res,
            405,
            { error: "Method Not Allowed" },
            { Allow: "GET" }
          );
        }
        const sizeParam = parsedUrl.searchParams.get("size");
        const roleParam = parsedUrl.searchParams.get("role");
        let size = "M";
        let role = "coding";
        try {
          if (sizeParam) size = validateTaskSize(sizeParam);
        } catch {
          size = "M";
        }
        try {
          if (roleParam) role = validateTaskRole(roleParam);
        } catch {
          role = "coding";
        }
        const state = await buildDashboardState({
          stateDir: resolvedStateDir,
          fresh: false,
          size,
          role,
          env,
          now,
          adapters,
        });
        return sendHtml(res, 200, renderDashboardHtml(state));
      }

      if (pathname === "/mcp") {
        if (!isAllowedOrigin(req)) {
          return sendJson(res, 403, {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32000, message: "Forbidden cross-origin request" },
          });
        }
        if (req.method === "DELETE") {
          return sendJson(res, 200, { ok: true });
        }
        if (req.method !== "POST") {
          return sendJson(
            res,
            405,
            {
              jsonrpc: "2.0",
              id: null,
              error: {
                code: -32000,
                message: "Method Not Allowed: use POST /mcp for Streamable HTTP requests",
              },
            },
            { Allow: "POST, DELETE" }
          );
        }
        if (!hasJsonContentType(req)) {
          return sendJson(res, 415, {
            jsonrpc: "2.0",
            id: null,
            error: {
              code: -32600,
              message: "Unsupported Media Type: expected application/json",
            },
          });
        }

        let body;
        try {
          body = await readBoundedJsonBody(req, {
            maxBytes: maxMcpBodyBytes,
            timeoutMs: bodyTimeoutMs,
          });
        } catch (err) {
          const code = err?.statusCode || 400;
          const headers = code === 413 ? { Connection: "close" } : {};
          if (code === 400 && err?.isJsonParseError) {
            return sendJson(
              res,
              400,
              { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } },
              headers
            );
          }
          return sendJson(
            res,
            code,
            {
              jsonrpc: "2.0",
              id: null,
              error: {
                code: -32600,
                message: err?.message || "Invalid request",
              },
            },
            headers
          );
        }

        if (Array.isArray(body)) {
          if (body.length === 0) {
            return sendJson(res, 400, {
              jsonrpc: "2.0",
              id: null,
              error: { code: -32600, message: "Invalid empty JSON-RPC batch" },
            });
          }
          if (body.length > MAX_MCP_BATCH_SIZE) {
            return sendJson(res, 400, {
              jsonrpc: "2.0",
              id: null,
              error: {
                code: -32600,
                message: `Batch size exceeds maximum of ${MAX_MCP_BATCH_SIZE} requests`,
              },
            });
          }
          const replies = [];
          for (const msg of body) {
            const r = await handleMcpMessage(msg, mcpCtx);
            if (r) replies.push(r);
          }
          if (replies.length === 0) {
            res.writeHead(202, securityHeaders());
            res.end();
            return;
          }
          return sendJson(res, 200, replies);
        }

        const reply = await handleMcpMessage(body, mcpCtx);
        if (!reply) {
          res.writeHead(202, securityHeaders());
          res.end();
          return;
        }
        return sendJson(res, 200, reply);
      }

      if (pathname === "/statusline/claude") {
        if (!isAllowedOrigin(req)) {
          return sendJson(res, 403, { error: "Forbidden cross-origin request" });
        }
        if (req.method !== "POST") {
          return sendJson(
            res,
            405,
            { error: "Method Not Allowed" },
            { Allow: "POST" }
          );
        }
        if (!hasJsonContentType(req)) {
          return sendJson(res, 415, {
            error: "Unsupported Media Type: expected application/json",
          });
        }

        let body;
        try {
          body = await readBoundedJsonBody(req, {
            maxBytes: maxStatusLineBodyBytes,
            timeoutMs: bodyTimeoutMs,
          });
        } catch (err) {
          const code = err?.statusCode || 400;
          const headers = code === 413 ? { Connection: "close" } : {};
          return sendJson(
            res,
            code,
            { error: err?.message || "Invalid request" },
            headers
          );
        }

        try {
          await ingestClaudeStatusLine({
            stateDir: resolvedStateDir,
            payload: body,
            env,
            now,
          });
          return sendJson(res, 200, { ok: true });
        } catch (err) {
          const statusCode =
            typeof err?.statusCode === "number" ? err.statusCode : 500;
          return sendJson(res, statusCode, {
            error:
              statusCode === 400
                ? err?.message || "Invalid Claude statusLine payload"
                : "Failed to persist Claude statusLine telemetry",
          });
        }
      }

      return sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      const code = typeof err?.statusCode === "number" ? err.statusCode : 500;
      const msg =
        code >= 500
          ? "Internal server error"
          : redactPublicText(err?.message, 120) || "Bad request";
      return sendJson(res, code, { error: msg });
    }
  });
}

/**
 * Listen on host:port with bounded HTTP timeouts and graceful SIGINT/SIGTERM shutdown.
 */
export async function runHttpServer({
  stateDir = null,
  port = DEFAULT_QUOTA_PORT,
  host = DEFAULT_QUOTA_HOST,
  env = process.env,
  now = Date.now,
  adapters = null,
  installSignalHandlers = true,
} = {}) {
  const server = createHttpServer({ stateDir, env, now, adapters });
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 5_000;

  await new Promise((resolve, reject) => {
    const onError = (err) => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  process.stderr.write(
    `orca-quota listening on http://${host}:${actualPort} (UI: GET /, MCP: POST /mcp, statusLine: POST /statusline/claude)\n`
  );

  let closing = false;
  const close = () => {
    if (closing) return Promise.resolve();
    closing = true;
    return new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
  };

  const waitForClose = new Promise((resolve) => {
    const cleanupSignals = () => {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    };
    const onSignal = () => {
      cleanupSignals();
      void close().then(resolve);
    };
    if (installSignalHandlers) {
      process.once("SIGINT", onSignal);
      process.once("SIGTERM", onSignal);
    }
    server.once("close", () => {
      cleanupSignals();
      resolve();
    });
  });

  return { server, port: actualPort, close, waitForClose };
}

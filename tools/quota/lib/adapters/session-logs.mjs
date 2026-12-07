// Incremental JSONL session log scanner persisting strictly numeric telemetry and zero-PII exhaustion latches.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseTimestampMs } from "../normalize.mjs";
import {
  ALLOWED_CONFIG_PROVIDERS,
  clearStalePoolLatchesBefore,
  countTelemetryRows,
  deleteTelemetryForFile,
  getLogCursor,
  getPoolActivityMap,
  insertTelemetryRows,
  upsertLogCursor,
  upsertPoolLatch,
  upsertPoolSuccessActivity,
} from "../store.mjs";

const CHUNK_SIZE = 64 * 1024;
const MAX_LINE_BYTES = 4 * 1024 * 1024;
const MAX_ERROR_SCAN_CHARS = 2048;

const ALLOWED_LATCH_PROVIDER_SET = new Set(ALLOWED_CONFIG_PROVIDERS);
const TRANSIENT_ERROR_RE =
  /\b(?:500|502|503|504)\b|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|network error|timed?\s*out/i;
const EXPLICIT_QUOTA_CODE_RE =
  /exceeded_current_quota_error|usage_limit_reached|insufficient_quota|insufficient_balance/i;

// Approximate USD per 1M tokens when logs omit an explicit cost field.
const FALLBACK_RATES_PER_M = Object.freeze({
  default: { in: 3.0, out: 15.0, cacheRead: 0.3, cacheWrite: 3.75 },
  claude: { in: 3.0, out: 15.0, cacheRead: 0.3, cacheWrite: 3.75 },
  codex: { in: 2.0, out: 8.0, cacheRead: 0.5, cacheWrite: 0.0 },
  antigravity: { in: 1.25, out: 5.0, cacheRead: 0.3, cacheWrite: 0.0 },
  kimi: { in: 0.6, out: 2.5, cacheRead: 0.15, cacheWrite: 0.0 },
  deepseek: { in: 0.27, out: 1.1, cacheRead: 0.07, cacheWrite: 0.0 },
});

function nonNegInt(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : 0;
}

function nonNegFloat(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : 0;
}

function cleanLabel(value, fallback, maxLen = 128) {
  if (typeof value !== "string") return fallback;
  const cleaned = value.replace(/[\r\n\t\0]/g, "").trim();
  return cleaned ? cleaned.slice(0, maxLen) : fallback;
}

function normalizeTelemetryProvider(rawProvider, model, fallback) {
  const p = cleanLabel(rawProvider, "", 64).toLowerCase();
  const m = cleanLabel(model, "", 128).toLowerCase();
  if (p.includes("codex") || p === "openai" || p === "openai-codex") return "codex";
  if (p.includes("anthropic") || p.includes("claude")) return "claude";
  if (p.includes("gemini") || p.includes("google") || p.includes("antigravity")) {
    return "antigravity";
  }
  if (p.includes("kimi") || p.includes("moonshot")) return "kimi";
  if (p.includes("deepseek")) return "deepseek";
  if (p.includes("openrouter")) return "openrouter";
  if (p.includes("copilot")) return "copilot";
  if (p) return p;

  if (m.includes("claude")) return "claude";
  if (m.includes("gpt") || m.includes("codex") || /^o\d/.test(m)) return "codex";
  if (m.includes("gemini")) return "antigravity";
  if (m.includes("kimi") || m.includes("moonshot") || /^k[23](?:[._-]|$)/i.test(m)) {
    return "kimi";
  }
  if (m.includes("deepseek")) return "deepseek";
  return fallback;
}

function derivePoolId(provider, model) {
  const m = String(model || "").toLowerCase();
  if (provider === "antigravity") {
    if (m.includes("claude") || m.includes("gpt")) return "antigravity:claude_gpt";
    return "antigravity:gemini";
  }
  if (provider === "codex") return "codex:default";
  if (provider === "claude") return "claude:default";
  if (provider === "kimi") return "kimi:default";
  if (provider === "deepseek") return "deepseek:api";
  if (provider === "openrouter") return "openrouter:api";
  if (provider === "copilot") return "copilot:premium";
  return `${provider}:default`;
}

function estimateUsd(provider, { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens }) {
  const r = FALLBACK_RATES_PER_M[provider] || FALLBACK_RATES_PER_M.default;
  const usd =
    (inputTokens * r.in +
      outputTokens * r.out +
      cacheReadTokens * r.cacheRead +
      cacheWriteTokens * r.cacheWrite) /
    1_000_000;
  return Math.round(usd * 1_000_000) / 1_000_000;
}

function normalizeCodexSnapshot(raw) {
  if (!raw || typeof raw !== "object") return null;
  const inputTokens = nonNegInt(raw.input_tokens ?? raw.inputTokens);
  const cachedInputTokens = nonNegInt(
    raw.cached_input_tokens ?? raw.cache_read_input_tokens ?? raw.cachedInputTokens
  );
  const outputTokens = nonNegInt(raw.output_tokens ?? raw.outputTokens);
  const reasoningTokens = nonNegInt(
    raw.reasoning_output_tokens ?? raw.reasoningOutputTokens
  );
  const totalTokens = nonNegInt(raw.total_tokens ?? raw.totalTokens);
  return {
    inputTokens,
    cachedInputTokens,
    outputTokens,
    reasoningOutputTokens: reasoningTokens,
    totalTokens: totalTokens > 0 ? totalTokens : inputTokens + outputTokens,
  };
}

function subtractCodexSnapshot(cur, prev) {
  return {
    inputTokens: Math.max(cur.inputTokens - (prev?.inputTokens ?? 0), 0),
    cachedInputTokens: Math.max(
      cur.cachedInputTokens - (prev?.cachedInputTokens ?? 0),
      0
    ),
    outputTokens: Math.max(cur.outputTokens - (prev?.outputTokens ?? 0), 0),
    reasoningOutputTokens: Math.max(
      cur.reasoningOutputTokens - (prev?.reasoningOutputTokens ?? 0),
      0
    ),
    totalTokens: Math.max(cur.totalTokens - (prev?.totalTokens ?? 0), 0),
  };
}

function addCodexSnapshot(base, inc) {
  return {
    inputTokens: base.inputTokens + inc.inputTokens,
    cachedInputTokens: base.cachedInputTokens + inc.cachedInputTokens,
    outputTokens: base.outputTokens + inc.outputTokens,
    reasoningOutputTokens: base.reasoningOutputTokens + inc.reasoningOutputTokens,
    totalTokens: base.totalTokens + inc.totalTokens,
  };
}

function sanitizeParserState(state) {
  const clean = {};
  if (typeof state?.model === "string" && state.model.trim()) {
    clean.model = cleanLabel(state.model, "unknown", 128);
  }
  if (typeof state?.provider === "string" && state.provider.trim()) {
    clean.provider = cleanLabel(state.provider, "", 64);
  }
  if (state?.previousTotals && typeof state.previousTotals === "object") {
    clean.previousTotals = normalizeCodexSnapshot(state.previousTotals);
  }
  return clean;
}

function extractErrorString(value) {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") {
    return value.slice(0, MAX_ERROR_SCAN_CHARS);
  }
  if (typeof value === "object") {
    try {
      return JSON.stringify(value).slice(0, MAX_ERROR_SCAN_CHARS);
    } catch {
      return "";
    }
  }
  return String(value).slice(0, MAX_ERROR_SCAN_CHARS);
}

function extractContentText(content) {
  if (typeof content === "string") {
    return content.slice(0, MAX_ERROR_SCAN_CHARS);
  }
  if (!Array.isArray(content)) return "";
  const parts = [];
  let total = 0;
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    const text =
      typeof item.text === "string"
        ? item.text
        : typeof item.message === "string"
          ? item.message
          : "";
    if (!text) continue;
    const remaining = MAX_ERROR_SCAN_CHARS - total;
    if (remaining <= 0) break;
    const slice = text.slice(0, remaining);
    parts.push(slice);
    total += slice.length;
  }
  return parts.join(" ");
}

/**
 * Classify an in-memory error string into a strictly allowlisted `{ window_kind, reason_code }`,
 * ignoring transient 5xx/network/timeout errors so blips never trip an exhaustion latch.
 */
export function classifyQuotaErrorText(rawText) {
  if (typeof rawText !== "string" || !rawText.trim()) return null;
  const text = rawText.slice(0, MAX_ERROR_SCAN_CHARS);

  if (TRANSIENT_ERROR_RE.test(text) && !EXPLICIT_QUOTA_CODE_RE.test(text)) {
    return null;
  }

  if (
    /exceeded_current_quota_error|monthly usage limit|billing cycle|monthly quota/i.test(
      text
    )
  ) {
    return { window_kind: "w30", reason_code: "monthly_quota_exhausted" };
  }
  if (/weekly usage limit|7-day|weekly quota/i.test(text)) {
    return { window_kind: "w7", reason_code: "weekly_quota_exhausted" };
  }
  if (/usage_limit_reached|5-hour|five-hour/i.test(text)) {
    return { window_kind: "w5", reason_code: "window_5h_exhausted" };
  }
  if (/insufficient_quota|insufficient_balance/i.test(text)) {
    return { window_kind: "w30", reason_code: "insufficient_quota" };
  }
  return null;
}

/**
 * Parse a single JSONL line in memory into optional numeric telemetry, exhaustion latch signal,
 * and successful inference recovery timestamp (never retaining prompt or raw error text).
 */
export function extractLineSignals(
  source,
  line,
  parserState = {},
  { fallbackTimestampMs = Date.now() } = {}
) {
  const empty = { telemetry: null, latchEvent: null, successEvent: null };
  if (!line || typeof line !== "string") return empty;
  let obj;
  try {
    obj = JSON.parse(line);
  } catch {
    return empty;
  }
  if (!obj || typeof obj !== "object") return empty;

  const timestampMs =
    parseTimestampMs(obj.timestamp ?? obj.ts ?? obj.createdAt) ??
    Math.trunc(fallbackTimestampMs);

  // Track active Codex model/provider across turn_context records without keeping prompt text.
  if (source === "codex" && obj.type === "turn_context" && obj.payload) {
    const m = obj.payload.model ?? obj.payload.modelId;
    if (typeof m === "string" && m.trim()) {
      parserState.model = cleanLabel(m, "unknown", 128);
    }
    const p = obj.payload.provider;
    if (typeof p === "string" && p.trim()) {
      parserState.provider = cleanLabel(p, "", 64);
    }
    return empty;
  }

  // Codex quota/turn error records.
  if (
    source === "codex" &&
    ((obj.type === "event_msg" &&
      (obj.payload?.type === "error" || obj.payload?.type === "turn_aborted")) ||
      (obj.type === "response_item" &&
        obj.payload &&
        (obj.payload.status === "failed" || Boolean(obj.payload.error))))
  ) {
    const errText = [
      obj.payload?.error,
      obj.payload?.message,
      obj.payload?.reason,
      obj.error,
      obj.message,
    ]
      .map(extractErrorString)
      .filter(Boolean)
      .join(" ");
    const cls = classifyQuotaErrorText(errText);
    if (!cls) return empty;
    const model = cleanLabel(
      obj.payload?.model ?? obj.model ?? parserState.model,
      "codex-unknown",
      128
    );
    const provider = normalizeTelemetryProvider(
      obj.payload?.provider ?? obj.provider ?? parserState.provider,
      model,
      "codex"
    );
    if (!ALLOWED_LATCH_PROVIDER_SET.has(provider)) return empty;
    return {
      telemetry: null,
      latchEvent: {
        pool_id: derivePoolId(provider, model),
        provider,
        window_kind: cls.window_kind,
        reason_code: cls.reason_code,
        timestamp_ms: timestampMs,
      },
      successEvent: null,
    };
  }

  // Codex token_count event records.
  if (
    source === "codex" &&
    obj.type === "event_msg" &&
    obj.payload?.type === "token_count" &&
    obj.payload?.info
  ) {
    const info = obj.payload.info;
    const totalSnap = normalizeCodexSnapshot(info.total_token_usage);
    const lastSnap = normalizeCodexSnapshot(info.last_token_usage);
    let delta = null;
    if (totalSnap) {
      delta = subtractCodexSnapshot(totalSnap, parserState.previousTotals || null);
      parserState.previousTotals = totalSnap;
    } else if (lastSnap) {
      delta = lastSnap;
      parserState.previousTotals = parserState.previousTotals
        ? addCodexSnapshot(parserState.previousTotals, lastSnap)
        : lastSnap;
    }
    if (
      !delta ||
      delta.inputTokens + delta.outputTokens + delta.cachedInputTokens <= 0
    ) {
      return empty;
    }

    const model = cleanLabel(
      obj.payload.model ?? info.model ?? parserState.model,
      "codex-unknown",
      128
    );
    parserState.model = model;
    const rawProv = obj.payload.provider ?? info.provider;
    if (typeof rawProv === "string" && rawProv.trim()) {
      parserState.provider = cleanLabel(rawProv, "", 64);
    }
    const provider = normalizeTelemetryProvider(rawProv, model, "codex");
    const nonCachedInput = Math.max(
      0,
      delta.inputTokens - delta.cachedInputTokens
    );
    const explicitUsd = nonNegFloat(
      info.cost?.total ?? info.cost_usd ?? obj.payload.cost_usd
    );
    const estimatedUsd =
      explicitUsd > 0
        ? explicitUsd
        : estimateUsd(provider, {
            inputTokens: nonCachedInput,
            outputTokens: delta.outputTokens,
            cacheReadTokens: delta.cachedInputTokens,
            cacheWriteTokens: 0,
          });
    const poolId = derivePoolId(provider, model);

    return {
      telemetry: {
        timestamp_ms: timestampMs,
        provider,
        model,
        pool_id: poolId,
        turns: 1,
        input_tokens: nonCachedInput,
        output_tokens: delta.outputTokens,
        cache_read_tokens: delta.cachedInputTokens,
        cache_write_tokens: 0,
        estimated_usd: estimatedUsd,
      },
      latchEvent: null,
      successEvent:
        delta.outputTokens > 0 && ALLOWED_LATCH_PROVIDER_SET.has(provider)
          ? { pool_id: poolId, provider, timestamp_ms: timestampMs }
          : null,
    };
  }

  // Pi / Claude / generic assistant & error records.
  if (source === "pi" && obj.type === "model_change") {
    if (obj.modelId) {
      parserState.model = cleanLabel(obj.modelId, "unknown", 128);
    }
    if (obj.provider) {
      parserState.provider = cleanLabel(obj.provider, "", 64);
    }
    return empty;
  }

  const msg = obj.message && typeof obj.message === "object" ? obj.message : null;
  const isAssistant =
    (obj.type === "message" && msg?.role === "assistant") ||
    obj.type === "assistant" ||
    msg?.role === "assistant";
  const isStandaloneError =
    obj.type === "error" || (obj.type === "system" && obj.subtype === "api_error");

  if (!isAssistant && !isStandaloneError) {
    return empty;
  }

  const usage = msg?.usage ?? obj.usage;
  const hasUsage = Boolean(usage && typeof usage === "object");
  const inputTokens = hasUsage
    ? nonNegInt(usage.input ?? usage.inputTokens ?? usage.input_tokens)
    : 0;
  const outputTokens = hasUsage
    ? nonNegInt(usage.output ?? usage.outputTokens ?? usage.output_tokens)
    : 0;
  const cacheReadTokens = hasUsage
    ? nonNegInt(
        usage.cacheRead ??
          usage.cacheReadTokens ??
          usage.cache_read_input_tokens ??
          usage.cached_input_tokens
      )
    : 0;
  const cacheWriteTokens = hasUsage
    ? nonNegInt(
        usage.cacheWrite ??
          usage.cacheWriteTokens ??
          usage.cache_creation_input_tokens
      )
    : 0;

  const stopReason = String(
    msg?.stopReason ?? msg?.stop_reason ?? obj.stopReason ?? obj.stop_reason ?? ""
  )
    .trim()
    .toLowerCase();
  const hasExplicitErrorField = Boolean(
    msg?.errorMessage ||
      msg?.error_message ||
      msg?.error ||
      obj.errorMessage ||
      obj.error_message ||
      obj.error
  );
  const isErrorRecord =
    isStandaloneError ||
    stopReason === "error" ||
    obj.isApiErrorMessage === true ||
    msg?.isApiErrorMessage === true ||
    msg?.is_error === true ||
    obj.is_error === true ||
    obj.status === "error" ||
    msg?.status === "error" ||
    hasExplicitErrorField;

  const explicitModel = msg?.model ?? obj.model;
  const explicitProvider = msg?.provider ?? obj.provider;
  if (typeof explicitModel === "string" && explicitModel.trim()) {
    parserState.model = cleanLabel(explicitModel, `${source}-unknown`, 128);
  }
  if (typeof explicitProvider === "string" && explicitProvider.trim()) {
    parserState.provider = cleanLabel(explicitProvider, "", 64);
  }

  if (isErrorRecord) {
    const errCandidates = [
      msg?.errorMessage,
      msg?.error_message,
      msg?.error,
      obj.errorMessage,
      obj.error_message,
      obj.error,
      ...(isStandaloneError ? [obj.message] : []),
    ]
      .map(extractErrorString)
      .filter(Boolean);
    if (outputTokens === 0) {
      const contentText = extractContentText(msg?.content ?? obj.content);
      if (contentText) errCandidates.push(contentText);
    }
    const cls = classifyQuotaErrorText(errCandidates.join(" "));
    if (!cls) return empty;

    const model = cleanLabel(
      explicitModel ?? parserState.model,
      `${source}-unknown`,
      128
    );
    const provider = normalizeTelemetryProvider(
      explicitProvider ?? (!explicitModel ? parserState.provider : undefined),
      model,
      source
    );
    if (!ALLOWED_LATCH_PROVIDER_SET.has(provider)) return empty;
    return {
      telemetry: null,
      latchEvent: {
        pool_id: derivePoolId(provider, model),
        provider,
        window_kind: cls.window_kind,
        reason_code: cls.reason_code,
        timestamp_ms: timestampMs,
      },
      successEvent: null,
    };
  }

  if (!hasUsage || inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens <= 0) {
    return empty;
  }

  const model = cleanLabel(
    explicitModel ?? parserState.model,
    `${source}-unknown`,
    128
  );
  const provider = normalizeTelemetryProvider(
    explicitProvider ?? (!explicitModel ? parserState.provider : undefined),
    model,
    source
  );
  const explicitUsd = nonNegFloat(
    usage.cost?.total ?? usage.costUSD ?? obj.costUSD ?? obj.cost_usd
  );
  const estimatedUsd =
    explicitUsd > 0
      ? explicitUsd
      : estimateUsd(provider, {
          inputTokens,
          outputTokens,
          cacheReadTokens,
          cacheWriteTokens,
        });
  const poolId = derivePoolId(provider, model);

  return {
    telemetry: {
      timestamp_ms: timestampMs,
      provider,
      model,
      pool_id: poolId,
      turns: 1,
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      cache_read_tokens: cacheReadTokens,
      cache_write_tokens: cacheWriteTokens,
      estimated_usd: estimatedUsd,
    },
    latchEvent: null,
    successEvent:
      outputTokens > 0 && ALLOWED_LATCH_PROVIDER_SET.has(provider)
        ? { pool_id: poolId, provider, timestamp_ms: timestampMs }
        : null,
  };
}

/**
 * Parse a single JSONL line into strictly numeric telemetry (discarding all prompts/content).
 * Returns null if the line carries no usage counters.
 */
export function extractTelemetryFromLine(
  source,
  line,
  parserState = {},
  { fallbackTimestampMs = Date.now() } = {}
) {
  return extractLineSignals(source, line, parserState, { fallbackTimestampMs })
    .telemetry;
}

/**
 * Discover `.jsonl` session transcript files across pi, codex, and claude roots (skipping symlinks).
 * Strictly honors explicit `homeDir` without leaking to ambient host directories.
 */
export function discoverSessionFiles(homeDir = null, { env = null } = {}) {
  const explicitHome =
    typeof homeDir === "string" && homeDir.trim() !== ""
      ? path.resolve(homeDir)
      : null;
  const resolvedHome =
    explicitHome || path.resolve(env?.HOME || os.homedir());

  const piRoot =
    !explicitHome &&
    typeof env?.PI_CODING_AGENT_DIR === "string" &&
    env.PI_CODING_AGENT_DIR.trim()
      ? path.join(path.resolve(env.PI_CODING_AGENT_DIR), "sessions")
      : path.join(resolvedHome, ".pi", "agent", "sessions");
  const codexRoot =
    !explicitHome &&
    typeof env?.CODEX_HOME === "string" &&
    env.CODEX_HOME.trim()
      ? path.join(path.resolve(env.CODEX_HOME), "sessions")
      : path.join(resolvedHome, ".codex", "sessions");
  const claudeRoot =
    !explicitHome &&
    typeof env?.CLAUDE_CONFIG_DIR === "string" &&
    env.CLAUDE_CONFIG_DIR.trim()
      ? path.join(path.resolve(env.CLAUDE_CONFIG_DIR), "projects")
      : path.join(resolvedHome, ".claude", "projects");

  const roots = [
    { source: "pi", dir: piRoot },
    { source: "codex", dir: codexRoot },
    { source: "claude", dir: claudeRoot },
  ];

  const found = [];
  const walk = (source, dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(source, full);
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        found.push({ source, filePath: full });
      }
    }
  };

  for (const r of roots) {
    try {
      const st = fs.lstatSync(r.dir);
      if (st.isSymbolicLink() || !st.isDirectory()) continue;
    } catch {
      continue;
    }
    walk(r.source, r.dir);
  }

  return found;
}

function scanFileFromOffset(source, filePath, fileHash, startOffset, fileSize, mtimeMs, initialState) {
  const fd = fs.openSync(filePath, "r");
  const rows = [];
  const latchEvents = [];
  const successEvents = [];
  const state = sanitizeParserState(initialState);
  let fileOffset = startOffset;
  let pending = Buffer.alloc(0);
  let lastCommittedOffset = startOffset;
  let discardingOversizeLine = false;
  const readBuf = Buffer.allocUnsafe(CHUNK_SIZE);

  const handleParsedLine = (text, lineStartOffset) => {
    const signals = extractLineSignals(source, text, state, {
      fallbackTimestampMs: mtimeMs,
    });
    if (signals.telemetry) {
      rows.push({
        source,
        file_hash: fileHash,
        line_offset: lineStartOffset,
        ...signals.telemetry,
      });
    }
    if (signals.latchEvent) {
      latchEvents.push(signals.latchEvent);
    }
    if (signals.successEvent) {
      successEvents.push(signals.successEvent);
    }
  };

  try {
    while (fileOffset < fileSize) {
      const toRead = Math.min(CHUNK_SIZE, fileSize - fileOffset);
      const bytesRead = fs.readSync(fd, readBuf, 0, toRead, fileOffset);
      if (bytesRead <= 0) break;

      const chunk = readBuf.subarray(0, bytesRead);
      const baseChunkOffset = fileOffset;
      fileOffset += bytesRead;

      let pos = 0;
      while (pos < chunk.length) {
        const nlIdx = chunk.indexOf(0x0a, pos);
        if (nlIdx === -1) {
          const tail = chunk.subarray(pos);
          if (!discardingOversizeLine) {
            if (pending.length + tail.length > MAX_LINE_BYTES) {
              pending = Buffer.alloc(0);
              discardingOversizeLine = true;
            } else {
              pending = Buffer.concat([pending, tail]);
            }
          }
          break;
        }

        const lineEndOffset = baseChunkOffset + nlIdx + 1;
        if (discardingOversizeLine) {
          discardingOversizeLine = false;
          pending = Buffer.alloc(0);
          lastCommittedOffset = lineEndOffset;
          pos = nlIdx + 1;
          continue;
        }

        const slice = chunk.subarray(pos, nlIdx);
        const lineBuf = pending.length > 0 ? Buffer.concat([pending, slice]) : slice;
        const lineStartOffset = lineEndOffset - 1 - lineBuf.length;
        pending = Buffer.alloc(0);
        lastCommittedOffset = lineEndOffset;
        pos = nlIdx + 1;

        if (lineBuf.length > 0 && lineBuf.length <= MAX_LINE_BYTES) {
          handleParsedLine(lineBuf.toString("utf8"), lineStartOffset);
        }
      }
    }

    // Handle a complete JSON line at EOF without trailing newline.
    if (!discardingOversizeLine && pending.length > 0 && pending.length <= MAX_LINE_BYTES) {
      const text = pending.toString("utf8").trim();
      if (text) {
        let validJson = false;
        try {
          JSON.parse(text);
          validJson = true;
        } catch {
          validJson = false;
        }
        if (validJson) {
          handleParsedLine(text, lastCommittedOffset);
          lastCommittedOffset = fileOffset;
        }
      } else {
        lastCommittedOffset = fileOffset;
      }
    }
  } finally {
    fs.closeSync(fd);
  }

  return {
    rows,
    latchEvents,
    successEvents,
    newByteOffset: lastCommittedOffset,
    newState: sanitizeParserState(state),
  };
}

/**
 * Incrementally scan local agent session JSONL logs into `session_telemetry`, `log_cursors`,
 * `pool_latches`, and `pool_activity` (chronologically reconciling multi-file scans).
 */
export function syncSessionLogs({
  db,
  homeDir = null,
  env = process.env,
  now = Date.now,
} = {}) {
  if (!db) {
    throw new Error("syncSessionLogs requires an open SQLite store");
  }
  const hasExplicitHome = typeof homeDir === "string" && homeDir.trim() !== "";
  const resolvedHome = path.resolve(
    hasExplicitHome ? homeDir : env?.HOME || os.homedir()
  );
  const files = hasExplicitHome
    ? discoverSessionFiles(resolvedHome)
    : discoverSessionFiles(null, { env });

  let scannedFiles = 0;
  let updatedFiles = 0;
  let skippedFiles = 0;
  let truncatedFiles = 0;
  let rowsAdded = 0;

  const syncNowMs = Math.trunc(now());
  const existingActivity = getPoolActivityMap(db);
  const maxSuccessByPool = new Map();
  for (const [poolId, row] of existingActivity.entries()) {
    maxSuccessByPool.set(poolId, {
      pool_id: poolId,
      provider: row.provider,
      last_success_at_ms: row.last_success_at_ms,
    });
  }
  const dirtySuccessPools = new Set();
  const latchEventsByKey = new Map();

  for (const { source, filePath } of files) {
    let st;
    try {
      st = fs.lstatSync(filePath);
    } catch {
      continue;
    }
    if (st.isSymbolicLink() || !st.isFile()) continue;

    scannedFiles++;
    const mtimeMs = Math.trunc(st.mtimeMs);
    const fileSize = Math.trunc(st.size);
    const fileHash = crypto.createHash("sha256").update(filePath).digest("hex");
    const cursor = getLogCursor(db, filePath);

    if (
      cursor &&
      cursor.mtime_ms === mtimeMs &&
      cursor.file_size === fileSize &&
      cursor.byte_offset === fileSize
    ) {
      skippedFiles++;
      continue;
    }

    let startOffset = cursor ? cursor.byte_offset : 0;
    let initialState = {};
    if (cursor && fileSize < cursor.byte_offset) {
      truncatedFiles++;
      deleteTelemetryForFile(db, fileHash);
      startOffset = 0;
      initialState = {};
    } else if (cursor?.state_json) {
      try {
        initialState = JSON.parse(cursor.state_json);
      } catch {
        initialState = {};
      }
    }

    const { rows, latchEvents, successEvents, newByteOffset, newState } =
      scanFileFromOffset(
        source,
        filePath,
        fileHash,
        startOffset,
        fileSize,
        mtimeMs,
        initialState
      );

    const added = insertTelemetryRows(db, rows);
    rowsAdded += added;
    updatedFiles++;

    for (const ev of successEvents) {
      const prev = maxSuccessByPool.get(ev.pool_id);
      if (!prev || ev.timestamp_ms > prev.last_success_at_ms) {
        maxSuccessByPool.set(ev.pool_id, {
          pool_id: ev.pool_id,
          provider: ev.provider,
          last_success_at_ms: ev.timestamp_ms,
        });
        dirtySuccessPools.add(ev.pool_id);
      }
    }

    for (const ev of latchEvents) {
      const key = `${ev.pool_id}|${ev.window_kind}`;
      let list = latchEventsByKey.get(key);
      if (!list) {
        list = [];
        latchEventsByKey.set(key, list);
      }
      list.push(ev);
    }

    upsertLogCursor(db, {
      file_path: filePath,
      source,
      mtime_ms: mtimeMs,
      file_size: fileSize,
      byte_offset: newByteOffset,
      state_json:
        Object.keys(newState).length > 0 ? JSON.stringify(newState) : null,
      updated_at_ms: now(),
    });
  }

  let latchesUpserted = 0;
  let latchesCleared = 0;

  for (const poolId of dirtySuccessPools) {
    const info = maxSuccessByPool.get(poolId);
    if (!info) continue;
    upsertPoolSuccessActivity(db, {
      pool_id: poolId,
      provider: info.provider,
      last_success_at_ms: info.last_success_at_ms,
      updated_at_ms: syncNowMs,
    });
    latchesCleared += clearStalePoolLatchesBefore(
      db,
      poolId,
      info.last_success_at_ms
    );
  }

  for (const events of latchEventsByKey.values()) {
    const poolId = events[0].pool_id;
    const latestSuccess = maxSuccessByPool.get(poolId)?.last_success_at_ms ?? 0;
    const surviving = events
      .filter((ev) => ev.timestamp_ms >= latestSuccess)
      .sort((a, b) => a.timestamp_ms - b.timestamp_ms);
    if (surviving.length === 0) continue;

    const earliestTs = surviving[0].timestamp_ms;
    const latestEv = surviving[surviving.length - 1];
    upsertPoolLatch(db, {
      pool_id: latestEv.pool_id,
      window_kind: latestEv.window_kind,
      provider: latestEv.provider,
      reason_code: latestEv.reason_code,
      source: "session_log",
      first_latched_at_ms: earliestTs,
      latched_at_ms: latestEv.timestamp_ms,
      reset_at_ms: null,
      updated_at_ms: syncNowMs,
    });
    latchesUpserted++;
  }

  return {
    scanned_files: scannedFiles,
    updated_files: updatedFiles,
    skipped_files: skippedFiles,
    truncated_files: truncatedFiles,
    rows_added: rowsAdded,
    total_rows: countTelemetryRows(db),
    latches_upserted: latchesUpserted,
    latches_cleared: latchesCleared,
  };
}

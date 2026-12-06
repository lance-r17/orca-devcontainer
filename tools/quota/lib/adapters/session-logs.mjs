// Incremental JSONL session log scanner persisting strictly numeric telemetry only.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseTimestampMs } from "../normalize.mjs";
import {
  countTelemetryRows,
  deleteTelemetryForFile,
  getLogCursor,
  insertTelemetryRows,
  upsertLogCursor,
} from "../store.mjs";

const CHUNK_SIZE = 64 * 1024;
const MAX_LINE_BYTES = 4 * 1024 * 1024;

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
  if (state?.previousTotals && typeof state.previousTotals === "object") {
    clean.previousTotals = normalizeCodexSnapshot(state.previousTotals);
  }
  return clean;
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
  if (!line || typeof line !== "string") return null;
  let obj;
  try {
    obj = JSON.parse(line);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== "object") return null;

  const timestampMs =
    parseTimestampMs(obj.timestamp ?? obj.ts ?? obj.createdAt) ??
    Math.trunc(fallbackTimestampMs);

  // Track active Codex model across turn_context records without keeping prompt text.
  if (source === "codex" && obj.type === "turn_context" && obj.payload) {
    const m = obj.payload.model ?? obj.payload.modelId;
    if (typeof m === "string" && m.trim()) {
      parserState.model = cleanLabel(m, "unknown", 128);
    }
    return null;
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
      return null;
    }

    const model = cleanLabel(
      obj.payload.model ?? info.model ?? parserState.model,
      "codex-unknown",
      128
    );
    parserState.model = model;
    const provider = normalizeTelemetryProvider(
      obj.payload.provider ?? info.provider,
      model,
      "codex"
    );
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

    return {
      timestamp_ms: timestampMs,
      provider,
      model,
      pool_id: derivePoolId(provider, model),
      turns: 1,
      input_tokens: nonCachedInput,
      output_tokens: delta.outputTokens,
      cache_read_tokens: delta.cachedInputTokens,
      cache_write_tokens: 0,
      estimated_usd: estimatedUsd,
    };
  }

  // Pi / Claude / generic assistant usage records.
  if (source === "pi" && obj.type === "model_change" && obj.modelId) {
    parserState.model = cleanLabel(obj.modelId, "unknown", 128);
    return null;
  }

  const msg = obj.message && typeof obj.message === "object" ? obj.message : null;
  const isAssistant =
    (obj.type === "message" && msg?.role === "assistant") ||
    obj.type === "assistant" ||
    msg?.role === "assistant";
  if (!isAssistant) {
    return null;
  }

  const usage = msg?.usage ?? obj.usage;
  if (!usage || typeof usage !== "object") {
    return null;
  }

  const inputTokens = nonNegInt(
    usage.input ?? usage.inputTokens ?? usage.input_tokens
  );
  const outputTokens = nonNegInt(
    usage.output ?? usage.outputTokens ?? usage.output_tokens
  );
  const cacheReadTokens = nonNegInt(
    usage.cacheRead ??
      usage.cacheReadTokens ??
      usage.cache_read_input_tokens ??
      usage.cached_input_tokens
  );
  const cacheWriteTokens = nonNegInt(
    usage.cacheWrite ??
      usage.cacheWriteTokens ??
      usage.cache_creation_input_tokens
  );

  if (inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens <= 0) {
    return null;
  }

  const model = cleanLabel(
    msg?.model ?? obj.model ?? parserState.model,
    `${source}-unknown`,
    128
  );
  const provider = normalizeTelemetryProvider(
    msg?.provider ?? obj.provider,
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

  return {
    timestamp_ms: timestampMs,
    provider,
    model,
    pool_id: derivePoolId(provider, model),
    turns: 1,
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cache_read_tokens: cacheReadTokens,
    cache_write_tokens: cacheWriteTokens,
    estimated_usd: estimatedUsd,
  };
}

/**
 * Discover `.jsonl` session transcript files across pi, codex, and claude roots (skipping symlinks).
 */
export function discoverSessionFiles(homeDir) {
  const roots = [
    { source: "pi", dir: path.join(homeDir, ".pi", "agent", "sessions") },
    { source: "codex", dir: path.join(homeDir, ".codex", "sessions") },
    { source: "claude", dir: path.join(homeDir, ".claude", "projects") },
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
  const state = sanitizeParserState(initialState);
  let fileOffset = startOffset;
  let pending = Buffer.alloc(0);
  let lastCommittedOffset = startOffset;
  let discardingOversizeLine = false;
  const readBuf = Buffer.allocUnsafe(CHUNK_SIZE);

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
          const row = extractTelemetryFromLine(
            source,
            lineBuf.toString("utf8"),
            state,
            { fallbackTimestampMs: mtimeMs }
          );
          if (row) {
            rows.push({
              source,
              file_hash: fileHash,
              line_offset: lineStartOffset,
              ...row,
            });
          }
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
          const lineStartOffset = lastCommittedOffset;
          const row = extractTelemetryFromLine(source, text, state, {
            fallbackTimestampMs: mtimeMs,
          });
          if (row) {
            rows.push({
              source,
              file_hash: fileHash,
              line_offset: lineStartOffset,
              ...row,
            });
          }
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
    newByteOffset: lastCommittedOffset,
    newState: sanitizeParserState(state),
  };
}

/**
 * Incrementally scan local agent session JSONL logs into `session_telemetry` and `log_cursors`.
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
  const resolvedHome = path.resolve(homeDir || env.HOME || os.homedir());
  const files = discoverSessionFiles(resolvedHome);

  let scannedFiles = 0;
  let updatedFiles = 0;
  let skippedFiles = 0;
  let truncatedFiles = 0;
  let rowsAdded = 0;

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

    const { rows, newByteOffset, newState } = scanFileFromOffset(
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

  return {
    scanned_files: scannedFiles,
    updated_files: updatedFiles,
    skipped_files: skippedFiles,
    truncated_files: truncatedFiles,
    rows_added: rowsAdded,
    total_rows: countTelemetryRows(db),
  };
}

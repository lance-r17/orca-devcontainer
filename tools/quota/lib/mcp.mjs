// Pure JSON-RPC 2.0 MCP server and newline-delimited stdio transport for `quota`.

import { ALL_PROVIDERS, collectQuota } from "./cache.mjs";
import { sanitizeErrorMessage } from "./normalize.mjs";
import {
  VALID_HISTORY_GROUPS,
  VALID_RUN_OUTCOMES,
  VALID_TASK_ROLES,
  VALID_TASK_SIZES,
  getQuotaHistory,
  recommendQuota,
  recordRunFinish,
  recordRunStart,
} from "./router.mjs";
import { defaultQuotaStateDir, openQuotaStore } from "./store.mjs";

export const QUOTA_VERSION = "0.3.0";

export const SUPPORTED_PROTOCOLS = new Set([
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
]);

export const MAX_MCP_LINE_BYTES = 1024 * 1024; // 1 MiB bounded line limit
export const MAX_MCP_PAUSE_BYTES = 1024 * 1024; // 1 MiB pause watermark
export const MAX_MCP_BATCH_SIZE = 32;
export const MAX_MCP_PENDING_REQUESTS = 32;
export const MAX_MCP_QUEUED_BYTES = 2 * 1024 * 1024; // 2 MiB hard queued ceiling

export const TOOL_DEFS = [
  {
    name: "quota_status",
    description:
      "Inspect normalized 5h/7d/30d remaining quota percentages, precision tiers, and reset/cooldown timers across container LLM providers.",
    inputSchema: {
      type: "object",
      properties: {
        fresh: {
          type: "boolean",
          description:
            "Bypass the 60s snapshot cache (still respects active Retry-After cooldowns).",
        },
        provider: {
          type: "string",
          enum: [...ALL_PROVIDERS],
          description: "Optional single provider filter.",
        },
      },
    },
  },
  {
    name: "quota_recommend",
    description:
      "Run calibrated P75 shrinkage, Gate 1 hard headroom check, and Gate 2 expiry-aware anti-waste scoring (plus optional downgrade/overflow/defer) before launching an agent task.",
    inputSchema: {
      type: "object",
      properties: {
        task_size: {
          type: "string",
          enum: [...VALID_TASK_SIZES],
          description: "Discrete task tier: S, M, L, or XL.",
        },
        task_role: {
          type: "string",
          enum: [...VALID_TASK_ROLES],
          description:
            "Primary work profile: coding, reasoning, audit, design, or fast.",
        },
        preferred_agent: {
          type: "string",
          description:
            "Optional preferred provider or pool_id (honored only when Gate 1 headroom passes).",
        },
        allow_degrade: {
          type: "boolean",
          description:
            "Permit Level-1 model/effort downgrade when full-tier subscription pools lack headroom.",
        },
        caller: {
          type: "string",
          description: "Optional caller/bot identifier for audit trails.",
        },
      },
      required: ["task_size", "task_role"],
    },
  },
  {
    name: "quota_record_run",
    description:
      "Record task execution start (pre-run snapshot) or finish (post-run fresh snapshot, delta %, and crossed-window exclusion flag) in the Quota ledger.",
    inputSchema: {
      type: "object",
      properties: {
        phase: {
          type: "string",
          enum: ["start", "finish"],
          description: "Lifecycle phase: 'start' or 'finish'.",
        },
        run_id: {
          type: "string",
          description: "Unique identifier for the run.",
        },
        task_size: {
          type: "string",
          enum: [...VALID_TASK_SIZES],
          description: "Required for phase='start'.",
        },
        task_role: {
          type: "string",
          enum: [...VALID_TASK_ROLES],
          description: "Required for phase='start'.",
        },
        pool_id: {
          type: "string",
          description: "Target Quota pool ID (required for phase='start').",
        },
        model_id: {
          type: "string",
          description: "Target model identifier (required for phase='start').",
        },
        effort: {
          type: "string",
          description: "Optional effort level for phase='start'.",
        },
        caller: {
          type: "string",
          description: "Optional caller/bot identifier for phase='start'.",
        },
        outcome: {
          type: "string",
          enum: [...VALID_RUN_OUTCOMES],
          description: "Required for phase='finish'.",
        },
        total_tokens: {
          type: "integer",
          description: "Optional total token count for phase='finish'.",
        },
        window_kind: {
          type: "string",
          enum: ["5h", "7d", "30d", "w5", "w7", "w30"],
          description:
            "Optional exhausted window override for phase='finish' when outcome='usage_limited'.",
        },
        reset_at: {
          type: "string",
          description:
            "Optional ISO-8601 or epoch-ms reset timestamp for phase='finish'.",
        },
        reset_at_ms: {
          type: "integer",
          description:
            "Optional epoch-ms reset timestamp for phase='finish'.",
        },
      },
      required: ["phase", "run_id"],
    },
  },
  {
    name: "quota_history",
    description:
      "Summarize calibrated task run deltas, outcomes, and session telemetry spend over the recent window.",
    inputSchema: {
      type: "object",
      properties: {
        days: {
          type: "integer",
          description: "Lookback window in days (1-365, default 30).",
        },
        group_by: {
          type: "string",
          enum: [...VALID_HISTORY_GROUPS],
          description: "Grouping dimension: model, task_size, or day.",
        },
      },
    },
  },
];

function jsonRpcResult(id, result) {
  return { jsonrpc: "2.0", id, result };
}

function jsonRpcError(id, code, message, data) {
  const error = data === undefined ? { code, message } : { code, message, data };
  return { jsonrpc: "2.0", id: id ?? null, error };
}

function toolOk(payload) {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
  };
}

function toolFail(message) {
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: sanitizeErrorMessage(message) || "Tool execution failed",
      },
    ],
  };
}

async function executeTool(name, args, ctx) {
  const {
    stateDir,
    env = process.env,
    now = Date.now,
    adapters = null,
    syncLogs = null,
    homeDir = undefined,
  } = ctx;

  try {
    switch (name) {
      case "quota_status": {
        const res = await collectQuota({
          stateDir,
          fresh: Boolean(args?.fresh),
          provider: args?.provider ?? null,
          env,
          now,
          adapters,
          syncLogs,
          ...(homeDir !== undefined ? { homeDir } : {}),
        });
        return toolOk(res);
      }
      case "quota_recommend": {
        const res = await recommendQuota({
          stateDir,
          task_size: args?.task_size,
          task_role: args?.task_role,
          preferred_agent: args?.preferred_agent ?? null,
          allow_degrade: args?.allow_degrade,
          caller: args?.caller ?? null,
          env,
          now,
          adapters,
          syncLogs,
          ...(homeDir !== undefined ? { homeDir } : {}),
        });
        return toolOk(res);
      }
      case "quota_record_run": {
        const phase =
          typeof args?.phase === "string" ? args.phase.trim().toLowerCase() : "";
        if (phase === "start") {
          const res = await recordRunStart({
            stateDir,
            run_id: args?.run_id,
            task_size: args?.task_size,
            task_role: args?.task_role,
            pool_id: args?.pool_id,
            model_id: args?.model_id,
            effort: args?.effort ?? null,
            caller: args?.caller ?? null,
            env,
            now,
            adapters,
          });
          return toolOk(res);
        }
        if (phase === "finish") {
          const res = await recordRunFinish({
            stateDir,
            run_id: args?.run_id,
            outcome: args?.outcome,
            total_tokens: args?.total_tokens ?? null,
            window_kind: args?.window_kind ?? args?.window ?? null,
            reset_at: args?.reset_at_ms ?? args?.reset_at ?? null,
            env,
            now,
            adapters,
            syncLogs,
            ...(homeDir !== undefined ? { homeDir } : {}),
          });
          return toolOk(res);
        }
        return toolFail("Invalid phase: expected 'start' or 'finish'");
      }
      case "quota_history": {
        const res = await getQuotaHistory({
          stateDir,
          days: args?.days ?? 30,
          group_by: args?.group_by ?? "model",
          env,
          now,
        });
        return toolOk(res);
      }
      default: {
        const err = new Error(`Unknown tool: ${name}`);
        err.code = -32601;
        throw err;
      }
    }
  } catch (err) {
    if (typeof err?.code === "number" && err.code < 0) throw err;
    return toolFail(err?.message || String(err));
  }
}

/**
 * Process a single JSON-RPC 2.0 MCP message.
 * Returns null for notifications (messages without an `id`).
 */
export async function handleMcpMessage(msg, ctx = {}) {
  if (!msg || typeof msg !== "object" || Array.isArray(msg) || msg.jsonrpc !== "2.0") {
    return jsonRpcError(msg?.id ?? null, -32600, "Invalid JSON-RPC 2.0 request");
  }

  const isNotification = msg.id === undefined || msg.id === null;
  const method = msg.method;

  if (typeof method !== "string") {
    if (isNotification) return null;
    return jsonRpcError(msg.id, -32600, "Missing JSON-RPC method");
  }

  if (
    method === "notifications/initialized" ||
    method === "notifications/cancelled" ||
    method.startsWith("notifications/")
  ) {
    return null;
  }
  if (isNotification) return null;

  try {
    switch (method) {
      case "initialize": {
        const requested = msg.params?.protocolVersion;
        const protocolVersion = SUPPORTED_PROTOCOLS.has(requested)
          ? requested
          : "2025-03-26";
        return jsonRpcResult(msg.id, {
          protocolVersion,
          capabilities: {
            tools: {},
          },
          serverInfo: {
            name: "orca-quota",
            version: QUOTA_VERSION,
          },
          instructions:
            "Container Quota Broker (quota). Use quota_recommend before dispatching work, quota_record_run around execution, and quota_status / quota_history to inspect capacity.",
        });
      }
      case "ping": {
        return jsonRpcResult(msg.id, {});
      }
      case "tools/list": {
        return jsonRpcResult(msg.id, { tools: TOOL_DEFS });
      }
      case "tools/call": {
        const toolName = msg.params?.name;
        const args =
          msg.params?.arguments && typeof msg.params.arguments === "object"
            ? msg.params.arguments
            : {};
        if (!toolName || typeof toolName !== "string") {
          return jsonRpcError(msg.id, -32602, "Missing tool name");
        }
        const result = await executeTool(toolName, args, ctx);
        return jsonRpcResult(msg.id, result);
      }
      case "resources/list": {
        return jsonRpcResult(msg.id, { resources: [] });
      }
      case "prompts/list": {
        return jsonRpcResult(msg.id, { prompts: [] });
      }
      default: {
        return jsonRpcError(msg.id, -32601, `Method not found: ${method}`);
      }
    }
  } catch (err) {
    const code = typeof err?.code === "number" ? err.code : -32603;
    return jsonRpcError(
      msg.id,
      code,
      sanitizeErrorMessage(err?.message) || "Internal error"
    );
  }
}

/**
 * Start a bounded newline-delimited JSON-RPC 2.0 MCP server over stdin/stdout
 * with bounded input queuing, batch size limit, stdin pause/resume flow control,
 * and stdout backpressure handling. Resolves once input closes and all queued
 * requests and pending writes have drained cleanly.
 */
export function runStdioServer({
  stateDir = null,
  env = process.env,
  now = Date.now,
  adapters = null,
  syncLogs = null,
  homeDir = undefined,
  input = process.stdin,
  output = process.stdout,
  maxLineBytes = MAX_MCP_LINE_BYTES,
  maxBatchSize = MAX_MCP_BATCH_SIZE,
  maxPendingRequests = MAX_MCP_PENDING_REQUESTS,
  maxPauseBytes = null,
  maxQueuedBytes = MAX_MCP_QUEUED_BYTES,
  onBufferSample = null,
} = {}) {
  const resolvedStateDir = stateDir || defaultQuotaStateDir(env);
  // Ensure SQLite ledger exists cleanly before serving requests.
  const db = openQuotaStore(resolvedStateDir);
  db.close();

  const ctx = {
    stateDir: resolvedStateDir,
    env,
    now,
    adapters,
    syncLogs,
    ...(homeDir !== undefined ? { homeDir } : {}),
  };

  const effectivePauseBytes =
    typeof maxPauseBytes === "number" &&
    Number.isFinite(maxPauseBytes) &&
    maxPauseBytes > 0
      ? Math.min(Math.trunc(maxPauseBytes), maxQueuedBytes)
      : Math.min(
          MAX_MCP_PAUSE_BYTES,
          Math.max(1, Math.floor(maxQueuedBytes / 2))
        );

  const unreadChunks = [];
  let unreadBytes = 0;
  let pending = Buffer.alloc(0);
  let discardingOversize = false;
  const queue = [];
  let queuedBytes = 0;
  let inFlight = false;
  let inputPaused = false;
  let writingBackpressure = false;
  let inputEnded = false;
  let overflowClosed = false;
  let flushedEof = false;
  let pumping = false;
  let needsRepump = false;
  let settled = false;

  const totalBufferedBytes = () => unreadBytes + pending.length + queuedBytes;
  const sampleBuffer = () => {
    if (typeof onBufferSample === "function") {
      onBufferSample({
        unreadBytes,
        pendingBytes: pending.length,
        queuedBytes,
        totalBytes: totalBufferedBytes(),
      });
    }
  };

  const updateInputFlow = () => {
    if (settled || inputEnded || overflowClosed) return;
    const hasDrainableWork =
      writingBackpressure || inFlight || queue.length > 0;
    const saturated =
      writingBackpressure ||
      queue.length + (inFlight ? 1 : 0) >= maxPendingRequests ||
      (hasDrainableWork &&
        (unreadChunks.length > 0 || totalBufferedBytes() >= effectivePauseBytes));
    if (saturated && !inputPaused) {
      inputPaused = true;
      input.pause?.();
    } else if (!saturated && inputPaused) {
      inputPaused = false;
      input.resume?.();
    }
  };

  const extractIntoQueue = () => {
    while (
      !overflowClosed &&
      unreadChunks.length > 0 &&
      queue.length + (inFlight ? 1 : 0) < maxPendingRequests &&
      queuedBytes < maxQueuedBytes
    ) {
      const buf = unreadChunks[0];
      const nlIdx = buf.indexOf(0x0a);
      if (nlIdx === -1) {
        unreadChunks.shift();
        unreadBytes = Math.max(0, unreadBytes - buf.length);
        if (!discardingOversize) {
          if (pending.length + buf.length > maxLineBytes) {
            pending = Buffer.alloc(0);
            discardingOversize = true;
          } else {
            pending = pending.length > 0 ? Buffer.concat([pending, buf]) : buf;
          }
        }
        sampleBuffer();
        continue;
      }

      const slice = buf.subarray(0, nlIdx);
      const rest = buf.subarray(nlIdx + 1);
      if (rest.length > 0) {
        unreadChunks[0] = rest;
      } else {
        unreadChunks.shift();
      }
      unreadBytes = Math.max(0, unreadBytes - (nlIdx + 1));

      if (discardingOversize) {
        discardingOversize = false;
        pending = Buffer.alloc(0);
        queue.push({ kind: "oversize", bytes: 0 });
        sampleBuffer();
        continue;
      }

      if (pending.length + slice.length > maxLineBytes) {
        pending = Buffer.alloc(0);
        queue.push({ kind: "oversize", bytes: 0 });
        sampleBuffer();
        continue;
      }

      const fullBuf = pending.length > 0 ? Buffer.concat([pending, slice]) : slice;
      pending = Buffer.alloc(0);
      const lineText = fullBuf.toString("utf8");
      if (lineText.trim().length > 0 && queuedBytes + fullBuf.length <= maxQueuedBytes) {
        queue.push({ kind: "line", text: lineText, bytes: fullBuf.length });
        queuedBytes += fullBuf.length;
      }
      sampleBuffer();
    }

    if (!overflowClosed && unreadChunks.length === 0 && inputEnded && !flushedEof) {
      flushedEof = true;
      if (discardingOversize) {
        discardingOversize = false;
        pending = Buffer.alloc(0);
        queue.push({ kind: "oversize", bytes: 0 });
      } else if (pending.length > 0) {
        const fullBuf = pending;
        pending = Buffer.alloc(0);
        const tailText = fullBuf.toString("utf8");
        if (tailText.trim().length > 0 && queuedBytes + fullBuf.length <= maxQueuedBytes) {
          queue.push({ kind: "line", text: tailText, bytes: fullBuf.length });
          queuedBytes += fullBuf.length;
        }
      }
      sampleBuffer();
    }
  };

  const writeResponseAsync = async (payload) => {
    if (!payload) return;
    const data = `${JSON.stringify(payload)}\n`;
    const ok = output.write(data);
    if (ok) return;

    writingBackpressure = true;
    updateInputFlow();
    try {
      await new Promise((resWrite, rejWrite) => {
        const cleanupWrite = () => {
          output.off?.("drain", onDrain);
          output.off?.("close", onClose);
          output.off?.("error", onWriteErr);
        };
        const onDrain = () => {
          cleanupWrite();
          resWrite();
        };
        const onClose = () => {
          cleanupWrite();
          resWrite();
        };
        const onWriteErr = (err) => {
          cleanupWrite();
          rejWrite(err);
        };
        output.once?.("drain", onDrain);
        output.once?.("close", onClose);
        output.once?.("error", onWriteErr);
      });
    } finally {
      writingBackpressure = false;
      updateInputFlow();
    }
  };

  return new Promise((resolve, reject) => {
    const cleanupListeners = () => {
      input.off?.("data", onData);
      input.off?.("end", onEnd);
      input.off?.("error", onInputError);
      output.off?.("error", onOutputError);
    };

    const finishResolve = () => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      resolve();
    };

    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      reject(err);
    };

    const processQueueItem = async (item) => {
      if (item.kind === "queue_overflow") {
        await writeResponseAsync(
          jsonRpcError(null, -32600, `Queued input exceeds ${maxQueuedBytes} byte limit`)
        );
        finishResolve();
        return;
      }
      if (item.kind === "oversize") {
        await writeResponseAsync(
          jsonRpcError(null, -32600, `Request line exceeds ${maxLineBytes} byte limit`)
        );
        return;
      }

      let parsed;
      try {
        parsed = JSON.parse(item.text.trim());
      } catch {
        await writeResponseAsync(jsonRpcError(null, -32700, "Parse error"));
        return;
      }

      if (Array.isArray(parsed)) {
        if (parsed.length === 0) {
          await writeResponseAsync(
            jsonRpcError(null, -32600, "Invalid empty JSON-RPC batch")
          );
          return;
        }
        if (parsed.length > maxBatchSize) {
          await writeResponseAsync(
            jsonRpcError(
              null,
              -32600,
              `Batch size exceeds maximum of ${maxBatchSize} requests`
            )
          );
          return;
        }
        const responses = [];
        for (const el of parsed) {
          const res = await handleMcpMessage(el, ctx);
          if (res) responses.push(res);
        }
        if (responses.length > 0) {
          await writeResponseAsync(responses);
        }
        return;
      }

      const res = await handleMcpMessage(parsed, ctx);
      if (res) {
        await writeResponseAsync(res);
      }
    };

    const schedulePump = () => {
      if (settled) return;
      if (pumping) {
        needsRepump = true;
        return;
      }
      pumping = true;
      void (async () => {
        try {
          do {
            needsRepump = false;
            while (!settled) {
              extractIntoQueue();
              updateInputFlow();
              if (queue.length === 0) {
                if (inputEnded && unreadChunks.length === 0 && flushedEof) {
                  finishResolve();
                }
                break;
              }
              const item = queue.shift();
              if (item.bytes > 0) {
                queuedBytes = Math.max(0, queuedBytes - item.bytes);
                sampleBuffer();
              }
              inFlight = true;
              extractIntoQueue();
              updateInputFlow();
              try {
                await processQueueItem(item);
              } finally {
                inFlight = false;
              }
              extractIntoQueue();
              updateInputFlow();
            }
          } while (needsRepump && !settled);
        } catch (err) {
          finishReject(err);
        } finally {
          pumping = false;
        }
      })();
    };

    const onData = (chunk) => {
      if (settled || overflowClosed) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
      if (buf.length === 0) return;

      if (totalBufferedBytes() + buf.length > maxQueuedBytes) {
        overflowClosed = true;
        inputPaused = true;
        input.pause?.();
        input.off?.("data", onData);
        input.off?.("end", onEnd);
        unreadChunks.length = 0;
        unreadBytes = 0;
        pending = Buffer.alloc(0);
        discardingOversize = false;
        queue.length = 0;
        queuedBytes = 0;
        sampleBuffer();
        queue.push({ kind: "queue_overflow", bytes: 0 });
        schedulePump();
        return;
      }

      unreadChunks.push(buf);
      unreadBytes += buf.length;
      sampleBuffer();
      extractIntoQueue();
      updateInputFlow();
      schedulePump();
    };

    const onEnd = () => {
      if (overflowClosed) return;
      inputEnded = true;
      extractIntoQueue();
      schedulePump();
    };

    const onInputError = (err) => {
      finishReject(err);
    };

    const onOutputError = (err) => {
      if (!writingBackpressure) {
        finishReject(err);
      }
    };

    input.on("data", onData);
    input.once("end", onEnd);
    input.once("error", onInputError);
    output.on?.("error", onOutputError);
  });
}

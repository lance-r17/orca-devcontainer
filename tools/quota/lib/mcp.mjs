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

export const SUPPORTED_PROTOCOLS = new Set([
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
]);

export const MAX_MCP_LINE_BYTES = 1024 * 1024; // 1 MiB bounded line limit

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
            env,
            now,
            adapters,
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
            version: "0.2.0",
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
 * Start a bounded newline-delimited JSON-RPC 2.0 MCP server over stdin/stdout.
 * Resolves once input closes and all in-flight RPC messages have been answered.
 */
export function runStdioServer({
  stateDir = null,
  env = process.env,
  now = Date.now,
  adapters = null,
  input = process.stdin,
  output = process.stdout,
  maxLineBytes = MAX_MCP_LINE_BYTES,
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
  };

  let pending = Buffer.alloc(0);
  let discardingOversize = false;
  let chain = Promise.resolve();

  const writeResponse = (payload) => {
    if (!payload) return;
    output.write(`${JSON.stringify(payload)}\n`);
  };

  const enqueueLine = (lineText) => {
    const trimmed = lineText.trim();
    if (!trimmed) return;
    chain = chain.then(async () => {
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        writeResponse(jsonRpcError(null, -32700, "Parse error"));
        return;
      }

      if (Array.isArray(parsed)) {
        if (parsed.length === 0) {
          writeResponse(jsonRpcError(null, -32600, "Invalid empty JSON-RPC batch"));
          return;
        }
        const responses = [];
        for (const item of parsed) {
          const res = await handleMcpMessage(item, ctx);
          if (res) responses.push(res);
        }
        if (responses.length > 0) {
          writeResponse(responses);
        }
        return;
      }

      const res = await handleMcpMessage(parsed, ctx);
      if (res) {
        writeResponse(res);
      }
    });
  };

  const enqueueOversizeError = () => {
    chain = chain.then(() => {
      writeResponse(
        jsonRpcError(null, -32600, `Request line exceeds ${maxLineBytes} byte limit`)
      );
    });
  };

  return new Promise((resolve, reject) => {
    const onData = (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
      let pos = 0;

      while (pos < buf.length) {
        const nlIdx = buf.indexOf(0x0a, pos);
        if (nlIdx === -1) {
          const tail = buf.subarray(pos);
          if (!discardingOversize) {
            if (pending.length + tail.length > maxLineBytes) {
              pending = Buffer.alloc(0);
              discardingOversize = true;
            } else {
              pending = pending.length > 0 ? Buffer.concat([pending, tail]) : tail;
            }
          }
          break;
        }

        const slice = buf.subarray(pos, nlIdx);
        pos = nlIdx + 1;

        if (discardingOversize) {
          discardingOversize = false;
          pending = Buffer.alloc(0);
          enqueueOversizeError();
          continue;
        }

        if (pending.length + slice.length > maxLineBytes) {
          pending = Buffer.alloc(0);
          enqueueOversizeError();
          continue;
        }

        const fullBuf = pending.length > 0 ? Buffer.concat([pending, slice]) : slice;
        pending = Buffer.alloc(0);
        enqueueLine(fullBuf.toString("utf8"));
      }
    };

    const onEnd = () => {
      if (discardingOversize) {
        discardingOversize = false;
        pending = Buffer.alloc(0);
        enqueueOversizeError();
      } else if (pending.length > 0) {
        const tailText = pending.toString("utf8");
        pending = Buffer.alloc(0);
        enqueueLine(tailText);
      }

      chain.then(
        () => resolve(),
        (err) => reject(err)
      );
    };

    const onError = (err) => {
      reject(err);
    };

    input.on("data", onData);
    input.once("end", onEnd);
    input.once("error", onError);
  });
}

// Pure MCP (JSON-RPC 2.0) server core and stdio transport for the Knowledge Base.

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import {
  deleteDraft,
  getNote,
  getStatus,
  listTopics,
  promoteDraft,
  saveDraft,
  searchNotes,
} from "./store.mjs";
import {
  ingestYouTube,
  MAX_ALLOWED_ZOOMS,
  MAX_FOCUS_LENGTH,
} from "./youtube.mjs";

const SUPPORTED_PROTOCOLS = new Set([
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
]);

const READ_TOOL_DEFS = [
  {
    name: "kb_search",
    description:
      "Search the environment Knowledge Base for verified research notes, architecture findings, API quirks, and benchmarks before investigating from scratch.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Search keywords (empty string lists recent notes).",
        },
        domain: {
          type: "string",
          description: "Optional kebab-case domain filter.",
        },
        tag: {
          type: "string",
          description: "Optional tag filter.",
        },
        include_drafts: {
          type: "boolean",
          description:
            "Include unapproved staging drafts from drafts/ (writable sessions only).",
        },
        stale_only: {
          type: "boolean",
          description: "Return only notes past their review_after date.",
        },
        limit: {
          type: "integer",
          description: "Maximum results (1-100, default 10).",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "kb_get",
    description:
      "Read the full Markdown content, citations, related topics, and staleness status of a Knowledge Base note or staged draft.",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description:
            "Note identifier: '<domain>/<slug>', unique '<slug>', or 'draft:<slug>'.",
        },
      },
      required: ["id"],
    },
  },
  {
    name: "kb_list_topics",
    description:
      "List domains, tag counts, and canonical topic notes recorded in the Knowledge Base.",
    inputSchema: {
      type: "object",
      properties: {
        domain: { type: "string", description: "Optional domain filter." },
        tag: { type: "string", description: "Optional tag filter." },
        stale_only: {
          type: "boolean",
          description: "List only notes whose review_after date has passed.",
        },
      },
    },
  },
  {
    name: "kb_status",
    description:
      "Show Knowledge Base vault path, canonical note count, draft count, stale count, and Git status.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
];

const WRITE_TOOL_DEFS = [
  {
    name: "kb_save_draft",
    description:
      "Create or update a staged research draft in drafts/<slug>.md during iterative research rounds (excluded from canonical search until promoted).",
    inputSchema: {
      type: "object",
      properties: {
        slug: {
          type: "string",
          description: "Kebab-case draft filename stem (without .md).",
        },
        title: { type: "string", description: "Note title." },
        domain: {
          type: "string",
          description: "Target domain folder under notes/ (kebab-case).",
        },
        summary: {
          type: "string",
          description: "Concise 1-2 sentence takeaway.",
        },
        body: { type: "string", description: "Markdown synthesis body." },
        sources: {
          type: "array",
          items: { type: "string" },
          description: "Primary sources (URLs, docs, specs, or repo paths).",
        },
        tags: {
          type: "array",
          items: { type: "string" },
          description: "Search tags.",
        },
        confidence: {
          type: "string",
          enum: ["high", "medium", "low"],
          description: "Evidence confidence rating.",
        },
        review_after: {
          type: "string",
          description: "Optional YYYY-MM-DD date for volatile topics.",
        },
        related: {
          type: "array",
          items: { type: "string" },
          description: "Related '<domain>/<slug>' note IDs.",
        },
        open_questions: {
          type: "array",
          items: { type: "string" },
          description: "Remaining gaps or next research angles.",
        },
        target_slug: {
          type: "string",
          description:
            "Optional canonical target slug if updating a differently named topic.",
        },
      },
      required: ["slug", "title", "domain", "summary", "body", "sources"],
    },
  },
  {
    name: "kb_promote",
    description:
      "Promote an approved draft into canonical notes/<domain>/<slug>.md, update INDEX.md + FTS5 index, and commit to the vault Git repo. Call ONLY after explicit user sign-off.",
    inputSchema: {
      type: "object",
      properties: {
        slug: { type: "string", description: "Draft slug to promote." },
        domain: {
          type: "string",
          description: "Optional override for canonical domain folder.",
        },
        target_slug: {
          type: "string",
          description:
            "Optional override for canonical topic filename slug (updates existing living note in place).",
        },
        changelog_note: {
          type: "string",
          description: "Optional changelog line when updating an existing note.",
        },
      },
      required: ["slug"],
    },
  },
  {
    name: "kb_delete_draft",
    description: "Delete an abandoned research draft from drafts/.",
    inputSchema: {
      type: "object",
      properties: {
        slug: { type: "string", description: "Draft slug to delete." },
      },
      required: ["slug"],
    },
  },
  {
    name: "kb_ingest_youtube",
    description:
      "Ingest a public technical YouTube video using zero-scrape Two-Pass Zoom-In (metadata + local vault dedupe, low-res 0.5fps global index, and sequential high-res 1.0fps slide/code OCR). Returns structured claims, outbound links, and OCR slices without writing to the vault.",
    inputSchema: {
      type: "object",
      properties: {
        url: {
          type: "string",
          description:
            "Public YouTube video URL (youtube.com/watch?v=, youtu.be/, /live/, or /shorts/).",
        },
        focus: {
          type: "string",
          maxLength: MAX_FOCUS_LENGTH,
          description: "Optional <= 500 character focus angle for extraction.",
        },
        clip: {
          type: "string",
          description:
            "Optional explicit zoom range <start..end> (e.g. '120..180', '2m00s..3m00s', '02:00..03:00').",
        },
        max_zooms: {
          type: "integer",
          minimum: 0,
          maximum: MAX_ALLOWED_ZOOMS,
          description: "Maximum Pass 2 high-res zoom windows (0-12, default 4).",
        },
        model: {
          type: "string",
          description: "Optional Gemini model override (default gemini-flash-latest).",
        },
      },
      required: ["url"],
    },
  },
];

const WRITE_TOOL_NAMES = new Set(WRITE_TOOL_DEFS.map((t) => t.name));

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
    content: [{ type: "text", text: String(message) }],
  };
}

async function executeTool(
  kbRoot,
  name,
  args,
  { canWrite, youtubeOptions = undefined } = {}
) {
  if (WRITE_TOOL_NAMES.has(name) && !canWrite) {
    const err = new Error(
      "Unauthorized: read-only MCP endpoint requires Bearer KB_MCP_TOKEN for write operations"
    );
    err.code = -32001;
    throw err;
  }

  try {
    switch (name) {
      case "kb_search": {
        const results = searchNotes(kbRoot, {
          query: args?.query ?? "",
          domain: args?.domain ?? "",
          tag: args?.tag ?? "",
          includeDrafts: canWrite ? Boolean(args?.include_drafts) : false,
          staleOnly: Boolean(args?.stale_only),
          limit: args?.limit ?? 10,
        });
        return toolOk({ count: results.length, results });
      }
      case "kb_get": {
        const requestedId = String(args?.id ?? "").trim();
        if (!canWrite && requestedId.startsWith("draft:")) {
          return toolFail(
            "Draft notes are not accessible on the unauthenticated read-only MCP endpoint"
          );
        }
        const note = getNote(kbRoot, requestedId);
        return toolOk(note);
      }
      case "kb_list_topics": {
        const listed = listTopics(kbRoot, {
          domain: args?.domain ?? "",
          tag: args?.tag ?? "",
          staleOnly: Boolean(args?.stale_only),
        });
        return toolOk(listed);
      }
      case "kb_status": {
        return toolOk(getStatus(kbRoot));
      }
      case "kb_save_draft": {
        const saved = saveDraft(kbRoot, args || {});
        return toolOk(saved);
      }
      case "kb_promote": {
        const promoted = promoteDraft(kbRoot, {
          slug: args?.slug,
          domain: args?.domain ?? "",
          targetSlug: args?.target_slug ?? "",
          changelogNote: args?.changelog_note ?? "",
        });
        return toolOk(promoted);
      }
      case "kb_delete_draft": {
        const deleted = deleteDraft(kbRoot, args?.slug);
        return toolOk(deleted);
      }
      case "kb_ingest_youtube": {
        const url = args?.url;
        if (typeof url !== "string" || !url.trim()) {
          return toolFail("Missing required parameter: url");
        }
        const maxZooms = args?.max_zooms;
        if (
          maxZooms !== undefined &&
          (!Number.isInteger(maxZooms) || maxZooms < 0 || maxZooms > MAX_ALLOWED_ZOOMS)
        ) {
          return toolFail(
            `Invalid max_zooms: expected integer between 0 and ${MAX_ALLOWED_ZOOMS}`
          );
        }
        // Forward only whitelisted MCP fields so callers cannot inject keys or endpoints.
        const ingested = await ingestYouTube(url, {
          ...(youtubeOptions || {}),
          kbRoot,
          focus: args?.focus,
          clip: args?.clip,
          maxZooms,
          model: args?.model,
        });
        return toolOk(ingested);
      }
      default: {
        const err = new Error(`Unknown tool: ${name}`);
        err.code = -32601;
        throw err;
      }
    }
  } catch (err) {
    if (typeof err.code === "number" && err.code < 0) throw err;
    return toolFail(err.message);
  }
}

function listResources(kbRoot) {
  const topics = listTopics(kbRoot);
  const resources = [
    {
      uri: "kb://index",
      name: "Knowledge Base Index",
      description: "Markdown index of all canonical Knowledge Base topic notes.",
      mimeType: "text/markdown",
    },
  ];
  for (const note of topics.notes) {
    resources.push({
      uri: `kb://note/${note.id}`,
      name: note.title,
      description: note.summary,
      mimeType: "text/markdown",
    });
  }
  return { resources };
}

function readResource(kbRoot, uri) {
  if (uri === "kb://index") {
    const status = getStatus(kbRoot);
    const indexPath = path.join(status.kbRoot, "INDEX.md");
    const text = fs.existsSync(indexPath)
      ? fs.readFileSync(indexPath, "utf8")
      : "";
    return {
      contents: [{ uri, mimeType: "text/markdown", text }],
    };
  }
  if (typeof uri === "string" && uri.startsWith("kb://note/")) {
    const id = uri.slice("kb://note/".length);
    if (!id || id.startsWith("draft:")) {
      const err = new Error(`Unsupported resource URI: ${uri}`);
      err.code = -32602;
      throw err;
    }
    const status = getStatus(kbRoot);
    const note = getNote(status.kbRoot, id);
    const filePath = path.join(status.kbRoot, note.rel_path);
    const text = fs.readFileSync(filePath, "utf8");
    return {
      contents: [{ uri, mimeType: "text/markdown", text }],
    };
  }
  const err = new Error(`Resource not found: ${uri}`);
  err.code = -32602;
  throw err;
}

/**
 * Process a single JSON-RPC 2.0 MCP message.
 * Returns null for notifications (messages without an `id`).
 */
export async function handleMcpMessage(
  kbRoot,
  msg,
  { canWrite = false, youtubeOptions = undefined } = {}
) {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") {
    return jsonRpcError(msg?.id ?? null, -32600, "Invalid JSON-RPC 2.0 request");
  }

  const isNotification = msg.id === undefined || msg.id === null;
  const method = msg.method;

  if (typeof method !== "string") {
    if (isNotification) return null;
    return jsonRpcError(msg.id, -32600, "Missing JSON-RPC method");
  }

  // Notifications require no response payload.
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
            resources: {},
          },
          serverInfo: {
            name: "orca-kb",
            version: "0.1.0",
          },
          instructions:
            "Environment Knowledge Base (kb). Use kb_search and kb_get to reuse verified research before investigating externally.",
        });
      }
      case "ping": {
        return jsonRpcResult(msg.id, {});
      }
      case "tools/list": {
        const tools = canWrite
          ? [...READ_TOOL_DEFS, ...WRITE_TOOL_DEFS]
          : [...READ_TOOL_DEFS];
        return jsonRpcResult(msg.id, { tools });
      }
      case "tools/call": {
        const toolName = msg.params?.name;
        const args = msg.params?.arguments || {};
        if (!toolName || typeof toolName !== "string") {
          return jsonRpcError(msg.id, -32602, "Missing tool name");
        }
        const result = await executeTool(kbRoot, toolName, args, {
          canWrite,
          youtubeOptions,
        });
        return jsonRpcResult(msg.id, result);
      }
      case "resources/list": {
        return jsonRpcResult(msg.id, listResources(kbRoot));
      }
      case "resources/read": {
        const uri = msg.params?.uri;
        if (!uri) return jsonRpcError(msg.id, -32602, "Missing resource uri");
        return jsonRpcResult(msg.id, readResource(kbRoot, uri));
      }
      case "prompts/list": {
        return jsonRpcResult(msg.id, { prompts: [] });
      }
      default: {
        return jsonRpcError(msg.id, -32601, `Method not found: ${method}`);
      }
    }
  } catch (err) {
    const code = typeof err.code === "number" ? err.code : -32603;
    return jsonRpcError(msg.id, code, err.message || "Internal error");
  }
}

/**
 * Start a newline-delimited JSON-RPC 2.0 MCP server over stdin/stdout (full read+write).
 * Serializes lines through a sequential promise queue so async tools never interleave out of order.
 */
export function runStdioServer(
  kbRoot,
  { input = process.stdin, output = process.stdout, youtubeOptions = undefined } = {}
) {
  const rl = readline.createInterface({
    input,
    crlfDelay: Infinity,
    terminal: false,
  });

  const processLine = async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      output.write(
        JSON.stringify(jsonRpcError(null, -32700, "Parse error")) + "\n"
      );
      return;
    }

    if (Array.isArray(parsed)) {
      const responses = [];
      for (const item of parsed) {
        const reply = await handleMcpMessage(kbRoot, item, {
          canWrite: true,
          youtubeOptions,
        });
        if (reply) responses.push(reply);
      }
      if (responses.length > 0) {
        output.write(JSON.stringify(responses) + "\n");
      }
      return;
    }

    const res = await handleMcpMessage(kbRoot, parsed, {
      canWrite: true,
      youtubeOptions,
    });
    if (res) {
      output.write(JSON.stringify(res) + "\n");
    }
  };

  let queue = Promise.resolve();

  rl.on("line", (line) => {
    queue = queue
      .then(() => processLine(line))
      .catch((err) => {
        output.write(
          JSON.stringify(
            jsonRpcError(null, -32603, err?.message || "Internal error")
          ) + "\n"
        );
      });
  });

  rl.done = new Promise((resolve) => {
    rl.on("close", () => {
      queue.then(resolve, resolve);
    });
  });

  return rl;
}

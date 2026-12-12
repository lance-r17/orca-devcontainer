// CLI entrypoint for `kb` — Knowledge Base manager, MCP server, and Web Reader.

import fs from "node:fs";
import path from "node:path";
import {
  assertStateDirOutsideVault,
  defaultKbStateDir,
} from "../lib/http-env.mjs";
import { runHttpServer } from "../lib/http.mjs";
import { runStdioServer } from "../lib/mcp.mjs";
import { runSetup } from "../lib/setup.mjs";
import {
  configureRemote,
  defaultKbRoot,
  deleteDraft,
  getNote,
  getStatus,
  initVault,
  listDrafts,
  listTopics,
  promoteDraft,
  reindexVault,
  saveDraft,
  searchNotes,
} from "../lib/store.mjs";
import {
  formatTimestamp,
  ingestYouTube,
  MAX_FOCUS_LENGTH,
  readPublicFocusFile,
  validatePublicFocusText,
} from "../lib/youtube.mjs";

const USAGE = `kb — environment Knowledge Base & research manager

Usage:
  kb init                                  Initialize the Knowledge Base vault
  kb status [--json]                       Show vault counts, path, and Git status
  kb search <query> [--domain X] [--tag Y] [--drafts] [--stale] [--limit N] [--json]
  kb get <domain/slug|slug|draft:slug> [--json]
  kb topics [--domain X] [--tag Y] [--stale] [--json]
  kb drafts [--json]
  kb save-draft <slug> [--stdin | --title T --domain D --summary S --body B --source U ...] [--json]
  kb promote <slug> [--domain D] [--into <slug>] [--note "..."] [--json]
  kb delete-draft <slug> [--json]
  kb ingest-youtube <url> [--focus "..."] [--focus-file <path>] [--clip <start..end>] [--max-zooms N] [--model M] [--json]
  kb reindex [--json]                      Rebuild INDEX.md and SQLite FTS5 from Markdown
  kb remote <set <url> | create-github [name] | push> [--json]
  kb setup [--skip-web] [--port 6770] [--json]
  kb mcp                                   Run stdio MCP server (read+write)
  kb serve [--port 6770] [--host 0.0.0.0] [--root <dir>] [--state-dir <dir>]  Run Streamable HTTP MCP (/mcp) + Web Reader (/)

YouTube Ingestion Privacy & Limits:
  Uploads to Gemini ONLY: https://www.youtube.com/watch?v=<videoId>, generic schema prompt,
  and optional bounded public focus (<= ${MAX_FOCUS_LENGTH} chars).
  --focus-file <path> uploads that public .txt/.md file (<= 2048 bytes) verbatim as the focus
  prompt and must reside inside the designated public-input directory
  (\${TMPDIR:-/tmp}/kb-public-focus, overridable via KB_PUBLIC_FOCUS_DIR to a dedicated
  non-workspace, non-vault, non-Git directory). Paths outside it, symlinks, workspace/vault/Git
  paths, dotfiles, credential/system dirs, code files, and secret markers are rejected fail-closed
  before opening.
  If YouTube Data API v3 falls back to oEmbed, durationSec is unknown and Pass 1 sends one
  unchunked request over the full video (--clip only affects Pass 2 high-res OCR zoom windows,
  not Pass 1). Enable YouTube Data API v3 on your Google Cloud project or set YOUTUBE_API_KEY to
  restore exact duration detection, > 120m Pass 1 chunking, chapters, and description links.
`;

const FORBIDDEN_SECRET_FLAGS = new Set([
  "api-key",
  "gemini-api-key",
  "youtube-api-key",
  "token",
  "mcp-token",
  "kb-mcp-token",
]);

function validateDirFlag(raw, flagName) {
  if (typeof raw !== "string") {
    throw new Error(`Flag ${flagName} requires a non-empty directory path`);
  }
  if (!raw || raw.trim() === "") {
    throw new Error(`Flag ${flagName} requires a non-empty directory path`);
  }
  // oxlint-disable-next-line no-control-regex -- intentional ASCII control-char rejection
  if (/[\x00-\x1f\x7f]/.test(raw)) {
    throw new Error(`Flag ${flagName} must not contain control characters`);
  }
  const resolved = path.resolve(raw);
  if (resolved === "/") {
    throw new Error(`Flag ${flagName} must not point to '/'`);
  }
  return resolved;
}

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  const multi = new Set(["tag", "source", "related", "question"]);
  const booleanFlags = new Set([
    "json",
    "drafts",
    "stale",
    "skip-web",
    "stdin",
    "help",
  ]);

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const eqIdx = arg.indexOf("=");
      const key = eqIdx === -1 ? arg.slice(2) : arg.slice(2, eqIdx);
      if (FORBIDDEN_SECRET_FLAGS.has(key.toLowerCase())) {
        throw new Error(
          `Refusing --${key} on command-line argv: set credentials in environment, $KB_STATE/http.env (0600), or use \`pi auth login google --api-key\`.`
        );
      }
      if (booleanFlags.has(key)) {
        if (eqIdx !== -1) {
          throw new Error(`Boolean flag --${key} does not take a value`);
        }
        flags[key] = true;
      } else {
        const val = eqIdx === -1 ? argv[++i] : arg.slice(eqIdx + 1);
        if (val === undefined) {
          throw new Error(`Flag --${key} requires a value`);
        }
        if (multi.has(key)) {
          if (!flags[key]) flags[key] = [];
          flags[key].push(val);
        } else {
          flags[key] = val;
        }
      }
    } else if (arg === "-h") {
      flags.help = true;
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
}

function formatIngestYouTubeHuman(d) {
  const lines = [
    `Title:    ${d.metadata.title || "(untitled)"}`,
    `Channel:  ${d.metadata.channelTitle || "(unknown)"}`,
    `URL:      ${d.canonicalUrl}`,
    `Duration: ${
      Number.isFinite(d.metadata.durationSec)
        ? `${formatTimestamp(d.metadata.durationSec)} (${d.metadata.durationSec}s)`
        : "unknown"
    } | Metadata: ${d.metadata.source} | Model: ${d.model}`,
    "",
    "Executive Thesis:",
    d.pass1.executiveThesis || "(none)",
  ];

  if (d.relatedKbMatches.length > 0) {
    lines.push("", "Related Knowledge Vault Matches:");
    for (const m of d.relatedKbMatches) {
      lines.push(
        `- [${m.status}] ${m.id} — ${m.title}${m.stale ? " [STALE]" : ""}`
      );
    }
  }

  if (d.metadata.outboundLinks.length > 0) {
    lines.push("", "Outbound Links:");
    for (const u of d.metadata.outboundLinks) {
      lines.push(`- ${u}`);
    }
  }

  if (d.pass1.speakerClaims.length > 0) {
    lines.push("", "Video Claims:");
    for (const c of d.pass1.speakerClaims) {
      lines.push(`- [${c.timestamp}] (${c.kind}) ${c.claim}`);
    }
  }

  if (d.pass1.mentionedArtifacts.length > 0) {
    lines.push("", `Mentioned Artifacts: ${d.pass1.mentionedArtifacts.join(", ")}`);
  }

  lines.push(
    "",
    `Pass 2 Zoom-In (${d.pass2.zoomStatus}, ${d.pass2.zoomSlices.length}/${d.pass2.plannedWindows.length} slices):`
  );
  for (const s of d.pass2.zoomSlices) {
    lines.push(`- [${s.startTimestamp}..${s.endTimestamp}] ${s.summary}`);
    for (const item of s.slidesAndCode) {
      lines.push(
        `  * [${item.timestamp}] ${item.title ? `${item.title}: ` : ""}${item.visualTakeaway}`
      );
    }
  }

  const logicalRequests = d.usageMetadata.requests?.total ?? 0;
  const httpAttempts = d.usageMetadata.httpAttempts?.total ?? logicalRequests;
  lines.push(
    "",
    `Token Usage: prompt=${d.usageMetadata.promptTokenCount}, candidates=${d.usageMetadata.candidatesTokenCount}, total=${d.usageMetadata.totalTokenCount} (logical requests: ${logicalRequests}, HTTP attempts: ${httpAttempts})`
  );

  if (d.warnings.length > 0) {
    lines.push("", "Warnings:");
    for (const w of d.warnings) {
      lines.push(`- ${w}`);
    }
  }

  return lines.join("\n");
}

function readStdin() {
  return fs.readFileSync(0, "utf8");
}

function printOut(data, asJson, humanFormatter) {
  if (asJson) {
    process.stdout.write(JSON.stringify(data, null, 2) + "\n");
    return;
  }
  process.stdout.write(humanFormatter(data) + "\n");
}

async function main() {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  const cmd = positionals[0];

  if (!cmd || flags.help || cmd === "help") {
    process.stdout.write(USAGE);
    return;
  }

  const kbRoot = defaultKbRoot();
  const asJson = Boolean(flags.json);

  switch (cmd) {
    case "init": {
      const root = initVault(kbRoot);
      printOut({ initialized: true, kbRoot: root }, asJson, (d) =>
        `Initialized Knowledge Base at ${d.kbRoot}`
      );
      break;
    }
    case "status": {
      const st = getStatus(kbRoot);
      printOut(st, asJson, (d) => {
        const lines = [
          `Vault:   ${d.kbRoot}`,
          `Notes:   ${d.notesCount} canonical, ${d.staleCount} stale, ${d.draftsCount} drafts`,
          `Git:     ${d.gitBranch || "-"} @ ${d.gitHead || "-"} (${d.gitClean ? "clean" : "modified"})`,
          `Remote:  ${d.gitRemote || "none"}`,
        ];
        return lines.join("\n");
      });
      break;
    }
    case "search": {
      const query = positionals.slice(1).join(" ");
      const results = searchNotes(kbRoot, {
        query,
        domain: flags.domain || "",
        tag: Array.isArray(flags.tag) ? flags.tag[0] : flags.tag || "",
        includeDrafts: Boolean(flags.drafts),
        staleOnly: Boolean(flags.stale),
        limit: flags.limit ? Number(flags.limit) : 10,
      });
      printOut(results, asJson, (rows) => {
        if (rows.length === 0) return "No matching notes.";
        return rows
          .map(
            (r) =>
              `[${r.status}] ${r.id} — ${r.title} (${r.confidence}, ${r.verified_at})${r.stale ? " [STALE]" : ""}\n  ${r.summary}\n  ${r.snippet || ""}`
          )
          .join("\n\n");
      });
      break;
    }
    case "get": {
      const id = positionals[1];
      if (!id) throw new Error("Usage: kb get <domain/slug|slug|draft:slug>");
      const note = getNote(kbRoot, id);
      printOut(note, asJson, (n) => {
        const hdr = [
          `# ${n.title} (${n.id})`,
          `Status: ${n.status} | Confidence: ${n.confidence} | Verified: ${n.verified_at}${n.review_after ? ` | Review after: ${n.review_after}` : ""}`,
          n.stale ? n.stale_warning : null,
          `Tags: ${(n.tags || []).join(", ") || "-"}`,
          `Summary: ${n.summary}`,
          "",
          n.body,
          "",
          "Sources:",
          ...(n.sources || []).map((s) => `- ${s}`),
        ].filter((x) => x !== null);
        return hdr.join("\n");
      });
      break;
    }
    case "topics": {
      const listed = listTopics(kbRoot, {
        domain: flags.domain || "",
        tag: Array.isArray(flags.tag) ? flags.tag[0] : flags.tag || "",
        staleOnly: Boolean(flags.stale),
      });
      printOut(listed, asJson, (d) => {
        if (d.notes.length === 0) return "No canonical topic notes recorded yet.";
        return d.notes
          .map(
            (n) =>
              `${n.id}\t${n.verified_at}\t${n.confidence}${n.stale ? "\t[STALE]" : ""}\t${n.title}`
          )
          .join("\n");
      });
      break;
    }
    case "drafts": {
      const drafts = listDrafts(kbRoot);
      printOut(drafts, asJson, (rows) => {
        if (rows.length === 0) return "No staging drafts.";
        return rows
          .map((d) => `${d.id}\t${d.domain}\t${d.title}`)
          .join("\n");
      });
      break;
    }
    case "save-draft": {
      const slug = positionals[1] || flags.slug;
      if (!slug) throw new Error("Usage: kb save-draft <slug> [--stdin | flags...]");
      const input = {
        slug,
        markdown: flags.stdin ? readStdin() : undefined,
        title: flags.title,
        domain: flags.domain,
        summary: flags.summary,
        body: flags.body,
        confidence: flags.confidence,
        review_after: flags["review-after"],
        target_slug: flags["target-slug"],
        tags: flags.tag,
        sources: flags.source,
        related: flags.related,
        open_questions: flags.question,
      };
      const saved = saveDraft(kbRoot, input);
      printOut(saved, asJson, (d) => `Saved draft: ${d.rel_path} (${d.id})`);
      break;
    }
    case "promote": {
      const slug = positionals[1];
      if (!slug) {
        throw new Error("Usage: kb promote <slug> [--domain D] [--into <slug>] [--note '...']");
      }
      const res = promoteDraft(kbRoot, {
        slug,
        domain: flags.domain || "",
        targetSlug: flags.into || "",
        changelogNote: flags.note || "",
      });
      printOut(res, asJson, (d) =>
        `Promoted to ${d.rel_path} (${d.updatedExisting ? "updated existing" : "new note"}, git ${d.committed ? `committed ${d.commitSha}` : "unchanged"})`
      );
      break;
    }
    case "delete-draft": {
      const slug = positionals[1];
      if (!slug) throw new Error("Usage: kb delete-draft <slug>");
      const res = deleteDraft(kbRoot, slug);
      printOut(res, asJson, (d) => `Deleted ${d.rel_path}`);
      break;
    }
    case "ingest-youtube": {
      const url = positionals[1];
      if (!url) {
        throw new Error(
          'Usage: kb ingest-youtube <url> [--focus "..."] [--focus-file <path>] [--clip <start..end>] [--max-zooms N] [--model M] [--json]'
        );
      }
      if (flags.focus !== undefined && flags["focus-file"] !== undefined) {
        throw new Error("Specify either --focus or --focus-file, not both");
      }
      const envSecrets = [
        process.env.GEMINI_API_KEY,
        process.env.GOOGLE_API_KEY,
        process.env.YOUTUBE_API_KEY,
        process.env.KB_MCP_TOKEN,
      ].filter((s) => typeof s === "string" && s.trim().length >= 4);

      let focus = flags.focus;
      if (flags["focus-file"] !== undefined) {
        focus = readPublicFocusFile(String(flags["focus-file"]), {
          kbRoot,
          env: process.env,
          secrets: envSecrets,
        });
      } else if (focus !== undefined) {
        focus = validatePublicFocusText(String(focus), envSecrets);
      }

      let maxZooms;
      if (flags["max-zooms"] !== undefined) {
        const rawZooms = String(flags["max-zooms"]).trim();
        if (!/^\d+$/.test(rawZooms)) {
          throw new Error(
            `Invalid --max-zooms "${rawZooms}": expected non-negative integer`
          );
        }
        maxZooms = Number(rawZooms);
      }

      const res = await ingestYouTube(url, {
        kbRoot,
        focus,
        clip: flags.clip,
        maxZooms,
        model: flags.model,
      });
      printOut(res, asJson, formatIngestYouTubeHuman);
      break;
    }
    case "reindex": {
      const res = reindexVault(kbRoot);
      printOut(res, asJson, (d) =>
        `Reindexed ${d.reindexed} canonical note(s) and updated INDEX.md`
      );
      break;
    }
    case "remote": {
      const action = positionals[1];
      if (!action) {
        throw new Error("Usage: kb remote <set <url> | create-github [name] | push>");
      }
      const target = positionals[2] || "";
      const res = configureRemote(kbRoot, { action, target });
      printOut(res, asJson, (d) => `Remote ${d.action}: ${d.remote || "ok"}`);
      break;
    }
    case "setup": {
      const res = runSetup({
        kbRoot,
        skipWeb: Boolean(flags["skip-web"]),
        port: flags.port ? Number(flags.port) : undefined,
        env: process.env,
      });
      printOut(res, asJson, (d) => {
        return [
          `Vault:       ${d.vault}`,
          `CLI:         ${d.kbBin}`,
          `Skill:       ${d.skill.destDir}`,
          `MCP agy:     ${d.mcp.antigravity}`,
          `MCP codex:   ${d.mcp.codex}`,
          `MCP pi:      ${d.mcp.pi}`,
          `Web daemon:  ${d.web.status}${d.web.port ? ` (port ${d.web.port})` : ""}`,
        ].join("\n");
      });
      break;
    }
    case "mcp": {
      initVault(kbRoot);
      const rl = runStdioServer(kbRoot);
      await rl.done;
      break;
    }
    case "serve": {
      const serveKbRoot =
        flags.root !== undefined ? validateDirFlag(flags.root, "--root") : kbRoot;
      const serveStateDir =
        flags["state-dir"] !== undefined
          ? validateDirFlag(flags["state-dir"], "--state-dir")
          : defaultKbStateDir(process.env);
      assertStateDirOutsideVault(serveStateDir, serveKbRoot);
      initVault(serveKbRoot);
      runHttpServer(serveKbRoot, {
        port: flags.port ? Number(flags.port) : undefined,
        host: flags.host || "0.0.0.0",
        stateDir: serveStateDir,
        env: process.env,
      });
      break;
    }
    default: {
      throw new Error(`Unknown command: ${cmd}\n\n${USAGE}`);
    }
  }
}

main().catch((err) => {
  process.stderr.write(`kb error: ${err.message}\n`);
  process.exit(1);
});

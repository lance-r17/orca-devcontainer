// CLI entrypoint for `kb` — Knowledge Base manager, MCP server, and Web Reader.

import fs from "node:fs";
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
  kb reindex [--json]                      Rebuild INDEX.md and SQLite FTS5 from Markdown
  kb remote <set <url> | create-github [name] | push> [--json]
  kb setup [--skip-web] [--port 6770] [--json]
  kb mcp                                   Run stdio MCP server (read+write)
  kb serve [--port 6770] [--host 0.0.0.0]  Run Streamable HTTP MCP (/mcp) + Web Reader (/)
`;

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  const multi = new Set(["tag", "source", "related", "question"]);

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      if (
        ["json", "drafts", "stale", "skip-web", "stdin", "help"].includes(key)
      ) {
        flags[key] = true;
      } else {
        const val = argv[++i];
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
      runStdioServer(kbRoot);
      break;
    }
    case "serve": {
      initVault(kbRoot);
      runHttpServer(kbRoot, {
        port: flags.port ? Number(flags.port) : undefined,
        host: flags.host || "0.0.0.0",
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

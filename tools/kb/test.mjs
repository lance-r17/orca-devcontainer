#!/usr/bin/env -S node --no-warnings
// Comprehensive test suite for tools/kb (vault, FTS5, stdio MCP, Streamable HTTP, Web UI).

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import util from "node:util";

import {
  mergeChangelog,
  parseFrontmatter,
  serializeNote,
  validateSlug,
} from "./lib/frontmatter.mjs";
import { createHttpServer, resolveExpectedKbToken } from "./lib/http.mjs";
import {
  assertStateDirOutsideVault,
  clearKbReloadPending,
  defaultKbStateDir,
  hasKbReloadPending,
  loadKbHttpEnvFileWithMeta,
  parseKbHttpEnvText,
  persistKbHttpEnvFile,
  writeKbReloadPending,
} from "./lib/http-env.mjs";
import { runStdioServer } from "./lib/mcp.mjs";
import { runSetup } from "./lib/setup.mjs";
import {
  getNote,
  initVault,
  listTopics,
  promoteDraft,
  reindexVault,
  saveDraft,
  searchNotes,
} from "./lib/store.mjs";
import {
  buildPass1Prompt,
  DEFAULT_FALLBACK_GEMINI_MODEL,
  DEFAULT_GEMINI_MODEL,
  extractOutboundLinks,
  fetchVideoMetadata,
  ingestYouTube,
  normalizeYouTubeUrl,
  parseChapters,
  parseClipRange,
  parseIso8601Duration,
  parseTimestampSeconds,
  PASS1_RESPONSE_SCHEMA,
  planZoomWindows,
  readPublicFocusFile,
  redactSecrets,
  resolveCredentials,
} from "./lib/youtube.mjs";

const KB_DIR = path.dirname(fileURLToPath(import.meta.url));
const KB_BIN = path.join(KB_DIR, "kb");

async function test(name, fn) {
  try {
    await fn();
    process.stdout.write(`ok - ${name}\n`);
  } catch (err) {
    process.stderr.write(`FAIL - ${name}\n`);
    throw err;
  }
}

function makeTempVault() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "kb-test-"));
}

const REAL_BIN_PATHS = {
  git: execFileSync("which", ["git"], { encoding: "utf8" }).trim(),
  ln: execFileSync("which", ["ln"], { encoding: "utf8" }).trim(),
  which: execFileSync("which", ["which"], { encoding: "utf8" }).trim(),
};

function createSeedBareRemote(sandbox) {
  const bareDir = path.join(sandbox, "remote.git");
  const seedDir = path.join(sandbox, "seed");
  execFileSync(REAL_BIN_PATHS.git, ["init", "--bare", "-b", "main", bareDir], {
    stdio: "ignore",
  });
  execFileSync(REAL_BIN_PATHS.git, ["init", "-b", "main", seedDir], {
    stdio: "ignore",
  });
  execFileSync(REAL_BIN_PATHS.git, ["-C", seedDir, "config", "user.name", "Seed User"]);
  execFileSync(REAL_BIN_PATHS.git, ["-C", seedDir, "config", "user.email", "seed@example.com"]);

  fs.writeFileSync(path.join(seedDir, "AGENTS.md"), "# Personal Home Repo Rules\n", "utf8");
  fs.mkdirSync(path.join(seedDir, "notes", "tooling"), { recursive: true });
  const seededNote = serializeNote(
    {
      title: "Remote Seeded Note",
      domain: "tooling",
      tags: ["remote", "bootstrap"],
      summary: "Seeded note containing RemoteNoteUniqueToken.",
      confidence: "high",
      verified_at: "2026-12-05",
      sources: ["https://example.com/remote-seed"],
      related: [],
    },
    "# Remote Seeded Note\n\nRemoteNoteUniqueToken verified in bare remote."
  );
  fs.writeFileSync(path.join(seedDir, "notes", "tooling", "remote-note.md"), seededNote, "utf8");

  execFileSync(REAL_BIN_PATHS.git, ["-C", seedDir, "add", "-A"]);
  execFileSync(
    REAL_BIN_PATHS.git,
    ["-C", seedDir, "commit", "-m", "seed home repo vault"],
    { stdio: "ignore" }
  );
  execFileSync(
    REAL_BIN_PATHS.git,
    ["-C", seedDir, "remote", "add", "origin", bareDir]
  );
  execFileSync(
    REAL_BIN_PATHS.git,
    ["-C", seedDir, "push", "-u", "origin", "main"],
    { stdio: "ignore" }
  );
  return bareDir;
}

function gitStatus(dir) {
  return execFileSync(REAL_BIN_PATHS.git, ["-C", dir, "status", "--porcelain"], {
    encoding: "utf8",
  }).trimEnd();
}

function gitCommitSubjects(dir) {
  return execFileSync(REAL_BIN_PATHS.git, ["-C", dir, "log", "--format=%s"], {
    encoding: "utf8",
  })
    .trim()
    .split("\n")
    .filter(Boolean);
}

async function allocFreePort() {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function withIsolatedSetupEnv(fn) {
  const sandbox = makeTempVault();
  const binDir = path.join(sandbox, "bin");
  const tmpHome = path.join(sandbox, "home");
  const tmpSysBin = path.join(sandbox, "sys-bin", "kb");
  const tmpProjRoot = path.join(sandbox, "projects");
  const tmpProjState = path.join(tmpHome, ".config", "proj");
  const tmpProjCache = path.join(tmpHome, ".cache", "proj");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(tmpHome, { recursive: true });
  fs.mkdirSync(tmpProjRoot, { recursive: true });

  fs.symlinkSync(REAL_BIN_PATHS.git, path.join(binDir, "git"));
  fs.symlinkSync(REAL_BIN_PATHS.ln, path.join(binDir, "ln"));
  fs.symlinkSync(REAL_BIN_PATHS.which, path.join(binDir, "which"));

  const keys = [
    "PATH",
    "HOME",
    "XDG_CONFIG_HOME",
    "CODEX_HOME",
    "CLAUDE_CONFIG_DIR",
    "PI_CODING_AGENT_DIR",
    "GH_CONFIG_DIR",
    "QUOTA_STATE",
    "KB_ROOT",
    "KB_STATE",
    "KB_MCP_TOKEN",
    "PROJ_ROOT",
    "PROJ_STATE",
    "PROJ_CACHE",
    "PROJ_SOURCES_FILE",
    "PROJ_MANIFEST",
    "PROJ_WEB_REGISTRY",
    "PROJ_WEB_LOGS",
    "PROJ_WEB_RUN",
    "PROJ_WEB_LOCK",
    "PROJ_WEB_START_WAIT_MS",
    "GIT_TERMINAL_PROMPT",
    "KB_REMOTE",
  ];
  const prevEnv = Object.fromEntries(keys.map((k) => [k, process.env[k]]));

  process.env.PATH = binDir;
  process.env.HOME = tmpHome;
  delete process.env.XDG_CONFIG_HOME;
  process.env.CODEX_HOME = path.join(tmpHome, ".codex");
  process.env.CLAUDE_CONFIG_DIR = path.join(tmpHome, ".claude");
  process.env.PI_CODING_AGENT_DIR = path.join(tmpHome, ".pi", "agent");
  process.env.GH_CONFIG_DIR = path.join(tmpHome, ".config", "gh");
  process.env.QUOTA_STATE = path.join(sandbox, "quota-state");
  process.env.KB_ROOT = path.join(sandbox, "default-vault");
  const tmpKbState = path.join(sandbox, "kb-state");
  process.env.KB_STATE = tmpKbState;
  delete process.env.KB_MCP_TOKEN;
  process.env.PROJ_ROOT = tmpProjRoot;
  process.env.PROJ_STATE = tmpProjState;
  process.env.PROJ_CACHE = tmpProjCache;
  process.env.PROJ_SOURCES_FILE = path.join(tmpProjState, "sources.tsv");
  process.env.PROJ_MANIFEST = path.join(tmpProjState, "installed.tsv");
  process.env.PROJ_WEB_REGISTRY = path.join(tmpProjState, "web.tsv");
  process.env.PROJ_WEB_LOGS = path.join(tmpProjState, "web-logs");
  process.env.PROJ_WEB_RUN = path.join(tmpProjState, "web-run");
  process.env.PROJ_WEB_LOCK = path.join(tmpProjState, "web.lock");
  process.env.GIT_TERMINAL_PROMPT = "0";
  delete process.env.PROJ_WEB_START_WAIT_MS;
  delete process.env.KB_REMOTE;

  try {
    return await fn({ sandbox, binDir, tmpHome, tmpSysBin, tmpProjState, tmpKbState });
  } finally {
    for (const k of keys) {
      if (prevEnv[k] === undefined) delete process.env[k];
      else process.env[k] = prevEnv[k];
    }
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
}

async function run() {
  const tmpRoots = [];
  const prevToken = process.env.KB_MCP_TOKEN;

  try {
    await test("frontmatter round-trip, validation, and changelog merging", () => {
      const meta = {
        title: "MCP: Streamable HTTP & Stdio",
        domain: "protocols",
        tags: ["mcp", "node:sqlite"],
        summary: "Protocol details: 2025-03-26 transport notes.",
        confidence: "high",
        verified_at: "2026-12-03",
        review_after: "2027-03-03",
        sources: [
          "https://modelcontextprotocol.io/specification/2025-03-26/basic/transports",
          "Local: /workspaces/orca/README.md",
        ],
        related: ["agents/pi-mcp"],
      };
      const md = serializeNote(meta, "# Details\n\nBody text here.");
      const parsed = parseFrontmatter(md);
      assert.equal(parsed.meta.title, meta.title);
      assert.deepEqual(parsed.meta.tags, meta.tags);
      assert.deepEqual(parsed.meta.sources, meta.sources);
      assert.equal(parsed.meta.review_after, "2027-03-03");
      assert.equal(parsed.body, "# Details\n\nBody text here.");

      assert.throws(() => validateSlug("../evil", "slug"), /Invalid slug/);
      assert.throws(() => validateSlug("a/b", "domain"), /Invalid domain/);

      const first = mergeChangelog("Updated body", "", "2026-12-03", "Initial");
      const second = mergeChangelog(
        "Refined body",
        first,
        "2026-12-04",
        "Verified header check"
      );
      assert.match(second, /2026-12-03: Initial/);
      assert.match(second, /2026-12-04: Verified header check/);
      assert.equal(second.match(/## Changelog/g).length, 1);
    });

    await test("vault init, draft staging, promotion gate, git commit, and update in place", () => {
      const root = makeTempVault();
      tmpRoots.push(root);
      initVault(root);

      assert.ok(fs.existsSync(path.join(root, ".gitignore")));
      assert.ok(fs.existsSync(path.join(root, "INDEX.md")));
      assert.ok(fs.existsSync(path.join(root, ".kb", "index.sqlite")));
      assert.equal(
        execFileSync("git", ["-C", root, "status", "--porcelain"], {
          encoding: "utf8",
        }).trim(),
        ""
      );

      // Missing sources must fail promotion.
      saveDraft(root, {
        slug: "uncited-draft",
        title: "Uncited Draft",
        domain: "tooling",
        summary: "Missing sources test.",
        sources: [],
        body: "Draft without sources.",
      });
      assert.throws(
        () => promoteDraft(root, { slug: "uncited-draft" }),
        /at least one primary source/
      );

      // Staged draft must be gitignored and excluded from default search.
      saveDraft(root, {
        slug: "mcp-notes",
        title: "MCP Notes",
        domain: "protocols",
        summary: "Streamable HTTP spec findings.",
        confidence: "high",
        tags: ["mcp", "http"],
        sources: ["https://modelcontextprotocol.io/"],
        body: "# MCP Notes\n\nSecretDraftOnlyToken here.",
      });
      assert.equal(
        execFileSync("git", ["-C", root, "status", "--porcelain"], {
          encoding: "utf8",
        }).trim(),
        ""
      );
      assert.equal(
        searchNotes(root, { query: "SecretDraftOnlyToken" }).length,
        0
      );
      assert.equal(
        searchNotes(root, { query: "SecretDraftOnlyToken", includeDrafts: true })
          .length,
        1
      );

      const p1 = promoteDraft(root, { slug: "mcp-notes" });
      assert.equal(p1.promoted, true);
      assert.equal(p1.id, "protocols/mcp-notes");
      assert.equal(p1.updatedExisting, false);
      assert.equal(p1.committed, true);
      assert.ok(!fs.existsSync(path.join(root, "drafts", "mcp-notes.md")));
      assert.ok(
        fs.existsSync(path.join(root, "notes", "protocols", "mcp-notes.md"))
      );
      assert.match(
        fs.readFileSync(path.join(root, "INDEX.md"), "utf8"),
        /MCP Notes/
      );

      // Second research pass updates living topic note in place with ## Changelog.
      saveDraft(root, {
        slug: "mcp-notes-round2",
        target_slug: "mcp-notes",
        title: "MCP Notes Updated",
        domain: "protocols",
        summary: "Updated Streamable HTTP spec findings.",
        confidence: "high",
        tags: ["mcp", "http"],
        sources: ["https://modelcontextprotocol.io/"],
        body: "# MCP Notes\n\nSecond verification pass details.",
      });
      const p2 = promoteDraft(root, {
        slug: "mcp-notes-round2",
        changelogNote: "Added verification pass",
      });
      assert.equal(p2.id, "protocols/mcp-notes");
      assert.equal(p2.updatedExisting, true);
      assert.equal(p2.committed, true);
      const updated = getNote(root, "protocols/mcp-notes");
      assert.match(updated.body, /Second verification pass details/);
      assert.match(updated.body, /## Changelog/);
      assert.match(updated.body, /Added verification pass/);
    });

    await test("FTS5 BM25 ranking, punctuation queries, AND->OR fallback, and [STALE] flags", () => {
      const root = makeTempVault();
      tmpRoots.push(root);

      saveDraft(root, {
        slug: "node-sqlite-guide",
        title: "Using node:sqlite in mcp_config.json",
        domain: "tooling",
        summary: "How --exposure deferred and C++ runtime quirks work.",
        tags: ["sqlite", "node"],
        confidence: "high",
        review_after: "2020-01-01",
        sources: ["https://nodejs.org/api/sqlite.html"],
        body: "Use PRAGMA journal_mode = WAL with node:sqlite and mcp_config.json.",
      });
      promoteDraft(root, { slug: "node-sqlite-guide" });

      saveDraft(root, {
        slug: "other-doc",
        title: "Fresh Topic",
        domain: "tooling",
        summary: "Unrelated fresh guide",
        tags: ["node"],
        confidence: "medium",
        review_after: "2099-01-01",
        sources: ["https://example.com"],
        body: "Mentions sqlite briefly in body only.",
      });
      promoteDraft(root, { slug: "other-doc" });

      // Punctuation queries must succeed cleanly without FTS5 syntax errors.
      const q1 = searchNotes(root, { query: "node:sqlite" });
      assert.equal(q1[0].id, "tooling/node-sqlite-guide");
      assert.equal(q1[0].stale, true);
      assert.match(q1[0].stale_warning, /\[STALE:/);

      const q2 = searchNotes(root, { query: "mcp_config.json --exposure C++" });
      assert.equal(q2[0].id, "tooling/node-sqlite-guide");

      // Multi-word AND->OR fallback when one token doesn't exist.
      const q3 = searchNotes(root, { query: "exposure nonExistentTokenXYZ" });
      assert.equal(q3.length, 1);
      assert.equal(q3[0].id, "tooling/node-sqlite-guide");

      // Title match outranks body-only match under weighted BM25.
      const q4 = searchNotes(root, { query: "sqlite" });
      assert.equal(q4[0].id, "tooling/node-sqlite-guide");

      // Stale filtering.
      const staleTopics = listTopics(root, { staleOnly: true });
      assert.equal(staleTopics.notes.length, 1);
      assert.equal(staleTopics.notes[0].id, "tooling/node-sqlite-guide");

      // Full reindex preserves notes cleanly.
      const rx = reindexVault(root);
      assert.equal(rx.reindexed, 2);
    });

    await test("kb mcp child-process stdio transport (initialize, tools, resources)", async () => {
      const root = makeTempVault();
      tmpRoots.push(root);

      const child = spawn(KB_BIN, ["mcp"], {
        env: { ...process.env, KB_ROOT: root },
        stdio: ["pipe", "pipe", "pipe"],
      });

      let stdoutBuf = "";
      let stderrBuf = "";
      const queue = [];
      let waiter = null;

      child.stderr.on("data", (d) => {
        stderrBuf += d.toString("utf8");
      });
      child.stdout.on("data", (chunk) => {
        stdoutBuf += chunk.toString("utf8");
        let idx;
        while ((idx = stdoutBuf.indexOf("\n")) !== -1) {
          const line = stdoutBuf.slice(0, idx).trim();
          stdoutBuf = stdoutBuf.slice(idx + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          if (waiter) {
            const resolve = waiter;
            waiter = null;
            resolve(msg);
          } else {
            queue.push(msg);
          }
        }
      });

      const nextMsg = () =>
        queue.length
          ? Promise.resolve(queue.shift())
          : new Promise((resolve, reject) => {
              const t = setTimeout(
                () => reject(new Error(`Timeout waiting for stdio MCP reply; stderr=${stderrBuf}`)),
                5000
              );
              waiter = (m) => {
                clearTimeout(t);
                resolve(m);
              };
            });

      const rpc = async (obj) => {
        child.stdin.write(JSON.stringify(obj) + "\n");
        if (obj.id === undefined) return null;
        return nextMsg();
      };

      const initRes = await rpc({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          clientInfo: { name: "test", version: "1.0" },
        },
      });
      assert.equal(initRes.result.protocolVersion, "2025-03-26");
      assert.equal(initRes.result.serverInfo.name, "orca-kb");

      // Notification must produce no output.
      await rpc({ jsonrpc: "2.0", method: "notifications/initialized" });

      const toolsRes = await rpc({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
      });
      assert.equal(toolsRes.result.tools.length, 8);
      assert.ok(toolsRes.result.tools.some((t) => t.name === "kb_ingest_youtube"));

      const draftRes = await rpc({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "kb_save_draft",
          arguments: {
            slug: "stdio-topic",
            title: "Stdio Verified Topic",
            domain: "agents",
            summary: "Verified via stdio MCP test.",
            sources: ["https://modelcontextprotocol.io/"],
            tags: ["stdio", "mcp"],
            body: "Detailed body from stdio MCP test.",
          },
        },
      });
      assert.ok(!draftRes.result.isError);

      const promRes = await rpc({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "kb_promote",
          arguments: { slug: "stdio-topic" },
        },
      });
      assert.ok(!promRes.result.isError);
      const promPayload = JSON.parse(promRes.result.content[0].text);
      assert.equal(promPayload.id, "agents/stdio-topic");

      const searchRes = await rpc({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "kb_search",
          arguments: { query: "Stdio Verified" },
        },
      });
      const searchPayload = JSON.parse(searchRes.result.content[0].text);
      assert.equal(searchPayload.count, 1);

      const getRes = await rpc({
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: {
          name: "kb_get",
          arguments: { id: "agents/stdio-topic" },
        },
      });
      const getPayload = JSON.parse(getRes.result.content[0].text);
      assert.equal(getPayload.title, "Stdio Verified Topic");

      const resList = await rpc({
        jsonrpc: "2.0",
        id: 7,
        method: "resources/list",
      });
      assert.equal(resList.result.resources.length, 2);

      const resRead = await rpc({
        jsonrpc: "2.0",
        id: 8,
        method: "resources/read",
        params: { uri: "kb://note/agents/stdio-topic" },
      });
      assert.match(resRead.result.contents[0].text, /Detailed body from stdio/);

      child.stdin.end();
      const exitCode = await new Promise((resolve) => child.on("close", resolve));
      assert.equal(exitCode, 0);
      assert.equal(stderrBuf, "");
    });

    await test("kb serve Streamable HTTP auth gating, 405 GET /mcp, Web Reader & XSS safety", async () => {
      const root = makeTempVault();
      tmpRoots.push(root);
      process.env.KB_MCP_TOKEN = "super-secret-token";

      saveDraft(root, {
        slug: "xss-check",
        title: "Security <script>alert(1)</script> Check",
        domain: "security",
        summary: "Ensures HTML payloads are escaped.",
        sources: ["https://example.com/advisory"],
        body: "See [link](javascript:alert(2)) and <img src=x onerror=alert(3)>.",
      });
      promoteDraft(root, { slug: "xss-check" });

      saveDraft(root, {
        slug: "secret-draft",
        title: "Unapproved Secret Draft",
        domain: "security",
        summary: "Contains topsecretunpromoted string",
        sources: ["https://example.com"],
        body: "topsecretunpromoted body",
      });

      const server = createHttpServer(root);
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address();
      const baseUrl = `http://127.0.0.1:${port}`;

      try {
        // Unauthenticated MCP: initialize + 202 notification + 4 read tools + write blocked.
        const init = await fetch(`${baseUrl}/mcp`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { protocolVersion: "2025-03-26" },
          }),
        });
        assert.equal(init.status, 200);

        const notif = await fetch(`${baseUrl}/mcp`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            method: "notifications/initialized",
          }),
        });
        assert.equal(notif.status, 202);

        const listUnauth = await fetch(`${baseUrl}/mcp`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
        }).then((r) => r.json());
        assert.equal(listUnauth.result.tools.length, 4);

        const blockPromote = await fetch(`${baseUrl}/mcp`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: { name: "kb_promote", arguments: { slug: "secret-draft" } },
          }),
        }).then((r) => r.json());
        assert.equal(blockPromote.error.code, -32001);

        // Unauthenticated MCP search must never leak drafts even with include_drafts: true.
        const noDraftLeak = await fetch(`${baseUrl}/mcp`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 4,
            method: "tools/call",
            params: {
              name: "kb_search",
              arguments: { query: "topsecretunpromoted", include_drafts: true },
            },
          }),
        }).then((r) => r.json());
        assert.equal(JSON.parse(noDraftLeak.result.content[0].text).count, 0);

        // Authenticated MCP: all 8 tools listed and write succeeds.
        const listAuth = await fetch(`${baseUrl}/mcp`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer super-secret-token",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/list" }),
        }).then((r) => r.json());
        assert.equal(listAuth.result.tools.length, 8);
        assert.ok(listAuth.result.tools.some((t) => t.name === "kb_ingest_youtube"));

        const allowPromote = await fetch(`${baseUrl}/mcp`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer super-secret-token",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 6,
            method: "tools/call",
            params: { name: "kb_promote", arguments: { slug: "secret-draft" } },
          }),
        }).then((r) => r.json());
        assert.ok(!allowPromote.error && !allowPromote.result.isError);

        // GET /mcp -> 405, DELETE /mcp -> 200
        const getMcp = await fetch(`${baseUrl}/mcp`);
        assert.equal(getMcp.status, 405);
        assert.match(getMcp.headers.get("allow") || "", /POST/);

        const delMcp = await fetch(`${baseUrl}/mcp`, { method: "DELETE" });
        assert.equal(delMcp.status, 200);

        // Health + JSON API + Reader UI (unapproved drafts must remain excluded)
        saveDraft(root, {
          slug: "hidden-ui-draft",
          title: "Hidden Draft",
          domain: "security",
          summary: "Should stay hidden from web reader.",
          sources: ["https://example.com"],
          body: "neverleakthisdraftphrase",
        });

        const health = await fetch(`${baseUrl}/health`).then((r) => r.json());
        assert.equal(health.ok, true);
        assert.equal(health.notesCount, 2);
        assert.equal(health.draftsCount, 1);

        const apiHidden = await fetch(
          `${baseUrl}/api/notes?q=neverleakthisdraftphrase`
        ).then((r) => r.json());
        assert.equal(apiHidden.notes.length, 0);

        const apiList = await fetch(`${baseUrl}/api/notes?q=HTML`).then((r) =>
          r.json()
        );
        assert.equal(apiList.notes.length, 1);
        assert.equal(apiList.notes[0].id, "security/xss-check");

        const htmlRes = await fetch(`${baseUrl}/`);
        assert.equal(htmlRes.status, 200);
        const html = await htmlRes.text();
        assert.match(html, /Orca Knowledge Base/);
        assert.match(html, /safeHref/);
        assert.ok(!html.includes("<script>alert(1)</script>"));
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    });

    await test("promoteDraft isolates git commits by pathspec and preserves unrelated staged files", () => {
      const root = makeTempVault();
      tmpRoots.push(root);
      initVault(root);

      fs.writeFileSync(path.join(root, "AGENTS.md"), "# Home Repo Rules\n", "utf8");
      execFileSync("git", ["-C", root, "add", "AGENTS.md"]);
      assert.equal(gitStatus(root), "A  AGENTS.md");

      saveDraft(root, {
        slug: "isolated-note",
        title: "Isolated Commit Note",
        domain: "tooling",
        summary: "Verifies pathspec-scoped promotion commits.",
        sources: ["https://example.com/isolated"],
        body: "Body for pathspec isolation test.",
      });
      const p1 = promoteDraft(root, {
        slug: "isolated-note",
        changelogNote: "Initial",
        today: "2026-12-05",
      });
      assert.equal(p1.committed, true);

      const committedFiles = execFileSync(
        "git",
        ["-C", root, "show", "--name-only", "--format=", "HEAD"],
        { encoding: "utf8" }
      )
        .trim()
        .split("\n")
        .filter(Boolean)
        .sort();
      assert.deepEqual(committedFiles, [
        "INDEX.md",
        "notes/tooling/isolated-note.md",
      ]);

      assert.equal(gitStatus(root), "A  AGENTS.md");

      // Re-promoting identical content while AGENTS.md is still staged must be a clean no-op.
      saveDraft(root, {
        slug: "isolated-note-dup",
        target_slug: "isolated-note",
        title: "Isolated Commit Note",
        domain: "tooling",
        summary: "Verifies pathspec-scoped promotion commits.",
        sources: ["https://example.com/isolated"],
        body: "Body for pathspec isolation test.",
      });
      const p2 = promoteDraft(root, {
        slug: "isolated-note-dup",
        targetSlug: "isolated-note",
        changelogNote: "Initial",
        today: "2026-12-05",
      });
      assert.equal(p2.committed, false);
      assert.equal(p2.commitSha, p1.commitSha);
      assert.equal(gitStatus(root), "A  AGENTS.md");
    });

    await test("runSetup clones KB_REMOTE onto an absent directory, indexes notes, and is idempotent", async () => {
      await withIsolatedSetupEnv(async ({ sandbox, tmpHome, tmpSysBin }) => {
        const bareRepo = createSeedBareRemote(sandbox);
        process.env.KB_REMOTE = bareRepo;
        const targetDir = path.join(sandbox, "nested", "knowledge");

        runSetup({
          kbRoot: targetDir,
          skipWeb: true,
          homeDir: tmpHome,
          sysBin: tmpSysBin,
        });

        assert.ok(fs.existsSync(path.join(targetDir, ".git")));
        assert.ok(fs.existsSync(path.join(targetDir, ".kb", "index.sqlite")));
        assert.match(
          fs.readFileSync(path.join(targetDir, "AGENTS.md"), "utf8"),
          /Personal Home Repo Rules/
        );

        assert.deepEqual(gitCommitSubjects(targetDir), ["seed home repo vault"]);

        const found = searchNotes(targetDir, { query: "RemoteNoteUniqueToken" });
        assert.equal(found.length, 1);
        assert.equal(found[0].id, "tooling/remote-note");
        assert.match(
          fs.readFileSync(path.join(targetDir, "INDEX.md"), "utf8"),
          /Remote Seeded Note/
        );

        // Re-running setup when .git already exists must be idempotent.
        runSetup({
          kbRoot: targetDir,
          skipWeb: true,
          homeDir: tmpHome,
          sysBin: tmpSysBin,
        });
        assert.deepEqual(gitCommitSubjects(targetDir), ["seed home repo vault"]);
      });
    });

    await test("runSetup clones KB_REMOTE onto an existing empty directory without orphan root commit", async () => {
      await withIsolatedSetupEnv(async ({ sandbox, tmpHome, tmpSysBin }) => {
        const bareRepo = createSeedBareRemote(sandbox);
        process.env.KB_REMOTE = bareRepo;
        const targetDir = path.join(sandbox, "empty-vault");
        fs.mkdirSync(targetDir);

        runSetup({
          kbRoot: targetDir,
          skipWeb: true,
          homeDir: tmpHome,
          sysBin: tmpSysBin,
        });

        assert.deepEqual(gitCommitSubjects(targetDir), ["seed home repo vault"]);
        assert.equal(
          searchNotes(targetDir, { query: "RemoteNoteUniqueToken" }).length,
          1
        );
      });
    });

    await test("runSetup falls back to initVault when KB_REMOTE is unset", async () => {
      await withIsolatedSetupEnv(async ({ sandbox, tmpHome, tmpSysBin }) => {
        const targetDir = path.join(sandbox, "fresh-local");

        runSetup({
          kbRoot: targetDir,
          skipWeb: true,
          homeDir: tmpHome,
          sysBin: tmpSysBin,
        });

        assert.ok(fs.existsSync(path.join(targetDir, ".kb", "index.sqlite")));
        assert.deepEqual(gitCommitSubjects(targetDir), [
          "kb: initialize knowledge vault",
        ]);
      });
    });

    await test("runSetup refuses to overwrite a non-empty directory without .git when KB_REMOTE is set", async () => {
      await withIsolatedSetupEnv(async ({ sandbox, tmpHome, tmpSysBin }) => {
        const bareRepo = createSeedBareRemote(sandbox);
        process.env.KB_REMOTE = bareRepo;
        const targetDir = path.join(sandbox, "existing-non-git");
        fs.mkdirSync(targetDir);
        fs.writeFileSync(path.join(targetDir, "keep.txt"), "important", "utf8");

        assert.throws(
          () =>
            runSetup({
              kbRoot: targetDir,
              skipWeb: true,
              homeDir: tmpHome,
              sysBin: tmpSysBin,
            }),
          /non-empty/
        );
        assert.ok(!fs.existsSync(path.join(targetDir, ".git")));
        assert.equal(
          fs.readFileSync(path.join(targetDir, "keep.txt"), "utf8"),
          "important"
        );
      });
    });

    await test("runSetup routes GitHub KB_REMOTE via gh repo clone when authenticated and git clone with GIT_TERMINAL_PROMPT=0 otherwise", async () => {
      // Authenticated gh case
      await withIsolatedSetupEnv(async ({ sandbox, tmpHome, tmpSysBin }) => {
        const bareRepo = createSeedBareRemote(sandbox);
        const traceFile = path.join(sandbox, "trace.log");
        const ghStub = [
          "#!/bin/sh",
          'if [ "$1" = "auth" ] && [ "$2" = "status" ]; then',
          "  exit 0",
          "fi",
          'if [ "$1" = "repo" ] && [ "$2" = "clone" ]; then',
          `  printf 'gh:%s:%s:%s:%s\\n' "\${GIT_TERMINAL_PROMPT:-unset}" "$2" "$3" "$4" >> '${traceFile}'`,
          `  exec '${REAL_BIN_PATHS.git}' clone -- '${bareRepo}' "$4"`,
          "fi",
          "exit 1",
          "",
        ].join("\n");
        fs.writeFileSync(path.join(sandbox, "bin", "gh"), ghStub, { mode: 0o755 });

        process.env.KB_REMOTE = "example-org/knowledge";
        const ghTarget = path.join(sandbox, "gh-vault");

        runSetup({
          kbRoot: ghTarget,
          skipWeb: true,
          homeDir: tmpHome,
          sysBin: tmpSysBin,
        });

        const trace = fs.readFileSync(traceFile, "utf8");
        assert.match(
          trace,
          new RegExp(`^gh:0:clone:example-org/knowledge:${ghTarget}$`, "m")
        );
        assert.deepEqual(gitCommitSubjects(ghTarget), ["seed home repo vault"]);
      });

      // Unauthenticated gh case -> falls back to git clone with GIT_TERMINAL_PROMPT=0
      await withIsolatedSetupEnv(async ({ sandbox, tmpHome, tmpSysBin }) => {
        const bareRepo = createSeedBareRemote(sandbox);
        const traceFile = path.join(sandbox, "trace.log");
        const ghStub = [
          "#!/bin/sh",
          'if [ "$1" = "auth" ] && [ "$2" = "status" ]; then',
          "  exit 1",
          "fi",
          'if [ "$1" = "repo" ] && [ "$2" = "clone" ]; then',
          `  printf 'ERROR:gh-repo-clone-called\\n' >> '${traceFile}'`,
          "  exit 99",
          "fi",
          "exit 1",
          "",
        ].join("\n");
        const gitStub = [
          "#!/bin/sh",
          'if [ "$1" = "clone" ]; then',
          `  printf 'git:%s:%s\\n' "\${GIT_TERMINAL_PROMPT:-unset}" "$*" >> '${traceFile}'`,
          '  dest=""',
          '  for arg in "$@"; do dest="$arg"; done',
          `  exec '${REAL_BIN_PATHS.git}' clone -- '${bareRepo}' "$dest"`,
          "fi",
          `exec '${REAL_BIN_PATHS.git}' "$@"`,
          "",
        ].join("\n");
        fs.writeFileSync(path.join(sandbox, "bin", "gh"), ghStub, { mode: 0o755 });
        fs.rmSync(path.join(sandbox, "bin", "git"), { force: true });
        fs.writeFileSync(path.join(sandbox, "bin", "git"), gitStub, { mode: 0o755 });

        process.env.KB_REMOTE = "https://github.com/example-org/knowledge.git";
        const gitTarget = path.join(sandbox, "git-vault");

        runSetup({
          kbRoot: gitTarget,
          skipWeb: true,
          homeDir: tmpHome,
          sysBin: tmpSysBin,
        });

        const trace = fs.readFileSync(traceFile, "utf8");
        assert.ok(!trace.includes("ERROR:gh-repo-clone-called"));
        assert.match(
          trace,
          new RegExp(
            `^git:0:clone -- https://github\\.com/example-org/knowledge\\.git ${gitTarget}$`,
            "m"
          )
        );
        assert.deepEqual(gitCommitSubjects(gitTarget), ["seed home repo vault"]);
      });
    });

    await test("runSetup skips redundant chmod when tracked kb launcher is already 0o755 on read-only checkout", async () => {
      await withIsolatedSetupEnv(async ({ sandbox, tmpHome, tmpSysBin }) => {
        const roToolDir = path.join(sandbox, "ro-tools-kb");
        const roSkillDir = path.join(roToolDir, "skills", "researcher");
        fs.mkdirSync(roSkillDir, { recursive: true });
        fs.copyFileSync(KB_BIN, path.join(roToolDir, "kb"));
        fs.chmodSync(path.join(roToolDir, "kb"), 0o755);
        fs.copyFileSync(
          path.join(KB_DIR, "skills", "researcher", "SKILL.md"),
          path.join(roSkillDir, "SKILL.md")
        );

        const targetDir = path.join(sandbox, "ro-vault");
        const origChmodSync = fs.chmodSync;
        let chmodCalledOnRo = false;

        fs.chmodSync(roToolDir, 0o555);
        fs.chmodSync = (p, mode) => {
          const resolved = path.resolve(String(p));
          if (resolved.startsWith(roToolDir)) {
            chmodCalledOnRo = true;
            const err = new Error(`EROFS: read-only file system, chmod '${resolved}'`);
            err.code = "EROFS";
            throw err;
          }
          return origChmodSync(p, mode);
        };

        try {
          const res = runSetup({
            kbRoot: targetDir,
            skipWeb: true,
            homeDir: tmpHome,
            sysBin: tmpSysBin,
            toolDir: roToolDir,
          });
          assert.equal(chmodCalledOnRo, false);
          assert.equal(fs.readlinkSync(tmpSysBin), path.join(roToolDir, "kb"));
          assert.ok(fs.existsSync(res.skill.destDir));
          assert.ok(fs.existsSync(path.join(targetDir, ".kb", "index.sqlite")));
        } finally {
          fs.chmodSync = origChmodSync;
          fs.chmodSync(roToolDir, 0o755);
        }

        // Verify chmod still repairs a writable non-0755 launcher.
        const rwToolDir = path.join(sandbox, "rw-tools-kb");
        const rwSkillDir = path.join(rwToolDir, "skills", "researcher");
        fs.mkdirSync(rwSkillDir, { recursive: true });
        fs.copyFileSync(KB_BIN, path.join(rwToolDir, "kb"));
        fs.chmodSync(path.join(rwToolDir, "kb"), 0o644);
        fs.copyFileSync(
          path.join(KB_DIR, "skills", "researcher", "SKILL.md"),
          path.join(rwSkillDir, "SKILL.md")
        );
        runSetup({
          kbRoot: path.join(sandbox, "rw-vault"),
          skipWeb: true,
          homeDir: tmpHome,
          sysBin: path.join(sandbox, "rw-sys-bin", "kb"),
          toolDir: rwToolDir,
        });
        assert.equal(fs.statSync(path.join(rwToolDir, "kb")).mode & 0o777, 0o755);
      });
    });

    await test("runSetup configureProjWeb uses proj web ensure, handles reload/spec changes, respects .stopped, and enforces port conflicts", async () => {
      await withIsolatedSetupEnv(async ({ sandbox, binDir, tmpHome, tmpSysBin, tmpProjState }) => {
        const projBin = path.resolve(KB_DIR, "..", "proj", "proj");
        fs.symlinkSync(process.execPath, path.join(binDir, "node"));
        process.env.PATH = `${binDir}:/usr/bin:/bin`;

        const port = await allocFreePort();
        const port2 = await allocFreePort();
        const port3 = await allocFreePort();
        const conflictPort = await allocFreePort();
        const targetDir = path.join(sandbox, "web-vault");
        const occupier = net.createServer();

        try {
          // 1) Fresh ensure starts supervised kb-mcp and verifies /health
          const res1 = runSetup({
            kbRoot: targetDir,
            skipWeb: false,
            port,
            homeDir: tmpHome,
            sysBin: tmpSysBin,
          });
          assert.equal(res1.web.status, "started");
          assert.equal(res1.web.port, port);
          assert.equal(res1.web.ready, true);

          const healthRes = await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.json());
          assert.equal(healthRes.ok, true);

          const st1 = JSON.parse(
            execFileSync(projBin, ["web", "status", "kb-mcp", "--json"], { encoding: "utf8" })
          );
          assert.equal(st1.status, "running");
          assert.equal(st1.supervised, true);
          assert.equal(st1.supervisor_state, "running");
          assert.equal(st1.stopped_intentionally, false);
          assert.ok(Number(st1.pid) > 1);
          assert.ok(Number(st1.child_pid) > 1);

          // 2) Idempotent re-run keeps the exact same supervisor & child instance
          const res2 = runSetup({
            kbRoot: targetDir,
            skipWeb: false,
            port,
            homeDir: tmpHome,
            sysBin: tmpSysBin,
          });
          assert.equal(res2.web.status, "running");
          assert.equal(res2.web.port, port);
          assert.equal(res2.web.ready, true);

          const st2 = JSON.parse(
            execFileSync(projBin, ["web", "status", "kb-mcp", "--json"], { encoding: "utf8" })
          );
          assert.equal(st2.pid, st1.pid);
          assert.equal(st2.child_pid, st1.child_pid);

          // 3) Explicit reload replaces the running supervised instance
          const resReload = runSetup({
            kbRoot: targetDir,
            skipWeb: false,
            reload: true,
            port,
            homeDir: tmpHome,
            sysBin: tmpSysBin,
          });
          assert.equal(resReload.web.status, "restarted");
          assert.equal(resReload.web.port, port);
          assert.equal(resReload.web.ready, true);

          const stReload = JSON.parse(
            execFileSync(projBin, ["web", "status", "kb-mcp", "--json"], { encoding: "utf8" })
          );
          assert.equal(stReload.status, "running");
          assert.equal(stReload.supervised, true);
          assert.notEqual(stReload.pid, st1.pid);
          assert.notEqual(stReload.child_pid, st1.child_pid);

          // 4) Spec/port change cleanly reloads onto port2
          const resMoved = runSetup({
            kbRoot: targetDir,
            skipWeb: false,
            port: port2,
            homeDir: tmpHome,
            sysBin: tmpSysBin,
          });
          assert.equal(resMoved.web.status, "restarted");
          assert.equal(resMoved.web.port, port2);
          assert.equal(resMoved.web.ready, true);

          const healthMoved = await fetch(`http://127.0.0.1:${port2}/health`).then((r) => r.json());
          assert.equal(healthMoved.ok, true);
          const stMoved = JSON.parse(
            execFileSync(projBin, ["web", "status", "kb-mcp", "--json"], { encoding: "utf8" })
          );
          assert.equal(stMoved.status, "running");
          assert.equal(Number(stMoved.port), port2);
          assert.notEqual(stMoved.pid, stReload.pid);

          // 5) Explicit stop creates .stopped marker; re-runs (even with reload or port change) preserve .stopped
          execFileSync(projBin, ["web", "stop", "kb-mcp"], { stdio: "ignore" });
          const stoppedMarker = path.join(tmpProjState, "web-run", "kb-mcp.stopped");
          assert.equal(fs.existsSync(stoppedMarker), true);

          const resStoppedSame = runSetup({
            kbRoot: targetDir,
            skipWeb: false,
            port: port2,
            homeDir: tmpHome,
            sysBin: tmpSysBin,
          });
          assert.deepEqual(resStoppedSame.web, {
            status: "stopped",
            port: port2,
            ready: false,
          });
          assert.equal(fs.existsSync(stoppedMarker), true);
          await assert.rejects(() => fetch(`http://127.0.0.1:${port2}/health`));

          const resStoppedReload = runSetup({
            kbRoot: targetDir,
            skipWeb: false,
            reload: true,
            port: port3,
            homeDir: tmpHome,
            sysBin: tmpSysBin,
          });
          assert.deepEqual(resStoppedReload.web, {
            status: "stopped",
            port: port3,
            ready: false,
          });
          assert.equal(fs.existsSync(stoppedMarker), true);
          await assert.rejects(() => fetch(`http://127.0.0.1:${port3}/health`));

          const stStoppedMoved = JSON.parse(
            execFileSync(projBin, ["web", "status", "kb-mcp", "--json"], { encoding: "utf8" })
          );
          assert.equal(stStoppedMoved.status, "stopped");
          assert.equal(stStoppedMoved.stopped_intentionally, true);
          assert.equal(Number(stStoppedMoved.port), port3);

          // 6) Port conflict against an unmanaged listener fails closed without touching the listener
          execFileSync(projBin, ["web", "rm", "kb-mcp", "--yes"], { stdio: "ignore" });
          await new Promise((resolve) => occupier.listen(conflictPort, "127.0.0.1", resolve));
          assert.equal(occupier.listening, true);
          assert.throws(
            () =>
              runSetup({
                kbRoot: targetDir,
                skipWeb: false,
                port: conflictPort,
                homeDir: tmpHome,
                sysBin: tmpSysBin,
              }),
            /port-conflict/
          );
          assert.equal(occupier.listening, true);
        } finally {
          try {
            occupier.close();
          } catch { /* best-effort teardown */ }
          try {
            execFileSync(projBin, ["web", "rm", "kb-mcp", "--yes"], { stdio: "ignore" });
          } catch { /* best-effort teardown */ }
        }
      });
    });

    await test("runSetup configureProjWeb fails closed when kb-mcp crashes or never becomes ready", async () => {
      await withIsolatedSetupEnv(async ({ sandbox, binDir, tmpHome, tmpSysBin }) => {
        const repoProjBin = path.resolve(KB_DIR, "..", "proj", "proj");
        fs.symlinkSync(process.execPath, path.join(binDir, "node"));
        fs.symlinkSync(repoProjBin, path.join(binDir, "proj"));
        process.env.PATH = `${binDir}:/usr/bin:/bin`;
        process.env.PROJ_WEB_START_WAIT_MS = "1500";

        const badToolDir = path.join(sandbox, "bad-kb-tool");
        fs.mkdirSync(path.join(badToolDir, "skills", "researcher"), { recursive: true });
        fs.copyFileSync(
          path.join(KB_DIR, "skills", "researcher", "SKILL.md"),
          path.join(badToolDir, "skills", "researcher", "SKILL.md")
        );
        fs.writeFileSync(
          path.join(badToolDir, "kb"),
          '#!/bin/sh\nif [ "$1" = "serve" ]; then\n  echo "simulated crash" >&2\n  exit 1\nfi\nexit 0\n',
          { mode: 0o755 }
        );

        const port = await allocFreePort();
        const targetDir = path.join(sandbox, "bad-web-vault");
        try {
          assert.throws(
            () =>
              runSetup({
                kbRoot: targetDir,
                skipWeb: false,
                port,
                homeDir: tmpHome,
                sysBin: tmpSysBin,
                toolDir: badToolDir,
              }),
            /failed to stay running|did not become ready/
          );
        } finally {
          try {
            execFileSync(repoProjBin, ["web", "rm", "kb-mcp", "--yes"], { stdio: "ignore" });
          } catch { /* best-effort teardown */ }
        }
      });
    });

    await test("youtube strict URL normalization, SSRF guard, and timestamp/clip parsing", () => {
      const n1 = normalizeYouTubeUrl("https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=125s");
      assert.equal(n1.videoId, "dQw4w9WgXcQ");
      assert.equal(n1.canonicalUrl, "https://www.youtube.com/watch?v=dQw4w9WgXcQ");
      assert.equal(n1.anchorSec, 125);

      const n2 = normalizeYouTubeUrl("https://youtu.be/abcDEF12_34?t=2m05s");
      assert.equal(n2.videoId, "abcDEF12_34");
      assert.equal(n2.canonicalUrl, "https://www.youtube.com/watch?v=abcDEF12_34");
      assert.equal(n2.anchorSec, 125);

      const n3 = normalizeYouTubeUrl("http://m.youtube.com/live/xyz12345678?start=1h02m03s");
      assert.equal(n3.videoId, "xyz12345678");
      assert.equal(n3.canonicalUrl, "https://www.youtube.com/watch?v=xyz12345678");
      assert.equal(n3.anchorSec, 3723);

      const n4 = normalizeYouTubeUrl("https://youtube.com/shorts/shortID_901?t=15");
      assert.equal(n4.videoId, "shortID_901");
      assert.equal(n4.canonicalUrl, "https://www.youtube.com/watch?v=shortID_901");
      assert.equal(n4.anchorSec, 15);

      assert.equal(parseTimestampSeconds("0"), 0);
      assert.equal(parseTimestampSeconds("125"), 125);
      assert.equal(parseTimestampSeconds("2m05s"), 125);
      assert.equal(parseTimestampSeconds("1h02m03s"), 3723);

      assert.deepEqual(parseClipRange("120..180"), { startSec: 120, endSec: 180 });
      assert.deepEqual(parseClipRange("2m00s..3m00s"), { startSec: 120, endSec: 180 });
      assert.deepEqual(parseClipRange("02:00..03:00"), { startSec: 120, endSec: 180 });
      assert.deepEqual(parseClipRange("1:02:03..1:03:03"), { startSec: 3723, endSec: 3783 });

      const invalidUrls = [
        "",
        "not a url",
        "file:///etc/passwd",
        "ftp://www.youtube.com/watch?v=dQw4w9WgXcQ",
        "http://127.0.0.1/watch?v=dQw4w9WgXcQ",
        "http://169.254.169.254/latest/meta-data",
        "https://localhost/watch?v=dQw4w9WgXcQ",
        "https://youtube.com.evil.com/watch?v=dQw4w9WgXcQ",
        "https://music.youtube.com/watch?v=dQw4w9WgXcQ",
        "https://www.youtube.com./watch?v=dQw4w9WgXcQ",
        "https://user:pass@www.youtube.com/watch?v=dQw4w9WgXcQ",
        "https://www.youtube.com:8443/watch?v=dQw4w9WgXcQ",
        "https://www.youtube.com/playlist?list=PL12345",
        "https://www.youtube.com/watch?list=PL12345",
        "https://www.youtube.com/watch?v=short",
        "https://www.youtube.com/watch?v=dQw4w9WgXcQ&v=abcDEF12_34",
        "https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=-5",
        "https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=bad",
        "https://www.youtube.com/watch?v=dQw4w9WgXcQ&start=1.5",
        "https://youtu.be/dQw4w9WgXcQ/extra",
      ];
      for (const bad of invalidUrls) {
        assert.throws(() => normalizeYouTubeUrl(bad), /./, `Expected rejection for ${bad}`);
      }
      assert.throws(() => parseClipRange("180..120"), /greater than start/);
      assert.throws(() => parseClipRange("120..120"), /greater than start/);
      assert.throws(() => parseClipRange("02:75..03:00"), /Invalid clip timestamp/);
    });

    await test("youtube zero-secret redaction, CLI --api-key/--focus guards, and pi auth chain", () => {
      const secretA = "AIzaSyMockSecretGeminiKey999999";
      const secretB = "yt-mock-secret-key-8888";
      const scrubbed = redactSecrets(
        `fail key=${secretA}&other=1 x-goog-api-key: ${secretB} encoded=${encodeURIComponent(secretB)}`,
        [secretA, secretB]
      );
      assert.ok(!scrubbed.includes(secretA));
      assert.ok(!scrubbed.includes(secretB));
      assert.ok(!scrubbed.includes("AIzaSy"));
      assert.match(scrubbed, /\[REDACTED\]/);

      const sandbox = makeTempVault();
      tmpRoots.push(sandbox);
      const fakeBin = path.join(sandbox, "bin");
      fs.mkdirSync(fakeBin, { recursive: true });
      const piLog = path.join(sandbox, "pi-calls.log");
      fs.writeFileSync(
        path.join(fakeBin, "pi"),
        `#!/bin/sh\necho "$*" >> '${piLog}'\nif [ "$1" = "auth" ] && [ "$2" = "print-api-key" ] && [ "$3" = "--provider" ] && [ "$4" = "google" ]; then\n  echo "pi-resolved-gemini-key-1234"\n  exit 0\nfi\nexit 1\n`,
        { mode: 0o755 }
      );

      // KB_DISABLE_PI_AUTH=1 skips pi lookup
      const disabledCreds = resolveCredentials(
        {},
        { KB_DISABLE_PI_AUTH: "1", PATH: `${fakeBin}:/usr/bin:/bin` }
      );
      assert.equal(disabledCreds.geminiApiKey, "");
      assert.equal(disabledCreds.youtubeApiKey, "");
      assert.equal(fs.existsSync(piLog), false);

      // Mocked pi binary on PATH resolves Gemini key & inherits to youtubeApiKey
      const piCreds = resolveCredentials(
        {},
        { PATH: `${fakeBin}:/usr/bin:/bin` }
      );
      assert.equal(piCreds.geminiApiKey, "pi-resolved-gemini-key-1234");
      assert.equal(piCreds.youtubeApiKey, "pi-resolved-gemini-key-1234");
      assert.match(fs.readFileSync(piLog, "utf8"), /auth print-api-key --provider google/);

      // Env precedence over pi; explicit option precedence over env
      const envCreds = resolveCredentials(
        {},
        { GEMINI_API_KEY: "env-gemini", YOUTUBE_API_KEY: "env-yt", KB_DISABLE_PI_AUTH: "1" }
      );
      assert.equal(envCreds.geminiApiKey, "env-gemini");
      assert.equal(envCreds.youtubeApiKey, "env-yt");

      // CLI rejects --api-key variants without echoing the secret
      const isoEnv = {
        ...process.env,
        HOME: sandbox,
        KB_ROOT: path.join(sandbox, "kb"),
        KB_DISABLE_PI_AUTH: "1",
      };
      for (const badFlagArgs of [
        ["ingest-youtube", "https://youtu.be/dQw4w9WgXcQ", "--api-key", "superSecretVal123"],
        ["ingest-youtube", "https://youtu.be/dQw4w9WgXcQ", "--api-key=superSecretVal123"],
        ["ingest-youtube", "https://youtu.be/dQw4w9WgXcQ", "--gemini-api-key=superSecretVal123"],
        ["ingest-youtube", "https://youtu.be/dQw4w9WgXcQ", "--youtube-api-key", "superSecretVal123"],
      ]) {
        assert.throws(
          () => execFileSync(KB_BIN, badFlagArgs, { env: isoEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }),
          (err) => {
            const stderr = String(err.stderr || err.message || "");
            assert.match(stderr, /Refusing --/);
            assert.ok(!stderr.includes("superSecretVal123"));
            return true;
          }
        );
      }

      // CLI rejects focus > 500 chars via --focus and --focus-file inside designated kb-public-focus
      const longFocus = "a".repeat(501);
      assert.throws(
        () =>
          execFileSync(KB_BIN, ["ingest-youtube", "https://youtu.be/dQw4w9WgXcQ", "--focus", longFocus], {
            env: isoEnv,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
          }),
        (err) => /500/.test(String(err.stderr || ""))
      );

      const cliPublicFocusDir = path.join(sandbox, "kb-public-focus");
      fs.mkdirSync(cliPublicFocusDir, { recursive: true });
      const focusFile = path.join(cliPublicFocusDir, "focus.txt");
      fs.writeFileSync(focusFile, longFocus, "utf8");
      assert.throws(
        () =>
          execFileSync(KB_BIN, ["ingest-youtube", "https://youtu.be/dQw4w9WgXcQ", "--focus-file", focusFile], {
            env: { ...isoEnv, TMPDIR: sandbox },
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
          }),
        (err) => /500/.test(String(err.stderr || ""))
      );

      // CLI --help mentions ingest-youtube and invalid --max-zooms fails closed
      const helpText = execFileSync(KB_BIN, ["--help"], { env: isoEnv, encoding: "utf8" });
      assert.match(helpText, /kb ingest-youtube/);
      assert.throws(
        () =>
          execFileSync(KB_BIN, ["ingest-youtube", "https://youtu.be/dQw4w9WgXcQ", "--max-zooms=-1"], {
            env: isoEnv,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
          }),
        (err) => /--max-zooms/.test(String(err.stderr || ""))
      );
    });

    await test("youtube Pass 0 videos.list parsing, 403 -> oembed fallback, and local kb dedupe", async () => {
      const vault = makeTempVault();
      tmpRoots.push(vault);
      saveDraft(vault, {
        slug: "mcp-video-canonical",
        title: "MCP Streamable Architecture Deep Dive",
        domain: "protocols",
        summary: "Canonical note about MCP transport and Zoom-In.",
        sources: ["https://modelcontextprotocol.io/"],
        body: "Canonical body.",
      });
      promoteDraft(vault, { slug: "mcp-video-canonical" });
      saveDraft(vault, {
        slug: "mcp-video-draft",
        title: "MCP Streamable Draft Notes",
        domain: "protocols",
        summary: "Unpromoted draft on MCP transport.",
        sources: ["https://modelcontextprotocol.io/"],
        body: "Draft body.",
      });

      const desc = [
        "00:00 Intro",
        "02:15 - Architecture Overview",
        "1:02:03 Benchmarks & Code",
        "Repo: https://github.com/example/mcp-zoom,",
        "Paper: https://arxiv.org/abs/2501.00001.",
        "Wiki: https://en.wikipedia.org/wiki/Model_Context_Protocol_(MCP))",
        "Duplicate: https://github.com/example/mcp-zoom",
        "Skip YouTube: https://www.youtube.com/watch?v=otherVideo1 and https://youtu.be/otherVideo2",
      ].join("\n");

      assert.equal(parseIso8601Duration("PT1H2M10S"), 3730);
      assert.equal(parseIso8601Duration("PT45M"), 2700);
      assert.equal(parseChapters(desc).length, 3);
      assert.deepEqual(extractOutboundLinks(desc), [
        "https://github.com/example/mcp-zoom",
        "https://arxiv.org/abs/2501.00001",
        "https://en.wikipedia.org/wiki/Model_Context_Protocol_(MCP)",
      ]);

      // Primary videos.list path with header-only auth
      const ytSecret = "AIzaSyTestYoutubeSecret1234";
      const calls = [];
      const metaPrimary = await fetchVideoMetadata(
        normalizeYouTubeUrl("https://youtu.be/dQw4w9WgXcQ"),
        {
          youtubeApiKey: ytSecret,
          secrets: [ytSecret],
          fetchImpl: async (url, init) => {
            calls.push({ url, init });
            return new Response(
              JSON.stringify({
                items: [
                  {
                    snippet: {
                      title: "MCP Streamable Architecture",
                      channelTitle: "Protocol Lab",
                      publishedAt: "2026-01-15T12:00:00Z",
                      description: desc,
                    },
                    contentDetails: { duration: "PT1H2M10S" },
                    topicDetails: { topicCategories: ["https://en.wikipedia.org/wiki/Software"] },
                  },
                ],
              }),
              { status: 200, headers: { "Content-Type": "application/json" } }
            );
          },
        }
      );
      assert.equal(calls.length, 1);
      assert.ok(!calls[0].url.includes(ytSecret));
      assert.equal(calls[0].init.headers["x-goog-api-key"], ytSecret);
      assert.equal(calls[0].init.redirect, "error");
      assert.equal(metaPrimary.metadataSource, "youtube_data_api");
      assert.equal(metaPrimary.durationSec, 3730);
      assert.equal(metaPrimary.chapters.length, 3);
      assert.equal(metaPrimary.outboundLinks.length, 3);

      // 403 accessNotConfigured -> zero-auth oembed fallback (never send x-goog-api-key to oembed)
      const fallbackCalls = [];
      const metaFallback = await fetchVideoMetadata(
        normalizeYouTubeUrl("https://youtu.be/dQw4w9WgXcQ"),
        {
          youtubeApiKey: ytSecret,
          secrets: [ytSecret],
          fetchImpl: async (url, init) => {
            fallbackCalls.push({ url, init });
            if (url.includes("googleapis.com/youtube/v3")) {
              return new Response(
                JSON.stringify({
                  error: {
                    code: 403,
                    message: `YouTube Data API v3 disabled for ${ytSecret}`,
                    errors: [{ reason: "accessNotConfigured" }],
                  },
                }),
                { status: 403 }
              );
            }
            return new Response(
              JSON.stringify({ title: "MCP Streamable Talk", author_name: "Protocol Lab" }),
              { status: 200 }
            );
          },
        }
      );
      assert.equal(fallbackCalls.length, 2);
      assert.equal(fallbackCalls[1].init.headers["x-goog-api-key"], undefined);
      assert.equal(metaFallback.metadataSource, "oembed");
      assert.equal(metaFallback.title, "MCP Streamable Talk");
      assert.equal(metaFallback.channelTitle, "Protocol Lab");
      assert.ok(metaFallback.warnings.some((w) => w.includes("403") && !w.includes(ytSecret)));

      // Full ingest check verifies local KB dedupe returns both canonical & draft matches without leaking vault content
      const geminiSecret = "AIzaSyGeminiKeyTestPass0";
      const geminiBodies = [];
      const ingestRes = await ingestYouTube("https://youtu.be/dQw4w9WgXcQ", {
        kbRoot: vault,
        geminiApiKey: geminiSecret,
        youtubeApiKey: "",
        fetchImpl: async (url, init) => {
          if (url.includes("oembed")) {
            return new Response(
              JSON.stringify({ title: "MCP: Streamable? Transport!", author_name: "Lab" }),
              { status: 200 }
            );
          }
          geminiBodies.push(String(init.body || ""));
          return new Response(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    parts: [
                      {
                        text: JSON.stringify({
                          executiveThesis: "MCP thesis.",
                          speakerClaims: [{ timestampSec: 12, claim: "Uses HTTP POST.", kind: "architecture" }],
                          mentionedArtifacts: ["MCP"],
                          visualDenseSegments: [],
                        }),
                      },
                    ],
                  },
                },
              ],
              usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
            }),
            { status: 200 }
          );
        },
      });
      assert.ok(ingestRes.relatedKbMatches.some((m) => m.id === "protocols/mcp-video-canonical"));
      assert.ok(ingestRes.relatedKbMatches.some((m) => m.id === "draft:mcp-video-draft"));
      assert.ok(!geminiBodies[0].includes("Canonical body."));
      assert.ok(!geminiBodies[0].includes("Draft body."));
      assert.ok(
        ingestRes.warnings.some(
          (w) =>
            /duration/i.test(w) &&
            /unchunked request over the full video/i.test(w) &&
            /--clip only affects Pass 2/i.test(w) &&
            /YouTube Data API v3/i.test(w) &&
            !/pass --clip for long talks/i.test(w)
        )
      );
    });

    await test("youtube Pass 1 Privacy Firewall and Pass 2 window planning, sequential execution & token aggregation", async () => {
      // Window planner: merge <= 20s, clamp [10s, 120s], anchor/clip priority, maxZooms cap & 0 skip
      const planned = planZoomWindows({
        visualDenseSegments: [
          { startSec: 10, endSec: 14, reason: "Short slide" },
          { startSec: 25, endSec: 50, reason: "Code walkthrough" },
          { startSec: 200, endSec: 360, reason: "Long diagram" },
          { startSec: 400, endSec: 420, reason: "Slide 3" },
        ],
        anchorSec: 600,
        clip: { startSec: 800, endSec: 830 },
        durationSec: 1000,
        maxZooms: 3,
      });
      assert.equal(planned.length, 3);
      // Merged [10..50] kept + anchor [570..630] + clip [800..830]; 200..360 and 400..420 dropped by priority cap
      assert.deepEqual(
        planned.map((w) => [w.startSec, w.endSec]),
        [
          [10, 50],
          [570, 630],
          [800, 830],
        ]
      );
      const clampedOnly = planZoomWindows({
        visualDenseSegments: [
          { startSec: 5, endSec: 8, reason: "Too short" },
          { startSec: 100, endSec: 280, reason: "Too long" },
        ],
        durationSec: 500,
        maxZooms: 4,
      });
      assert.deepEqual(
        clampedOnly.map((w) => [w.startSec, w.endSec]),
        [
          [5, 15],
          [100, 220],
        ]
      );
      assert.deepEqual(planZoomWindows({ visualDenseSegments: [{ startSec: 10, endSec: 30, reason: "x" }], maxZooms: 0 }), []);

      const geminiSecret = "AIzaSyGeminiPass12Secret";
      const requests = [];
      let inFlight = 0;
      let maxInFlight = 0;

      const res = await ingestYouTube("https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=9m00s", {
        geminiApiKey: geminiSecret,
        youtubeApiKey: geminiSecret,
        focus: "Extract MCP flags",
        clip: "12m00s..12m25s",
        maxZooms: 3,
        fetchImpl: async (url, init) => {
          if (url.includes("googleapis.com/youtube/v3")) {
            return new Response(
              JSON.stringify({
                items: [
                  {
                    snippet: { title: "Demo Video", channelTitle: "Dev", description: "See https://example.com/spec" },
                    contentDetails: { duration: "PT20M" },
                  },
                ],
              }),
              { status: 200 }
            );
          }
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise((r) => setTimeout(r, 10));
          const body = JSON.parse(String(init.body));
          requests.push({ url, headers: init.headers, redirect: init.redirect, body });
          inFlight -= 1;

          const isPass1 = body.generationConfig.mediaResolution === "MEDIA_RESOLUTION_LOW";
          if (isPass1) {
            return new Response(
              JSON.stringify({
                candidates: [
                  {
                    content: {
                      parts: [
                        {
                          text: JSON.stringify({
                            executiveThesis: "Demonstrates zoom pipeline.",
                            speakerClaims: [{ timestampSec: 65, claim: "0.5fps saves tokens", kind: "benchmark" }],
                            mentionedArtifacts: ["kb", "gemini"],
                            visualDenseSegments: [
                              { startSec: 60, endSec: 80, reason: "CLI table" },
                              { startSec: 95, endSec: 110, reason: "Config snippet" },
                            ],
                          }),
                        },
                      ],
                    },
                  },
                ],
                usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 200, totalTokenCount: 1200 },
              }),
              { status: 200 }
            );
          }
          return new Response(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    parts: [
                      {
                        text: JSON.stringify({
                          summary: "Readable slide OCR",
                          slidesAndCode: [
                            {
                              timestampSec: 68,
                              title: "CLI Flags",
                              ocrText: "--max-zooms 4",
                              codeSnippet: "kb ingest-youtube <url>",
                              visualTakeaway: "Zoom-In caps slices at 4 by default",
                            },
                          ],
                        }),
                      },
                    ],
                  },
                },
              ],
              usageMetadata: { promptTokenCount: 400, candidatesTokenCount: 100, totalTokenCount: 500 },
            }),
            { status: 200 }
          );
        },
      });

      assert.equal(maxInFlight, 1);
      // 1 Pass 1 request + 3 Pass 2 requests (merged 60..110, anchor 510..570, clip 720..745)
      assert.equal(requests.length, 4);
      for (const req of requests) {
        assert.ok(!req.url.includes(geminiSecret));
        assert.equal(req.headers["x-goog-api-key"], geminiSecret);
        assert.equal(req.redirect, "error");
        assert.equal(req.body.contents[0].parts[0].fileData.fileUri, "https://www.youtube.com/watch?v=dQw4w9WgXcQ");
      }
      assert.equal(requests[0].body.generationConfig.mediaResolution, "MEDIA_RESOLUTION_LOW");
      assert.equal(requests[0].body.contents[0].parts[0].videoMetadata.fps, 0.5);
      for (const p2 of requests.slice(1)) {
        assert.equal(p2.body.generationConfig.mediaResolution, "MEDIA_RESOLUTION_HIGH");
        assert.equal(p2.body.contents[0].parts[0].videoMetadata.fps, 1.0);
      }
      assert.equal(res.pass2.zoomStatus, "complete");
      assert.equal(res.pass2.zoomSlices.length, 3);
      assert.deepEqual(res.usageMetadata, {
        promptTokenCount: 2200,
        candidatesTokenCount: 500,
        totalTokenCount: 2700,
        requests: { pass1: 1, pass2: 3, total: 4 },
        httpAttempts: { pass1: 1, pass2: 3, total: 4 },
      });
    });

    await test("youtube > 2h chunked Pass 1, bounded Retry-After retry, and partial_quota_limited degradation", async () => {
      const geminiSecret = "AIzaSyChunkAndRetrySecret";
      const sleepCalls = [];
      const pass1Offsets = [];
      let slice2Attempts = 0;

      const res = await ingestYouTube("https://www.youtube.com/watch?v=longTalk123", {
        geminiApiKey: geminiSecret,
        youtubeApiKey: geminiSecret,
        sleepImpl: async (ms) => {
          sleepCalls.push(ms);
        },
        fetchImpl: async (url, init) => {
          if (url.includes("googleapis.com/youtube/v3")) {
            return new Response(
              JSON.stringify({
                items: [
                  {
                    snippet: { title: "2.5h Deep Architecture Talk", channelTitle: "Conf" },
                    contentDetails: { duration: "PT2H30M" },
                  },
                ],
              }),
              { status: 200 }
            );
          }
          const body = JSON.parse(String(init.body));
          const part0 = body.contents[0].parts[0];
          if (body.generationConfig.mediaResolution === "MEDIA_RESOLUTION_LOW") {
            pass1Offsets.push([part0.videoMetadata.startOffset, part0.videoMetadata.endOffset]);
            const idx = pass1Offsets.length;
            return new Response(
              JSON.stringify({
                candidates: [
                  {
                    content: {
                      parts: [
                        {
                          text: JSON.stringify({
                            executiveThesis: `Chunk ${idx} thesis.`,
                            speakerClaims: [{ timestampSec: (idx - 1) * 3600 + 30, claim: `Claim ${idx}`, kind: "claim" }],
                            mentionedArtifacts: [`Artifact${idx}`],
                            visualDenseSegments:
                              idx === 1
                                ? [
                                    { startSec: 100, endSec: 120, reason: "Slice 1" },
                                    { startSec: 300, endSec: 320, reason: "Slice 2" },
                                    { startSec: 600, endSec: 620, reason: "Slice 3" },
                                  ]
                                : [],
                          }),
                        },
                      ],
                    },
                  },
                ],
                usageMetadata: { promptTokenCount: 500, candidatesTokenCount: 100, totalTokenCount: 600 },
              }),
              { status: 200 }
            );
          }

          // Pass 2: Slice 1 retries once on 429 Retry-After: 2, Slice 2 hits persistent 429 Retry-After: 60 (> 15s cap)
          const startOffset = part0.videoMetadata.startOffset;
          if (startOffset === "100s") {
            slice2Attempts += 1;
            if (slice2Attempts === 1) {
              return new Response(
                JSON.stringify({ error: { status: "RESOURCE_EXHAUSTED", message: `rate limit ${geminiSecret}` } }),
                { status: 429, headers: { "Retry-After": "2" } }
              );
            }
            return new Response(
              JSON.stringify({
                candidates: [
                  {
                    content: {
                      parts: [
                        {
                          text: JSON.stringify({
                            summary: "Recovered Slice 1",
                            slidesAndCode: [],
                          }),
                        },
                      ],
                    },
                  },
                ],
                usageMetadata: { promptTokenCount: 250, candidatesTokenCount: 50, totalTokenCount: 300 },
              }),
              { status: 200 }
            );
          }

          return new Response(
            JSON.stringify({ error: { status: "RESOURCE_EXHAUSTED", message: `quota exceeded ${geminiSecret}` } }),
            { status: 429, headers: { "Retry-After": "60" } }
          );
        },
      });

      assert.deepEqual(pass1Offsets, [
        ["0s", "3600s"],
        ["3600s", "7200s"],
        ["7200s", "9000s"],
      ]);
      assert.deepEqual(sleepCalls, [2000]);
      assert.equal(res.pass1.chunks, 3);
      assert.equal(res.pass1.speakerClaims.length, 3);
      assert.equal(res.pass2.zoomStatus, "partial_quota_limited");
      assert.equal(res.pass2.zoomSlices.length, 1);
      assert.equal(res.pass2.zoomSlices[0].summary, "Recovered Slice 1");
      assert.deepEqual(res.usageMetadata.requests, { pass1: 3, pass2: 2, total: 5 });
      assert.deepEqual(res.usageMetadata.httpAttempts, { pass1: 3, pass2: 3, total: 6 });
      assert.ok(res.warnings.some((w) => w.includes("partial") || w.includes("quota")));
      assert.ok(res.warnings.every((w) => !w.includes(geminiSecret)));
    });

    await test("async kb_ingest_youtube over ordered stdio MCP queue and auth-gated HTTP POST /mcp", async () => {
      const vault = makeTempVault();
      tmpRoots.push(vault);
      initVault(vault);
      process.env.KB_MCP_TOKEN = "yt-mcp-secret-token";

      const geminiSecret = "AIzaSyMcpMockKey12345";
      const mockYoutubeOpts = {
        geminiApiKey: geminiSecret,
        youtubeApiKey: "",
        fetchImpl: async (url) => {
          if (url.includes("oembed")) {
            return new Response(JSON.stringify({ title: "MCP Async Talk", author_name: "Host" }), { status: 200 });
          }
          await new Promise((r) => setTimeout(r, 40));
          return new Response(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    parts: [
                      {
                        text: JSON.stringify({
                          executiveThesis: "Async stdio & HTTP work cleanly.",
                          speakerClaims: [{ timestampSec: 15, claim: "Ordered queue prevents interleaving", kind: "architecture" }],
                          mentionedArtifacts: ["MCP"],
                          visualDenseSegments: [],
                        }),
                      },
                    ],
                  },
                },
              ],
              usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, totalTokenCount: 120 },
            }),
            { status: 200 }
          );
        },
      };

      // 1. In-process stdio server sequential promise queue test
      const inStream = new PassThrough();
      const outStream = new PassThrough();
      const stdioLines = [];
      let outBuf = "";
      outStream.on("data", (chunk) => {
        outBuf += chunk.toString("utf8");
        let idx;
        while ((idx = outBuf.indexOf("\n")) !== -1) {
          const line = outBuf.slice(0, idx).trim();
          outBuf = outBuf.slice(idx + 1);
          if (line) stdioLines.push(JSON.parse(line));
        }
      });

      const rl = runStdioServer(vault, {
        input: inStream,
        output: outStream,
        youtubeOptions: mockYoutubeOpts,
      });

      inStream.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 10,
          method: "tools/call",
          params: { name: "kb_ingest_youtube", arguments: { url: "https://youtu.be/dQw4w9WgXcQ", max_zooms: 0 } },
        }) + "\n"
      );
      inStream.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 11,
          method: "tools/call",
          params: { name: "kb_status", arguments: {} },
        }) + "\n"
      );
      inStream.write(
        JSON.stringify([
          { jsonrpc: "2.0", id: 12, method: "ping" },
          { jsonrpc: "2.0", id: 13, method: "tools/call", params: { name: "kb_ingest_youtube", arguments: { url: "https://youtu.be/dQw4w9WgXcQ" } } },
        ]) + "\n"
      );
      inStream.end();
      await rl.done;

      assert.equal(stdioLines.length, 3);
      assert.equal(stdioLines[0].id, 10);
      assert.equal(stdioLines[1].id, 11);
      assert.ok(Array.isArray(stdioLines[2]));
      assert.deepEqual(
        stdioLines[2].map((r) => r.id),
        [12, 13]
      );
      const stdioIngest = JSON.parse(stdioLines[0].result.content[0].text);
      assert.equal(stdioIngest.videoId, "dQw4w9WgXcQ");

      // 2. Streamable HTTP POST /mcp auth gating & batch execution
      const server = createHttpServer(vault, { youtubeOptions: mockYoutubeOpts });
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address();
      const baseUrl = `http://127.0.0.1:${port}`;

      try {
        const unauthList = await fetch(`${baseUrl}/mcp`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        }).then((r) => r.json());
        assert.ok(!unauthList.result.tools.some((t) => t.name === "kb_ingest_youtube"));

        const unauthCall = await fetch(`${baseUrl}/mcp`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "kb_ingest_youtube", arguments: { url: "https://youtu.be/dQw4w9WgXcQ" } },
          }),
        }).then((r) => r.json());
        assert.equal(unauthCall.error.code, -32001);

        const authCall = await fetch(`${baseUrl}/mcp`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer yt-mcp-secret-token",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: {
              name: "kb_ingest_youtube",
              arguments: { url: "https://youtu.be/dQw4w9WgXcQ", focus: "Check async HTTP" },
            },
          }),
        }).then((r) => r.json());
        assert.ok(!authCall.error && !authCall.result.isError);
        const httpIngest = JSON.parse(authCall.result.content[0].text);
        assert.equal(httpIngest.pass1.executiveThesis, "Async stdio & HTTP work cleanly.");

        // Batch HTTP call + fail-closed focus > 500
        const batchRes = await fetch(`${baseUrl}/mcp`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer yt-mcp-secret-token",
          },
          body: JSON.stringify([
            {
              jsonrpc: "2.0",
              id: 4,
              method: "tools/call",
              params: {
                name: "kb_ingest_youtube",
                arguments: { url: "https://youtu.be/dQw4w9WgXcQ", focus: "x".repeat(501) },
              },
            },
            { jsonrpc: "2.0", id: 5, method: "ping" },
          ]),
        }).then((r) => r.json());
        assert.equal(batchRes.length, 2);
        assert.equal(batchRes[0].id, 4);
        assert.equal(batchRes[0].result.isError, true);
        assert.match(batchRes[0].result.content[0].text, /500/);
        assert.equal(batchRes[1].id, 5);
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    });

    await test("youtube --focus-file & --focus public-input boundary (designated kb-public-focus + synthetic files)", async () => {
      const sandbox = makeTempVault();
      tmpRoots.push(sandbox);

      const tmpHome = path.join(sandbox, "home");
      const tmpKb = path.join(sandbox, "kb");
      const tmpProjRoot = path.join(sandbox, "projects");
      const tmpWorkspaces = path.join(tmpHome, "orca", "workspaces");
      const tmpRootDir = path.join(sandbox, "tmp");
      const publicDir = path.join(tmpRootDir, "kb-public-focus");
      const customPublicDir = path.join(sandbox, "custom-public-focus");
      const repoDir = path.join(sandbox, "repo");
      const worktreeDir = path.join(sandbox, "worktree-repo");

      fs.mkdirSync(path.join(tmpHome, ".pi", "agent"), { recursive: true });
      fs.mkdirSync(path.join(tmpHome, ".ssh"), { recursive: true });
      fs.mkdirSync(path.join(tmpKb, "notes", "security"), { recursive: true });
      fs.mkdirSync(path.join(tmpKb, "drafts"), { recursive: true });
      fs.mkdirSync(path.join(tmpProjRoot, "oss"), { recursive: true });
      fs.mkdirSync(path.join(tmpWorkspaces, "proj"), { recursive: true });
      fs.mkdirSync(path.join(repoDir, ".devcontainer"), { recursive: true });
      fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });
      fs.mkdirSync(path.join(repoDir, "docs"), { recursive: true });
      fs.mkdirSync(path.join(worktreeDir, "docs"), { recursive: true });
      fs.writeFileSync(path.join(worktreeDir, ".git"), "gitdir: ../.git/worktrees/wt\n", "utf8");
      fs.mkdirSync(publicDir, { recursive: true });
      fs.mkdirSync(customPublicDir, { recursive: true });

      const env = {
        HOME: tmpHome,
        KB_ROOT: tmpKb,
        PROJ_ROOT: tmpProjRoot,
        TMPDIR: tmpRootDir,
      };

      const validTxt = path.join(publicDir, "angle.txt");
      const validMd = path.join(publicDir, "NOTES.MD");
      const customMd = path.join(customPublicDir, "custom.md");
      fs.writeFileSync(validTxt, "  Focus on CLI flags and SQLite schema.  \n", "utf8");
      fs.writeFileSync(validMd, "# Focus\nExtract token counts.\n", "utf8");
      fs.writeFileSync(customMd, "Custom designated public focus.\n", "utf8");

      assert.equal(
        readPublicFocusFile(validTxt, { kbRoot: tmpKb, env }),
        "Focus on CLI flags and SQLite schema."
      );
      assert.equal(
        readPublicFocusFile(validMd, { kbRoot: tmpKb, env }),
        "# Focus\nExtract token counts."
      );
      assert.equal(
        readPublicFocusFile(customMd, {
          kbRoot: tmpKb,
          env: { ...env, KB_PUBLIC_FOCUS_DIR: customPublicDir },
        }),
        "Custom designated public focus."
      );

      // 1 & 2. Ordinary benign .md/.txt files inside synthetic Git repos/worktrees or outside kb-public-focus fail BEFORE reading
      const repoBenignMd = path.join(repoDir, "docs", "notes.md");
      const worktreeBenignMd = path.join(worktreeDir, "docs", "notes.md");
      const randomOutsideMd = path.join(sandbox, "random.md");
      const projNotesMd = path.join(tmpProjRoot, "oss", "notes.md");
      const wsNotesMd = path.join(tmpWorkspaces, "proj", "notes.md");
      fs.writeFileSync(repoBenignMd, "# Benign repo note\nArchitecture summary.\n", { mode: 0o000 });
      fs.writeFileSync(worktreeBenignMd, "# Benign worktree note\n", { mode: 0o000 });
      fs.writeFileSync(randomOutsideMd, "Random file outside kb-public-focus.", { mode: 0o000 });
      fs.writeFileSync(projNotesMd, "Project note.", { mode: 0o000 });
      fs.writeFileSync(wsNotesMd, "Workspace note.", { mode: 0o000 });

      for (const [outsidePath, pat] of [
        [repoBenignMd, /Git repository/i],
        [worktreeBenignMd, /Git repository/i],
        [randomOutsideMd, /designated public-input directory/i],
        [projNotesMd, /protected Knowledge vault, workspace/i],
        [wsNotesMd, /protected Knowledge vault, workspace/i],
      ]) {
        assert.throws(
          () => readPublicFocusFile(outsidePath, { kbRoot: tmpKb, env }),
          (err) => {
            assert.match(err.message, pat, `Unexpected error for ${outsidePath}: ${err.message}`);
            assert.ok(!/EACCES|permission denied/i.test(err.message), `File was opened before guard: ${err.message}`);
            return true;
          }
        );
      }

      // 3. Misconfigured KB_PUBLIC_FOCUS_DIR pointing at Git checkout, vault, workspaces, bare TMPDIR/HOME, or symlink fails closed
      const symlinkPublicDir = path.join(sandbox, "symlink-public-focus");
      fs.symlinkSync(customPublicDir, symlinkPublicDir);
      const misconfiguredDirs = [
        [repoDir, /Git repository/i],
        [path.join(repoDir, "docs"), /Git repository/i],
        [worktreeDir, /Git repository/i],
        [tmpKb, /protected Knowledge vault, workspace/i],
        [tmpProjRoot, /protected Knowledge vault, workspace/i],
        [tmpWorkspaces, /protected Knowledge vault, workspace/i],
        [tmpRootDir, /bare temp root/i],
        [tmpHome, /bare temp root/i],
        ["/", /bare temp root/i],
        [symlinkPublicDir, /symbolic links/i],
      ];
      for (const [badDir, pat] of misconfiguredDirs) {
        assert.throws(
          () =>
            readPublicFocusFile(path.join(badDir, "notes.md"), {
              kbRoot: tmpKb,
              env: { ...env, KB_PUBLIC_FOCUS_DIR: badDir },
            }),
          (err) => {
            assert.match(err.message, pat, `Unexpected dir error for ${badDir}: ${err.message}`);
            return true;
          }
        );
      }

      // 4. Symlink inside kb-public-focus pointing out to a repo .md file (and symlinked subdir) rejected BEFORE reading
      const symlinkOutMd = path.join(publicDir, "out-link.md");
      const symlinkSubdir = path.join(publicDir, "sub-link");
      fs.symlinkSync(repoBenignMd, symlinkOutMd);
      fs.symlinkSync(path.join(repoDir, "docs"), symlinkSubdir);

      assert.throws(
        () => readPublicFocusFile(symlinkOutMd, { kbRoot: tmpKb, env }),
        /symbolic links/i
      );
      assert.throws(
        () => readPublicFocusFile(path.join(symlinkSubdir, "notes.md"), { kbRoot: tmpKb, env }),
        /symbolic links/i
      );

      // Round 1 protected/disallowed inputs inside or outside kb-public-focus also fail closed before reading
      const vaultMd = path.join(tmpKb, "notes", "security", "private-note.md");
      const vaultDraft = path.join(tmpKb, "drafts", "draft.txt");
      const envFile = path.join(publicDir, ".env");
      const dotTxt = path.join(publicDir, ".hidden.txt");
      const piAuth = path.join(tmpHome, ".pi", "agent", "auth.json");
      const sshPrompt = path.join(tmpHome, ".ssh", "prompt.txt");
      const devEnv = path.join(repoDir, ".devcontainer", ".env");
      const devPrompt = path.join(repoDir, ".devcontainer", "prompt.txt");
      const gitPrompt = path.join(repoDir, ".git", "prompt.txt");
      const sourceJs = path.join(publicDir, "script.mjs");
      const cfgJson = path.join(publicDir, "config.json");
      const credTxt = path.join(publicDir, "my-credentials.txt");
      const oversizeTxt = path.join(publicDir, "oversize.txt");

      fs.writeFileSync(vaultMd, "PRIVATE_VAULT_SENTINEL", "utf8");
      fs.writeFileSync(vaultDraft, "PRIVATE_DRAFT_SENTINEL", "utf8");
      fs.writeFileSync(envFile, "GEMINI_API_KEY=fakeSecretEnvValue1234", "utf8");
      fs.writeFileSync(dotTxt, "hidden text", "utf8");
      fs.writeFileSync(piAuth, "{\"google\":{\"key\":\"fakePiAuth123\"}}", "utf8");
      fs.writeFileSync(sshPrompt, "ssh sentinel", "utf8");
      fs.writeFileSync(devEnv, "KB_MCP_TOKEN=fakeDevEnv1234", "utf8");
      fs.writeFileSync(devPrompt, "devcontainer prompt", "utf8");
      fs.writeFileSync(gitPrompt, "git prompt", "utf8");
      fs.writeFileSync(sourceJs, "console.log('secret');", "utf8");
      fs.writeFileSync(cfgJson, "{\"a\":1}", "utf8");
      fs.writeFileSync(credTxt, "cred sentinel", "utf8");
      fs.writeFileSync(oversizeTxt, "x".repeat(2049), "utf8");

      const rejectedFiles = [
        [vaultMd, /protected/i],
        [vaultDraft, /protected/i],
        [envFile, /dotfiles/i],
        [dotTxt, /dotfiles/i],
        [piAuth, /credential|protected/i],
        [sshPrompt, /protected/i],
        [devEnv, /dotfiles/i],
        [devPrompt, /protected/i],
        [gitPrompt, /protected/i],
        [sourceJs, /only public \.txt and \.md/i],
        [cfgJson, /only public \.txt and \.md/i],
        [credTxt, /credential or secret/i],
        [oversizeTxt, /2048 byte limit/i],
      ];

      for (const [badPath, errPattern] of rejectedFiles) {
        assert.throws(
          () => readPublicFocusFile(badPath, { kbRoot: tmpKb, env }),
          (err) => {
            assert.match(err.message, errPattern, `Unexpected error for ${badPath}: ${err.message}`);
            assert.ok(!err.message.includes("PRIVATE_VAULT_SENTINEL"));
            assert.ok(!err.message.includes("fakeSecretEnvValue1234"));
            return true;
          }
        );
      }

      // Secret-like markers and NUL/binary bytes inside .txt and --focus fail closed before any outbound call
      const secretBodies = [
        "-----BEGIN RSA PRIVATE KEY-----\nfakekeydata",
        "Check AIzaSyFakeKeyMarker1234567890abcdefg",
        "Use sk-proj-fakeOpenAiToken1234567",
        "Token ghp_fakeGitHubToken1234567890",
        "orca://pair?code=fakePairingSecret",
        "GEMINI_API_KEY=fakeInlineSecret1234",
        "Contains\u0000nullbyte",
      ];
      let fetchCalled = false;
      for (let i = 0; i < secretBodies.length; i++) {
        const markerFile = path.join(publicDir, `bad-${i}.txt`);
        fs.writeFileSync(markerFile, secretBodies[i], "utf8");
        assert.throws(
          () => readPublicFocusFile(markerFile, { kbRoot: tmpKb, env }),
          /secret-like|binary\/NUL/i
        );
        await assert.rejects(
          () =>
            ingestYouTube("https://youtu.be/dQw4w9WgXcQ", {
              geminiApiKey: "test-gemini-key-9876",
              focus: secretBodies[i],
              fetchImpl: async () => {
                fetchCalled = true;
                throw new Error("Should not reach fetch");
              },
            }),
          (err) => {
            assert.match(err.message, /secret-like|binary|control/i);
            assert.ok(!err.message.includes("fakeGitHubToken"));
            assert.ok(!err.message.includes("fakeOpenAiToken"));
            return true;
          }
        );
      }
      await assert.rejects(
        () =>
          ingestYouTube("https://youtu.be/dQw4w9WgXcQ", {
            geminiApiKey: "resolved-secret-xyz987",
            focus: "Leak resolved-secret-xyz987 here",
            fetchImpl: async () => {
              fetchCalled = true;
              throw new Error("Should not reach fetch");
            },
          }),
        (err) => {
          assert.match(err.message, /resolved API key substring/i);
          assert.ok(!err.message.includes("resolved-secret-xyz987"));
          return true;
        }
      );
      assert.equal(fetchCalled, false);

      // CLI rejects protected --focus-file & outside files before network, and accepts valid file inside kb-public-focus
      const isoCliEnv = {
        ...process.env,
        HOME: tmpHome,
        KB_ROOT: tmpKb,
        PROJ_ROOT: tmpProjRoot,
        TMPDIR: tmpRootDir,
        KB_DISABLE_PI_AUTH: "1",
      };
      assert.throws(
        () =>
          execFileSync(
            KB_BIN,
            ["ingest-youtube", "https://youtu.be/dQw4w9WgXcQ", "--focus-file", vaultMd],
            { env: isoCliEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
          ),
        (err) => {
          const stderr = String(err.stderr || "");
          assert.match(stderr, /protected/i);
          assert.ok(!stderr.includes("PRIVATE_VAULT_SENTINEL"));
          return true;
        }
      );

      assert.throws(
        () =>
          execFileSync(
            KB_BIN,
            ["ingest-youtube", "https://youtu.be/dQw4w9WgXcQ", "--focus-file", repoBenignMd],
            { env: isoCliEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
          ),
        (err) => /Git repository/i.test(String(err.stderr || ""))
      );

      // 5. Valid synthetic public .txt focus file inside isolated kb-public-focus passes CLI gate and proceeds to key check
      assert.throws(
        () =>
          execFileSync(
            KB_BIN,
            ["ingest-youtube", "https://youtu.be/dQw4w9WgXcQ", "--focus-file", validTxt],
            { env: isoCliEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
          ),
        (err) => /Missing Gemini API key/.test(String(err.stderr || ""))
      );
    });

    await test("youtube full-lifecycle HTTP deadline aborts stalled response body cleanly across stdio MCP", async () => {
      const vault = makeTempVault();
      tmpRoots.push(vault);
      initVault(vault);

      const sockets = new Set();
      const stalledResponses = [];
      const mockServer = http.createServer((req, res) => {
        if (req.url?.startsWith("/oembed")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ title: "Stall Test Video", author_name: "Tester" }));
          return;
        }
        // Send 200 OK headers immediately, then stall body indefinitely
        res.writeHead(200, { "Content-Type": "application/json" });
        res.flushHeaders();
        stalledResponses.push(res);
      });
      mockServer.on("connection", (sock) => {
        sockets.add(sock);
        sock.on("close", () => sockets.delete(sock));
      });

      await new Promise((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
      const { port } = mockServer.address();
      const serverBase = `http://127.0.0.1:${port}`;

      try {
        const inStream = new PassThrough();
        const outStream = new PassThrough();
        const stdioReplies = [];
        let outBuf = "";
        outStream.on("data", (chunk) => {
          outBuf += chunk.toString("utf8");
          let idx;
          while ((idx = outBuf.indexOf("\n")) !== -1) {
            const line = outBuf.slice(0, idx).trim();
            outBuf = outBuf.slice(idx + 1);
            if (line) stdioReplies.push(JSON.parse(line));
          }
        });

        const rl = runStdioServer(vault, {
          input: inStream,
          output: outStream,
          youtubeOptions: {
            geminiApiKey: "test-stalled-key-123",
            youtubeApiKey: "",
            oembedBase: `${serverBase}/oembed`,
            geminiApiBase: serverBase,
            timeoutMs: 150,
          },
        });

        inStream.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "kb_ingest_youtube",
              arguments: { url: "https://youtu.be/dQw4w9WgXcQ" },
            },
          }) + "\n"
        );
        inStream.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "kb_status", arguments: {} },
          }) + "\n"
        );
        inStream.end();
        await rl.done;

        assert.equal(stdioReplies.length, 2);
        assert.equal(stdioReplies[0].id, 1);
        assert.equal(stdioReplies[0].result.isError, true);
        assert.match(stdioReplies[0].result.content[0].text, /timed out|aborted/i);
        assert.equal(stdioReplies[1].id, 2);
        assert.ok(!stdioReplies[1].result.isError);
        const statusPayload = JSON.parse(stdioReplies[1].result.content[0].text);
        assert.equal(statusPayload.notesCount, 0);

        // Also verify Pass 0 oEmbed stalled response body aborts cleanly on deadline
        const stallOembedServer = http.createServer((_req, res) => {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.flushHeaders();
          stalledResponses.push(res);
        });
        stallOembedServer.on("connection", (sock) => {
          sockets.add(sock);
          sock.on("close", () => sockets.delete(sock));
        });
        await new Promise((resolve) => stallOembedServer.listen(0, "127.0.0.1", resolve));
        try {
          const oembedMeta = await fetchVideoMetadata(
            normalizeYouTubeUrl("https://youtu.be/dQw4w9WgXcQ"),
            {
              youtubeApiKey: "",
              oembedBase: `http://127.0.0.1:${stallOembedServer.address().port}/oembed`,
              timeoutMs: 120,
            }
          );
          assert.equal(oembedMeta.metadataSource, "none");
          assert.ok(oembedMeta.warnings.some((w) => /timed out|aborted/i.test(w)));
        } finally {
          await new Promise((resolve) => stallOembedServer.close(resolve));
        }
      } finally {
        for (const r of stalledResponses) {
          try {
            r.destroy();
          } catch { /* best-effort teardown */ }
        }
        for (const s of sockets) {
          try {
            s.destroy();
          } catch { /* best-effort teardown */ }
        }
        await new Promise((resolve) => mockServer.close(resolve));
      }
    });

    await test("youtube scrubs secrets and allowlists apiStatus across all thrown error properties", async () => {
      const leakedSecret = "AIzaSySurfacedErrSecret99999";

      const assertNoSecretLeak = (err, expectedApiStatus) => {
        assert.equal(err.apiStatus, expectedApiStatus);
        assert.ok(!err.message.includes(leakedSecret));
        const ownProps = Object.fromEntries(
          Object.getOwnPropertyNames(err).map((k) => [k, err[k]])
        );
        const serialized = JSON.stringify(ownProps);
        assert.ok(!serialized.includes(leakedSecret));
        const inspected = util.inspect(err, { showHidden: true, depth: 5 });
        assert.ok(!inspected.includes(leakedSecret));
      };

      // Canonical RPC status preserved while message secret is scrubbed
      await assert.rejects(
        () =>
          ingestYouTube("https://youtu.be/dQw4w9WgXcQ", {
            geminiApiKey: leakedSecret,
            youtubeApiKey: "",
            fetchImpl: async (url) => {
              if (url.includes("oembed")) {
                return new Response(JSON.stringify({ title: "T", author_name: "A" }), { status: 200 });
              }
              return new Response(
                JSON.stringify({
                  error: {
                    code: 403,
                    status: "PERMISSION_DENIED",
                    message: `API key ${leakedSecret} rejected`,
                  },
                }),
                { status: 403 }
              );
            },
          }),
        (err) => {
          assertNoSecretLeak(err, "PERMISSION_DENIED");
          return true;
        }
      );

      // Unrecognized/non-enum error.status containing secret is normalized to null and scrubbed everywhere
      await assert.rejects(
        () =>
          ingestYouTube("https://youtu.be/dQw4w9WgXcQ", {
            geminiApiKey: leakedSecret,
            youtubeApiKey: "",
            fetchImpl: async (url) => {
              if (url.includes("oembed")) {
                return new Response(JSON.stringify({ title: "T", author_name: "A" }), { status: 200 });
              }
              return new Response(
                JSON.stringify({
                  error: {
                    code: 500,
                    status: `NON_ENUM_${leakedSecret}`,
                    message: `Internal leak ${leakedSecret}`,
                  },
                }),
                { status: 500 }
              );
            },
          }),
        (err) => {
          assertNoSecretLeak(err, null);
          assert.ok(!err.message.includes("NON_ENUM_"));
          return true;
        }
      );
    });

    await test("youtube planZoomWindows preserves multiple explicit focal ranges without cropping", () => {
      // ?t=100 -> [70, 130], dense [135, 195], --clip 200..260 -> combined 190s (> 120s)
      const wins = planZoomWindows({
        visualDenseSegments: [{ startSec: 135, endSec: 195, reason: "Dense bridge segment" }],
        anchorSec: 100,
        clip: { startSec: 200, endSec: 260 },
        durationSec: 400,
        maxZooms: 4,
      });

      assert.ok(wins.every((w) => w.endSec - w.startSec >= 10 && w.endSec - w.startSec <= 120));
      const coversAnchor = wins.some(
        (w) => w.startSec <= 70 && w.endSec >= 130 && w.reason.includes("URL timestamp anchor")
      );
      const coversClip = wins.some(
        (w) => w.startSec <= 200 && w.endSec >= 260 && w.reason.includes("Explicit clip")
      );
      assert.equal(coversAnchor, true);
      assert.equal(coversClip, true);

      // Clamping non-priority merged group excludes reasons from non-overlapping tail segments
      const clampedWins = planZoomWindows({
        visualDenseSegments: [
          { startSec: 100, endSec: 160, reason: "Keep A" },
          { startSec: 170, endSec: 210, reason: "Keep B" },
          { startSec: 225, endSec: 280, reason: "Drop C" },
        ],
        durationSec: 400,
        maxZooms: 4,
      });
      assert.equal(clampedWins.length, 1);
      assert.deepEqual([clampedWins[0].startSec, clampedWins[0].endSec], [100, 220]);
      assert.match(clampedWins[0].reason, /Keep A/);
      assert.match(clampedWins[0].reason, /Keep B/);
      assert.ok(!clampedWins[0].reason.includes("Drop C"));
    });

    await test("youtube default-model 503/timeout fallback to gemini-flash-lite-latest vs pinned model fail-closed", async () => {
      assert.equal(DEFAULT_GEMINI_MODEL, "gemini-flash-latest");
      assert.equal(DEFAULT_FALLBACK_GEMINI_MODEL, "gemini-flash-lite-latest");

      const makePass1Ok = (segments = [{ startSec: 20, endSec: 40, reason: "Code slide" }]) =>
        new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        executiveThesis: "Resilient talk summary.",
                        observedDurationSec: 600,
                        speakerClaims: [{ timestampSec: 25, claim: "Fallback claim.", kind: "architecture" }],
                        mentionedArtifacts: ["kb"],
                        visualDenseSegments: segments,
                      }),
                    },
                  ],
                },
              },
            ],
            usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 25, totalTokenCount: 125 },
          }),
          { status: 200 }
        );

      const makePass2Ok = (summary = "Zoom OCR OK") =>
        new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        summary,
                        slidesAndCode: [
                          { timestampSec: 25, title: "Slide", ocrText: "kb", codeSnippet: "", visualTakeaway: summary },
                        ],
                      }),
                    },
                  ],
                },
              },
            ],
            usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 15, totalTokenCount: 65 },
          }),
          { status: 200 }
        );

      const extractModel = (url) => {
        const m = String(url).match(/\/models\/([^/:]+):generateContent/);
        return m ? decodeURIComponent(m[1]) : "";
      };

      // 1. Healthy unpinned default -> requestedModel === model === DEFAULT_GEMINI_MODEL
      {
        const calledModels = [];
        const res = await ingestYouTube("https://youtu.be/dQw4w9WgXcQ", {
          geminiApiKey: "AIzaSyFallbackHealthy123",
          youtubeApiKey: "",
          sleepImpl: async () => {},
          fetchImpl: async (url, init) => {
            if (url.includes("oembed")) {
              return new Response(JSON.stringify({ title: "Healthy Talk", author_name: "Host" }), { status: 200 });
            }
            calledModels.push(extractModel(url));
            const body = JSON.parse(String(init.body));
            return body.generationConfig.mediaResolution === "MEDIA_RESOLUTION_LOW"
              ? makePass1Ok()
              : makePass2Ok();
          },
        });
        assert.equal(res.requestedModel, DEFAULT_GEMINI_MODEL);
        assert.equal(res.model, DEFAULT_GEMINI_MODEL);
        assert.deepEqual(calledModels, [DEFAULT_GEMINI_MODEL, DEFAULT_GEMINI_MODEL]);
      }

      // 2. Unpinned default hits 503 UNAVAILABLE on Pass 1 -> retries default once, falls back to lite, persists across Pass 2
      {
        const secret = "AIzaSySecret503FallbackTest";
        const calledModels = [];
        const res = await ingestYouTube("https://youtu.be/dQw4w9WgXcQ", {
          geminiApiKey: secret,
          youtubeApiKey: "",
          sleepImpl: async () => {},
          fetchImpl: async (url, init) => {
            if (url.includes("oembed")) {
              return new Response(JSON.stringify({ title: "503 Talk", author_name: "Host" }), { status: 200 });
            }
            const usedModel = extractModel(url);
            calledModels.push(usedModel);
            const body = JSON.parse(String(init.body));
            if (usedModel === DEFAULT_GEMINI_MODEL) {
              return new Response(
                JSON.stringify({
                  error: { code: 503, status: "UNAVAILABLE", message: `overloaded key=${secret}` },
                }),
                { status: 503 }
              );
            }
            return body.generationConfig.mediaResolution === "MEDIA_RESOLUTION_LOW"
              ? makePass1Ok([
                  { startSec: 20, endSec: 40, reason: "Slice 1" },
                  { startSec: 120, endSec: 140, reason: "Slice 2" },
                ])
              : makePass2Ok("Lite OCR OK");
          },
        });
        assert.equal(res.requestedModel, DEFAULT_GEMINI_MODEL);
        assert.equal(res.model, DEFAULT_FALLBACK_GEMINI_MODEL);
        assert.equal(res.pass2.zoomStatus, "complete");
        assert.equal(res.pass2.zoomSlices.length, 2);
        assert.deepEqual(calledModels, [
          DEFAULT_GEMINI_MODEL,
          DEFAULT_GEMINI_MODEL,
          DEFAULT_FALLBACK_GEMINI_MODEL,
          DEFAULT_FALLBACK_GEMINI_MODEL,
          DEFAULT_FALLBACK_GEMINI_MODEL,
        ]);
        assert.ok(
          res.warnings.some(
            (w) =>
              w.includes(DEFAULT_GEMINI_MODEL) &&
              w.includes(DEFAULT_FALLBACK_GEMINI_MODEL) &&
              /503|UNAVAILABLE/.test(w)
          )
        );
        assert.ok(res.warnings.every((w) => !w.includes(secret)));
      }

      // 3a. Unpinned default hits AbortError timeout on Pass 1 -> bounded retry on Flash, then falls back to lite & persists through Pass 2
      {
        const secret = "AIzaSySecretTimeoutPass1";
        const calledModels = [];
        const sleepCalls = [];
        const res = await ingestYouTube("https://youtu.be/dQw4w9WgXcQ", {
          geminiApiKey: secret,
          youtubeApiKey: "",
          sleepImpl: async (ms) => {
            sleepCalls.push(ms);
          },
          fetchImpl: async (url, init) => {
            if (url.includes("oembed")) {
              return new Response(JSON.stringify({ title: "Timeout Talk", author_name: "Host" }), { status: 200 });
            }
            const usedModel = extractModel(url);
            calledModels.push(usedModel);
            if (usedModel === DEFAULT_GEMINI_MODEL) {
              const err = new Error(`Request timed out for ${secret}`);
              err.name = "AbortError";
              throw err;
            }
            const body = JSON.parse(String(init.body));
            return body.generationConfig.mediaResolution === "MEDIA_RESOLUTION_LOW"
              ? makePass1Ok()
              : makePass2Ok();
          },
        });
        assert.equal(res.requestedModel, DEFAULT_GEMINI_MODEL);
        assert.equal(res.model, DEFAULT_FALLBACK_GEMINI_MODEL);
        assert.deepEqual(sleepCalls, [1000]);
        assert.deepEqual(calledModels, [
          DEFAULT_GEMINI_MODEL,
          DEFAULT_GEMINI_MODEL,
          DEFAULT_FALLBACK_GEMINI_MODEL,
          DEFAULT_FALLBACK_GEMINI_MODEL,
        ]);
        assert.ok(res.warnings.some((w) => w.includes(DEFAULT_FALLBACK_GEMINI_MODEL) && /timeout/i.test(w)));
        assert.ok(res.warnings.every((w) => !w.includes(secret)));

        // maxZooms: 0 case asserts exact Pass 1 transition ["gemini-flash-latest", "gemini-flash-latest", "gemini-flash-lite-latest"]
        const pass1OnlyModels = [];
        const pass1Only = await ingestYouTube("https://youtu.be/dQw4w9WgXcQ", {
          geminiApiKey: secret,
          youtubeApiKey: "",
          maxZooms: 0,
          sleepImpl: async () => {},
          fetchImpl: async (url) => {
            if (url.includes("oembed")) {
              return new Response(JSON.stringify({ title: "Pass 1 Only Timeout", author_name: "Host" }), { status: 200 });
            }
            const usedModel = extractModel(url);
            pass1OnlyModels.push(usedModel);
            if (usedModel === DEFAULT_GEMINI_MODEL) {
              const err = new Error("Request timed out");
              err.name = "AbortError";
              throw err;
            }
            return makePass1Ok([]);
          },
        });
        assert.equal(pass1Only.model, DEFAULT_FALLBACK_GEMINI_MODEL);
        assert.deepEqual(pass1OnlyModels, [
          DEFAULT_GEMINI_MODEL,
          DEFAULT_GEMINI_MODEL,
          DEFAULT_FALLBACK_GEMINI_MODEL,
        ]);
      }

      // 3b. Unpinned default succeeds on Pass 1, then hits status=0 timeout on Pass 2 slice 1 -> bounded Flash retry, falls back mid-run and persists to slice 2
      {
        const calledModels = [];
        const sleepCalls = [];
        const res = await ingestYouTube("https://youtu.be/dQw4w9WgXcQ", {
          geminiApiKey: "AIzaSyTimeoutMidRun123",
          youtubeApiKey: "",
          sleepImpl: async (ms) => {
            sleepCalls.push(ms);
          },
          fetchImpl: async (url, init) => {
            if (url.includes("oembed")) {
              return new Response(JSON.stringify({ title: "MidRun Timeout", author_name: "Host" }), { status: 200 });
            }
            const usedModel = extractModel(url);
            calledModels.push(usedModel);
            const body = JSON.parse(String(init.body));
            if (body.generationConfig.mediaResolution === "MEDIA_RESOLUTION_LOW") {
              return makePass1Ok([
                { startSec: 20, endSec: 40, reason: "S1" },
                { startSec: 100, endSec: 120, reason: "S2" },
              ]);
            }
            if (usedModel === DEFAULT_GEMINI_MODEL) {
              throw new Error("socket timed out");
            }
            return makePass2Ok("Recovered mid-run");
          },
        });
        assert.equal(res.requestedModel, DEFAULT_GEMINI_MODEL);
        assert.equal(res.model, DEFAULT_FALLBACK_GEMINI_MODEL);
        assert.equal(res.pass2.zoomSlices.length, 2);
        assert.deepEqual(sleepCalls, [1000]);
        assert.deepEqual(calledModels, [
          DEFAULT_GEMINI_MODEL,
          DEFAULT_GEMINI_MODEL,
          DEFAULT_GEMINI_MODEL,
          DEFAULT_FALLBACK_GEMINI_MODEL,
          DEFAULT_FALLBACK_GEMINI_MODEL,
        ]);
      }

      // 4. Fallback model ALSO failing 503 or timeout does not loop infinitely and fails closed
      for (const mode of ["503", "timeout"]) {
        const secret = `AIzaSyDoubleFail_${mode}`;
        const calledModels = [];
        await assert.rejects(
          () =>
            ingestYouTube("https://youtu.be/dQw4w9WgXcQ", {
              geminiApiKey: secret,
              youtubeApiKey: "",
              sleepImpl: async () => {},
              fetchImpl: async (url) => {
                if (url.includes("oembed")) {
                  return new Response(JSON.stringify({ title: `Double ${mode}`, author_name: "Host" }), { status: 200 });
                }
                calledModels.push(extractModel(url));
                if (mode === "timeout") {
                  const err = new Error(`Request timed out with ${secret}`);
                  err.name = "AbortError";
                  throw err;
                }
                return new Response(
                  JSON.stringify({ error: { code: 503, status: "UNAVAILABLE", message: `busy ${secret}` } }),
                  { status: 503 }
                );
              },
            }),
          (err) => {
            if (mode === "503") assert.equal(err.status, 503);
            else assert.match(err.message, /timed out/i);
            assert.ok(!err.message.includes(secret));
            return true;
          }
        );
        assert.deepEqual(calledModels, [
          DEFAULT_GEMINI_MODEL,
          DEFAULT_GEMINI_MODEL,
          DEFAULT_FALLBACK_GEMINI_MODEL,
          DEFAULT_FALLBACK_GEMINI_MODEL,
        ]);
      }

      // 5. Pinned models (options.model including "gemini-flash-latest", and KB_YOUTUBE_GEMINI_MODEL) fail closed after bounded retry without substitution
      const pinnedConfigs = [
        { label: "pinned options.model=gemini-flash-latest (503)", opts: { model: DEFAULT_GEMINI_MODEL }, expectedModel: DEFAULT_GEMINI_MODEL, mode: "503" },
        { label: "pinned options.model=gemini-flash-latest (timeout)", opts: { model: DEFAULT_GEMINI_MODEL }, expectedModel: DEFAULT_GEMINI_MODEL, mode: "timeout" },
        { label: "pinned options.model=gemini-2.5-flash (503)", opts: { model: "gemini-2.5-flash" }, expectedModel: "gemini-2.5-flash", mode: "503" },
        {
          label: "pinned env KB_YOUTUBE_GEMINI_MODEL=gemini-flash-latest (503)",
          opts: { env: { KB_YOUTUBE_GEMINI_MODEL: DEFAULT_GEMINI_MODEL, KB_DISABLE_PI_AUTH: "1" } },
          expectedModel: DEFAULT_GEMINI_MODEL,
          mode: "503",
        },
        {
          label: "pinned env KB_YOUTUBE_GEMINI_MODEL=gemini-flash-latest (timeout)",
          opts: { env: { KB_YOUTUBE_GEMINI_MODEL: DEFAULT_GEMINI_MODEL, KB_DISABLE_PI_AUTH: "1" } },
          expectedModel: DEFAULT_GEMINI_MODEL,
          mode: "timeout",
        },
      ];

      for (const cfg of pinnedConfigs) {
        const calledModels = [];
        await assert.rejects(
          () =>
            ingestYouTube("https://youtu.be/dQw4w9WgXcQ", {
              geminiApiKey: "AIzaSyPinnedFailClosed",
              youtubeApiKey: "",
              sleepImpl: async () => {},
              ...cfg.opts,
              fetchImpl: async (url) => {
                if (url.includes("oembed")) {
                  return new Response(JSON.stringify({ title: cfg.label, author_name: "Host" }), { status: 200 });
                }
                calledModels.push(extractModel(url));
                if (cfg.mode === "timeout") {
                  const err = new Error("Request timed out");
                  err.name = "AbortError";
                  throw err;
                }
                return new Response(
                  JSON.stringify({ error: { code: 503, status: "UNAVAILABLE", message: "unavailable" } }),
                  { status: 503 }
                );
              },
            }),
          (err) => {
            if (cfg.mode === "503") assert.equal(err.status, 503);
            else assert.match(err.message, /timed out/i);
            return true;
          }
        );
        assert.deepEqual(
          calledModels,
          [cfg.expectedModel, cfg.expectedModel],
          `${cfg.label} unexpected call sequence: ${calledModels.join(",")}`
        );
      }
    });

    await test("youtube elapsed-seconds schema/prompt guard and observedDurationSec clamp under oEmbed", async () => {
      // 1. Schema and prompt annotations enforce strict integer elapsed seconds and optional observedDurationSec
      const tsDesc = PASS1_RESPONSE_SCHEMA.properties.speakerClaims.items.properties.timestampSec.description;
      const startDesc = PASS1_RESPONSE_SCHEMA.properties.visualDenseSegments.items.properties.startSec.description;
      const endDesc = PASS1_RESPONSE_SCHEMA.properties.visualDenseSegments.items.properties.endSec.description;
      for (const desc of [tsDesc, startDesc, endDesc]) {
        assert.match(desc, /integer elapsed seconds/i);
        assert.match(desc, /571/);
        assert.match(desc, /779/);
        assert.match(desc, /NEVER decimal MMSS/i);
      }
      assert.equal(PASS1_RESPONSE_SCHEMA.properties.observedDurationSec.type, "INTEGER");
      assert.ok(PASS1_RESPONSE_SCHEMA.properties.observedDurationSec.description.length > 0);
      assert.ok(!PASS1_RESPONSE_SCHEMA.required.includes("observedDurationSec"));

      const promptText = buildPass1Prompt("check timing");
      assert.match(promptText, /observedDurationSec/);
      assert.match(promptText, /9m31s = 571/);
      assert.match(promptText, /NEVER decimal MMSS/i);

      // 2. planZoomWindows drops out-of-range segments and clamps overlapping tail windows safely
      const planned = planZoomWindows({
        visualDenseSegments: [
          { startSec: 120, endSec: 150, reason: "Valid early" },
          { startSec: 860, endSec: 950, reason: "Overlapping tail" },
          { startSec: 900, endSec: 920, reason: "Exact boundary out-of-range" },
          { startSec: 1299, endSec: 1320, reason: "MMSS bug out-of-range" },
        ],
        anchorSec: 940,
        clip: { startSec: 910, endSec: 940 },
        durationSec: 900,
        maxZooms: 6,
      });
      assert.deepEqual(
        planned.map((w) => [w.startSec, w.endSec]),
        [
          [120, 150],
          [860, 900],
        ]
      );
      assert.ok(planned.every((w) => w.startSec < w.endSec && w.endSec <= 900));

      const shortTail = planZoomWindows({
        visualDenseSegments: [{ startSec: 896, endSec: 930, reason: "Short tail" }],
        durationSec: 900,
      });
      assert.deepEqual(
        shortTail.map((w) => [w.startSec, w.endSec]),
        [[890, 900]]
      );

      // 3. End-to-end oEmbed fallback (401 CREDENTIALS_MISSING -> oembed -> durationSec: null) + Pass 1 observedDurationSec clamp
      const pass1Payloads = [];
      const pass2Offsets = [];
      const resOembed = await ingestYouTube("https://youtu.be/dQw4w9WgXcQ", {
        geminiApiKey: "gen-lang-client-test-key-123",
        sleepImpl: async () => {},
        fetchImpl: async (url, init) => {
          if (url.includes("googleapis.com/youtube/v3")) {
            return new Response(
              JSON.stringify({
                error: {
                  code: 401,
                  status: "UNAUTHENTICATED",
                  message: "API keys are not supported by this API. Expected OAuth2 access token or other authentication credentials",
                  errors: [{ reason: "CREDENTIALS_MISSING" }],
                },
              }),
              { status: 401 }
            );
          }
          if (url.includes("oembed")) {
            return new Response(JSON.stringify({ title: "AI Engineer Talk", author_name: "Conf" }), { status: 200 });
          }
          const body = JSON.parse(String(init.body));
          if (body.generationConfig.mediaResolution === "MEDIA_RESOLUTION_LOW") {
            pass1Payloads.push(body);
            return new Response(
              JSON.stringify({
                candidates: [
                  {
                    content: {
                      parts: [
                        {
                          text: JSON.stringify({
                            executiveThesis: "Observed duration guards out-of-range zoom slices.",
                            observedDurationSec: 900,
                            speakerClaims: [{ timestampSec: 571, claim: "9m31s benchmark", kind: "benchmark" }],
                            mentionedArtifacts: ["kb"],
                            visualDenseSegments: [
                              { startSec: 100, endSec: 120, reason: "Valid architecture slide" },
                              { startSec: 860, endSec: 950, reason: "Tail slide overlapping 900s" },
                              { startSec: 1299, endSec: 1320, reason: "Erroneous MMSS segment" },
                            ],
                          }),
                        },
                      ],
                    },
                  },
                ],
                usageMetadata: { promptTokenCount: 200, candidatesTokenCount: 50, totalTokenCount: 250 },
              }),
              { status: 200 }
            );
          }
          const meta = body.contents[0].parts[0].videoMetadata;
          pass2Offsets.push([meta.startOffset, meta.endOffset]);
          return new Response(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    parts: [{ text: JSON.stringify({ summary: "OK", slidesAndCode: [] }) }],
                  },
                },
              ],
            }),
            { status: 200 }
          );
        },
      });
      assert.equal(resOembed.metadata.source, "oembed");
      assert.equal(resOembed.metadata.durationSec, null);
      assert.equal(resOembed.pass1.observedDurationSec, 900);
      assert.equal(
        pass1Payloads[0].generationConfig.responseSchema.properties.observedDurationSec.type,
        "INTEGER"
      );
      assert.match(pass1Payloads[0].contents[0].parts[1].text, /NEVER decimal MMSS/);
      assert.deepEqual(pass2Offsets, [
        ["100s", "120s"],
        ["860s", "900s"],
      ]);

      // 4. Invalid observedDurationSec normalizes to null, and known Data API v3 durationSec is never overridden
      const invalidPass1 = await ingestYouTube("https://youtu.be/dQw4w9WgXcQ", {
        geminiApiKey: "AIzaSyInvalidObserved",
        youtubeApiKey: "AIzaSyValidYtKey123",
        fetchImpl: async (url) => {
          if (url.includes("googleapis.com/youtube/v3")) {
            return new Response(
              JSON.stringify({
                items: [
                  {
                    snippet: { title: "Known Duration", channelTitle: "Dev", description: "" },
                    contentDetails: { duration: "PT10M" },
                  },
                ],
              }),
              { status: 200 }
            );
          }
          return new Response(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    parts: [
                      {
                        text: JSON.stringify({
                          executiveThesis: "Known duration wins.",
                          observedDurationSec: -15,
                          speakerClaims: [],
                          mentionedArtifacts: [],
                          visualDenseSegments: [{ startSec: 550, endSec: 700, reason: "Clamped to 600" }],
                        }),
                      },
                    ],
                  },
                },
              ],
            }),
            { status: 200 }
          );
        },
      });
      assert.equal(invalidPass1.metadata.durationSec, 600);
      assert.equal(invalidPass1.pass1.observedDurationSec, null);
      assert.deepEqual(
        invalidPass1.pass2.plannedWindows.map((w) => [w.startSec, w.endSec]),
        [[550, 600]]
      );

      // Even when Pass 1 reports a bogus larger observedDurationSec, known Data API v3 durationSec governs planZoomWindows
      const knownDurationWins = await ingestYouTube("https://youtu.be/dQw4w9WgXcQ", {
        geminiApiKey: "AIzaSyKnownDurationWins",
        youtubeApiKey: "AIzaSyValidYtKey123",
        fetchImpl: async (url) => {
          if (url.includes("googleapis.com/youtube/v3")) {
            return new Response(
              JSON.stringify({
                items: [
                  {
                    snippet: { title: "Known Duration 600s", channelTitle: "Dev", description: "" },
                    contentDetails: { duration: "PT10M" },
                  },
                ],
              }),
              { status: 200 }
            );
          }
          return new Response(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    parts: [
                      {
                        text: JSON.stringify({
                          executiveThesis: "Known duration still clamps.",
                          observedDurationSec: 5000,
                          speakerClaims: [],
                          mentionedArtifacts: [],
                          visualDenseSegments: [{ startSec: 700, endSec: 750, reason: "Out of true 600s video" }],
                        }),
                      },
                    ],
                  },
                },
              ],
            }),
            { status: 200 }
          );
        },
      });
      assert.equal(knownDurationWins.metadata.durationSec, 600);
      assert.equal(knownDurationWins.pass1.observedDurationSec, 5000);
      assert.deepEqual(knownDurationWins.pass2.plannedWindows, []);
      assert.equal(knownDurationWins.pass2.zoomStatus, "skipped");
    });

    await test("youtube Pass 2 per-slice fault isolation (partial_degraded) and fail-closed auth/500", async () => {
      const makePass1WithSlices = (slices) =>
        new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        executiveThesis: "Pass 1 thesis preserved.",
                        observedDurationSec: 900,
                        speakerClaims: [{ timestampSec: 15, claim: "Preserved claim", kind: "architecture" }],
                        mentionedArtifacts: ["kb"],
                        visualDenseSegments: slices,
                      }),
                    },
                  ],
                },
              },
            ],
            usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, totalTokenCount: 120 },
          }),
          { status: 200 }
        );

      const twoSlices = [
        { startSec: 20, endSec: 40, reason: "Slice 1" },
        { startSec: 120, endSec: 140, reason: "Slice 2" },
      ];

      // 1. Slice 1 HTTP 400 INVALID_ARGUMENT (secret echoed), Slice 2 succeeds -> partial_degraded, Pass 0 + Pass 1 + Slice 2 preserved
      {
        const secret = "AIzaSySlice400SecretEcho";
        const res = await ingestYouTube("https://youtu.be/dQw4w9WgXcQ", {
          geminiApiKey: secret,
          youtubeApiKey: "",
          sleepImpl: async () => {},
          fetchImpl: async (url, init) => {
            if (url.includes("oembed")) {
              return new Response(JSON.stringify({ title: "400 Slice Talk", author_name: "Host" }), { status: 200 });
            }
            const body = JSON.parse(String(init.body));
            if (body.generationConfig.mediaResolution === "MEDIA_RESOLUTION_LOW") {
              return makePass1WithSlices(twoSlices);
            }
            if (body.contents[0].parts[0].videoMetadata.startOffset === "20s") {
              return new Response(
                JSON.stringify({
                  error: {
                    code: 400,
                    status: "INVALID_ARGUMENT",
                    message: `offset out of bounds with key=${secret}`,
                  },
                }),
                { status: 400 }
              );
            }
            return new Response(
              JSON.stringify({
                candidates: [
                  {
                    content: {
                      parts: [{ text: JSON.stringify({ summary: "Slice 2 OCR preserved", slidesAndCode: [] }) }],
                    },
                  },
                ],
              }),
              { status: 200 }
            );
          },
        });
        assert.equal(res.metadata.title, "400 Slice Talk");
        assert.equal(res.pass1.executiveThesis, "Pass 1 thesis preserved.");
        assert.equal(res.pass2.zoomStatus, "partial_degraded");
        assert.equal(res.pass2.zoomSlices.length, 1);
        assert.equal(res.pass2.zoomSlices[0].startSec, 120);
        assert.equal(res.pass2.zoomSlices[0].summary, "Slice 2 OCR preserved");
        assert.ok(res.warnings.some((w) => /20s\.\.40s/.test(w) && /400/.test(w)));
        assert.ok(res.warnings.every((w) => !w.includes(secret)));
      }

      // 2. Unpinned Slice 1 fails with 503 on default AND lite fallback -> partial_degraded, Slice 2 succeeds on lite
      {
        const secret = "AIzaSySlice503Fallback";
        const calledModels = [];
        const res = await ingestYouTube("https://youtu.be/dQw4w9WgXcQ", {
          geminiApiKey: secret,
          youtubeApiKey: "",
          sleepImpl: async () => {},
          fetchImpl: async (url, init) => {
            if (url.includes("oembed")) {
              return new Response(JSON.stringify({ title: "503 Slice Talk", author_name: "Host" }), { status: 200 });
            }
            const m = url.match(/\/models\/([^/:]+):generateContent/);
            calledModels.push(m ? m[1] : "");
            const body = JSON.parse(String(init.body));
            if (body.generationConfig.mediaResolution === "MEDIA_RESOLUTION_LOW") {
              return makePass1WithSlices(twoSlices);
            }
            if (body.contents[0].parts[0].videoMetadata.startOffset === "20s") {
              return new Response(
                JSON.stringify({
                  error: { code: 503, status: "UNAVAILABLE", message: `overloaded ${secret}` },
                }),
                { status: 503 }
              );
            }
            return new Response(
              JSON.stringify({
                candidates: [
                  {
                    content: {
                      parts: [{ text: JSON.stringify({ summary: "Slice 2 lite OK", slidesAndCode: [] }) }],
                    },
                  },
                ],
              }),
              { status: 200 }
            );
          },
        });
        assert.equal(res.requestedModel, DEFAULT_GEMINI_MODEL);
        assert.equal(res.model, DEFAULT_FALLBACK_GEMINI_MODEL);
        assert.equal(res.pass2.zoomStatus, "partial_degraded");
        assert.equal(res.pass2.zoomSlices.length, 1);
        assert.equal(res.pass2.zoomSlices[0].summary, "Slice 2 lite OK");
        assert.deepEqual(calledModels, [
          DEFAULT_GEMINI_MODEL,
          DEFAULT_GEMINI_MODEL,
          DEFAULT_GEMINI_MODEL,
          DEFAULT_FALLBACK_GEMINI_MODEL,
          DEFAULT_FALLBACK_GEMINI_MODEL,
          DEFAULT_FALLBACK_GEMINI_MODEL,
        ]);
        assert.ok(res.warnings.every((w) => !w.includes(secret)));
      }

      // 3. Pinned Slice 1 fails with 503 or timeout -> partial_degraded without switching to lite, Slice 2 succeeds
      for (const mode of ["503", "timeout"]) {
        const secret = `AIzaSyPinnedSlice_${mode}`;
        const calledModels = [];
        const res = await ingestYouTube("https://youtu.be/dQw4w9WgXcQ", {
          geminiApiKey: secret,
          youtubeApiKey: "",
          model: "gemini-2.5-flash",
          sleepImpl: async () => {},
          fetchImpl: async (url, init) => {
            if (url.includes("oembed")) {
              return new Response(JSON.stringify({ title: `Pinned ${mode}`, author_name: "Host" }), { status: 200 });
            }
            const m = url.match(/\/models\/([^/:]+):generateContent/);
            calledModels.push(m ? m[1] : "");
            const body = JSON.parse(String(init.body));
            if (body.generationConfig.mediaResolution === "MEDIA_RESOLUTION_LOW") {
              return makePass1WithSlices(twoSlices);
            }
            if (body.contents[0].parts[0].videoMetadata.startOffset === "20s") {
              if (mode === "timeout") {
                const err = new Error(`Request timed out with ${secret}`);
                err.name = "AbortError";
                throw err;
              }
              return new Response(
                JSON.stringify({ error: { code: 503, status: "UNAVAILABLE", message: `503 ${secret}` } }),
                { status: 503 }
              );
            }
            return new Response(
              JSON.stringify({
                candidates: [
                  {
                    content: {
                      parts: [{ text: JSON.stringify({ summary: `Slice 2 ${mode} OK`, slidesAndCode: [] }) }],
                    },
                  },
                ],
              }),
              { status: 200 }
            );
          },
        });
        assert.equal(res.requestedModel, "gemini-2.5-flash");
        assert.equal(res.model, "gemini-2.5-flash");
        assert.equal(res.pass2.zoomStatus, "partial_degraded");
        assert.equal(res.pass2.zoomSlices.length, 1);
        assert.deepEqual(calledModels, [
          "gemini-2.5-flash",
          "gemini-2.5-flash",
          "gemini-2.5-flash",
          "gemini-2.5-flash",
        ]);
        assert.ok(res.warnings.every((w) => !w.includes(secret)));
      }

      // 4. Slice 1 hits 400 (partial_degraded), Slice 2 hits 429 RESOURCE_EXHAUSTED -> upgrades to partial_quota_limited, stops before Slice 3
      {
        const secret = "AIzaSyDegradedToQuota";
        const offsets = [];
        const res = await ingestYouTube("https://youtu.be/dQw4w9WgXcQ", {
          geminiApiKey: secret,
          youtubeApiKey: "",
          sleepImpl: async () => {},
          fetchImpl: async (url, init) => {
            if (url.includes("oembed")) {
              return new Response(JSON.stringify({ title: "Upgrade Status", author_name: "Host" }), { status: 200 });
            }
            const body = JSON.parse(String(init.body));
            if (body.generationConfig.mediaResolution === "MEDIA_RESOLUTION_LOW") {
              return makePass1WithSlices([
                { startSec: 20, endSec: 40, reason: "S1" },
                { startSec: 100, endSec: 120, reason: "S2" },
                { startSec: 200, endSec: 220, reason: "S3" },
              ]);
            }
            const startOffset = body.contents[0].parts[0].videoMetadata.startOffset;
            offsets.push(startOffset);
            if (startOffset === "20s") {
              return new Response(
                JSON.stringify({ error: { code: 400, status: "INVALID_ARGUMENT", message: `bad slice ${secret}` } }),
                { status: 400 }
              );
            }
            return new Response(
              JSON.stringify({ error: { code: 429, status: "RESOURCE_EXHAUSTED", message: `quota ${secret}` } }),
              { status: 429, headers: { "Retry-After": "60" } }
            );
          },
        });
        assert.equal(res.pass2.zoomStatus, "partial_quota_limited");
        assert.deepEqual(offsets, ["20s", "100s"]);
        assert.equal(res.pass2.zoomSlices.length, 0);
        assert.ok(res.warnings.every((w) => !w.includes(secret)));
      }

      // 5. Auth errors (401/403) and unexpected 500 fail closed immediately without continuing to Slice 2
      for (const [status, apiStatus] of [
        [401, "UNAUTHENTICATED"],
        [403, "PERMISSION_DENIED"],
        [500, "INTERNAL"],
      ]) {
        const secret = `AIzaSyFailClosed_${status}`;
        const offsets = [];
        await assert.rejects(
          () =>
            ingestYouTube("https://youtu.be/dQw4w9WgXcQ", {
              geminiApiKey: secret,
              youtubeApiKey: "",
              sleepImpl: async () => {},
              fetchImpl: async (url, init) => {
                if (url.includes("oembed")) {
                  return new Response(JSON.stringify({ title: `Fail ${status}`, author_name: "Host" }), { status: 200 });
                }
                const body = JSON.parse(String(init.body));
                if (body.generationConfig.mediaResolution === "MEDIA_RESOLUTION_LOW") {
                  return makePass1WithSlices(twoSlices);
                }
                offsets.push(body.contents[0].parts[0].videoMetadata.startOffset);
                return new Response(
                  JSON.stringify({ error: { code: status, status: apiStatus, message: `fatal ${secret}` } }),
                  { status }
                );
              },
            }),
          (err) => {
            assert.equal(err.status, status);
            assert.equal(err.apiStatus, apiStatus);
            assert.ok(!err.message.includes(secret));
            return true;
          }
        );
        assert.deepEqual(offsets, ["20s"]);
      }
    });

    await test("youtube preserves known HTTP status across stalled/aborting response bodies and enforces status precedence", async () => {
      const makeStalledBodyResponse = (status, headers = {}) => {
        const stream = new ReadableStream({
          pull() {
            return new Promise(() => {});
          },
        });
        return new Response(stream, { status, headers });
      };

      const extractModel = (url) => {
        const m = String(url).match(/\/models\/([^/:]+):generateContent/);
        return m ? decodeURIComponent(m[1]) : "";
      };

      const makePass1Ok = (segments = [
        { startSec: 20, endSec: 40, reason: "Slice 1" },
        { startSec: 120, endSec: 140, reason: "Slice 2" },
      ]) =>
        new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        executiveThesis: "Status precedence thesis.",
                        observedDurationSec: 900,
                        speakerClaims: [{ timestampSec: 25, claim: "Claim.", kind: "architecture" }],
                        mentionedArtifacts: ["kb"],
                        visualDenseSegments: segments,
                      }),
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200 }
        );

      // 1. Pass 1 unpinned stalled 401/403/500 fail closed immediately without timeout misclassification or model switch
      for (const status of [401, 403, 500]) {
        const calledModels = [];
        await assert.rejects(
          () =>
            ingestYouTube("https://youtu.be/dQw4w9WgXcQ", {
              geminiApiKey: "AIzaSyStalledPass1AuthErr",
              youtubeApiKey: "",
              timeoutMs: 25,
              sleepImpl: async () => {},
              fetchImpl: async (url) => {
                if (url.includes("oembed")) {
                  return new Response(JSON.stringify({ title: `Stalled ${status}`, author_name: "Host" }), { status: 200 });
                }
                calledModels.push(extractModel(url));
                return makeStalledBodyResponse(status);
              },
            }),
          (err) => {
            assert.equal(err.status, status);
            return true;
          }
        );
        assert.deepEqual(calledModels, [DEFAULT_GEMINI_MODEL]);
      }

      // 2. Pass 2 slice 1 unpinned stalled 401/403/500 fail closed immediately (no model switch, no Slice 2 continuation)
      for (const status of [401, 403, 500]) {
        const calledModels = [];
        const offsets = [];
        await assert.rejects(
          () =>
            ingestYouTube("https://youtu.be/dQw4w9WgXcQ", {
              geminiApiKey: "AIzaSyStalledPass2AuthErr",
              youtubeApiKey: "",
              timeoutMs: 25,
              sleepImpl: async () => {},
              fetchImpl: async (url, init) => {
                if (url.includes("oembed")) {
                  return new Response(JSON.stringify({ title: `Pass2 Stalled ${status}`, author_name: "Host" }), { status: 200 });
                }
                calledModels.push(extractModel(url));
                const body = JSON.parse(String(init.body));
                if (body.generationConfig.mediaResolution === "MEDIA_RESOLUTION_LOW") {
                  return makePass1Ok();
                }
                offsets.push(body.contents[0].parts[0].videoMetadata.startOffset);
                return makeStalledBodyResponse(status);
              },
            }),
          (err) => {
            assert.equal(err.status, status);
            return true;
          }
        );
        assert.deepEqual(calledModels, [DEFAULT_GEMINI_MODEL, DEFAULT_GEMINI_MODEL]);
        assert.deepEqual(offsets, ["20s"]);
      }

      // 3. Stalled 429 honors Retry-After (>15s fails immediately on Pass 1) and never triggers fallback model
      {
        const calledModels = [];
        await assert.rejects(
          () =>
            ingestYouTube("https://youtu.be/dQw4w9WgXcQ", {
              geminiApiKey: "AIzaSyStalled429Pass1",
              youtubeApiKey: "",
              timeoutMs: 25,
              sleepImpl: async () => {},
              fetchImpl: async (url) => {
                if (url.includes("oembed")) {
                  return new Response(JSON.stringify({ title: "Stalled 429 Pass 1", author_name: "Host" }), { status: 200 });
                }
                calledModels.push(extractModel(url));
                return makeStalledBodyResponse(429, { "Retry-After": "60" });
              },
            }),
          (err) => {
            assert.equal(err.status, 429);
            assert.match(err.message, /Retry-After 60s exceeds 15s cap/);
            return true;
          }
        );
        assert.deepEqual(calledModels, [DEFAULT_GEMINI_MODEL]);
      }

      // 4. Pass 2 slice 1 unpinned stalled 429 with Retry-After: 1 retries once on Flash, pauses with partial_quota_limited, never switches to lite, and stops before Slice 2
      {
        const calledModels = [];
        const offsets = [];
        const sleepCalls = [];
        const res = await ingestYouTube("https://youtu.be/dQw4w9WgXcQ", {
          geminiApiKey: "AIzaSyStalled429Pass2",
          youtubeApiKey: "",
          timeoutMs: 25,
          sleepImpl: async (ms) => {
            sleepCalls.push(ms);
          },
          fetchImpl: async (url, init) => {
            if (url.includes("oembed")) {
              return new Response(JSON.stringify({ title: "Stalled 429 Pass 2", author_name: "Host" }), { status: 200 });
            }
            calledModels.push(extractModel(url));
            const body = JSON.parse(String(init.body));
            if (body.generationConfig.mediaResolution === "MEDIA_RESOLUTION_LOW") {
              return makePass1Ok();
            }
            offsets.push(body.contents[0].parts[0].videoMetadata.startOffset);
            return makeStalledBodyResponse(429, { "Retry-After": "1" });
          },
        });
        assert.equal(res.requestedModel, DEFAULT_GEMINI_MODEL);
        assert.equal(res.model, DEFAULT_GEMINI_MODEL);
        assert.equal(res.pass2.zoomStatus, "partial_quota_limited");
        assert.deepEqual(sleepCalls, [1000]);
        assert.deepEqual(offsets, ["20s", "20s"]);
        assert.deepEqual(calledModels, [
          DEFAULT_GEMINI_MODEL,
          DEFAULT_GEMINI_MODEL,
          DEFAULT_GEMINI_MODEL,
        ]);
      }

      // 5. Pass 1 unpinned stalled 503 retries once on Flash then falls back to lite and succeeds
      {
        const calledModels = [];
        const res = await ingestYouTube("https://youtu.be/dQw4w9WgXcQ", {
          geminiApiKey: "AIzaSyStalled503Pass1",
          youtubeApiKey: "",
          maxZooms: 0,
          timeoutMs: 25,
          sleepImpl: async () => {},
          fetchImpl: async (url) => {
            if (url.includes("oembed")) {
              return new Response(JSON.stringify({ title: "Stalled 503", author_name: "Host" }), { status: 200 });
            }
            const usedModel = extractModel(url);
            calledModels.push(usedModel);
            if (usedModel === DEFAULT_GEMINI_MODEL) {
              return makeStalledBodyResponse(503);
            }
            return makePass1Ok([]);
          },
        });
        assert.equal(res.requestedModel, DEFAULT_GEMINI_MODEL);
        assert.equal(res.model, DEFAULT_FALLBACK_GEMINI_MODEL);
        assert.deepEqual(calledModels, [
          DEFAULT_GEMINI_MODEL,
          DEFAULT_GEMINI_MODEL,
          DEFAULT_FALLBACK_GEMINI_MODEL,
        ]);
      }

      // 6. Pass 1 unpinned stalled 200 body IS treated as timeout: retries once on Flash then falls back to lite and succeeds
      {
        const calledModels = [];
        const res = await ingestYouTube("https://youtu.be/dQw4w9WgXcQ", {
          geminiApiKey: "AIzaSyStalled200Pass1",
          youtubeApiKey: "",
          maxZooms: 0,
          timeoutMs: 25,
          sleepImpl: async () => {},
          fetchImpl: async (url) => {
            if (url.includes("oembed")) {
              return new Response(JSON.stringify({ title: "Stalled 200", author_name: "Host" }), { status: 200 });
            }
            const usedModel = extractModel(url);
            calledModels.push(usedModel);
            if (usedModel === DEFAULT_GEMINI_MODEL) {
              return makeStalledBodyResponse(200);
            }
            return makePass1Ok([]);
          },
        });
        assert.equal(res.requestedModel, DEFAULT_GEMINI_MODEL);
        assert.equal(res.model, DEFAULT_FALLBACK_GEMINI_MODEL);
        assert.deepEqual(calledModels, [
          DEFAULT_GEMINI_MODEL,
          DEFAULT_GEMINI_MODEL,
          DEFAULT_FALLBACK_GEMINI_MODEL,
        ]);
      }

      // 7. Definitive HTTP 403/500 with "RESOURCE_EXHAUSTED" in body text must still fail closed (never downgrade to partial_quota_limited)
      for (const status of [403, 500]) {
        const offsets = [];
        await assert.rejects(
          () =>
            ingestYouTube("https://youtu.be/dQw4w9WgXcQ", {
              geminiApiKey: "AIzaSyFreeTextQuotaTrap",
              youtubeApiKey: "",
              sleepImpl: async () => {},
              fetchImpl: async (url, init) => {
                if (url.includes("oembed")) {
                  return new Response(JSON.stringify({ title: "Free Text Trap", author_name: "Host" }), { status: 200 });
                }
                const body = JSON.parse(String(init.body));
                if (body.generationConfig.mediaResolution === "MEDIA_RESOLUTION_LOW") {
                  return makePass1Ok();
                }
                offsets.push(body.contents[0].parts[0].videoMetadata.startOffset);
                return new Response(
                  JSON.stringify({
                    error: {
                      code: status,
                      message: "Upstream error mentioning RESOURCE_EXHAUSTED in prose",
                    },
                  }),
                  { status }
                );
              },
            }),
          (err) => {
            assert.equal(err.status, status);
            return true;
          }
        );
        assert.deepEqual(offsets, ["20s"]);
      }
    });

    await test("youtube rejects credential-as-model inputs and deep-scrubs resolved secrets on success path", async () => {
      // 1. Resolved credentials or API key patterns passed as model fail closed before any network fetch without echoing secret
      const customGeminiKey = "custom-resolved-gemini-key-9999";
      const customYoutubeKey = "custom-resolved-youtube-key-8888";
      let networkCalled = false;
      const failIfCalledFetch = async () => {
        networkCalled = true;
        throw new Error("Should not reach network");
      };

      const badModels = [
        { label: "options.model = custom geminiApiKey", model: customGeminiKey, env: { KB_DISABLE_PI_AUTH: "1" } },
        { label: "options.model = AIza geminiApiKey", model: "AIzaSyModelCredLeak12345678", geminiApiKey: "AIzaSyModelCredLeak12345678", env: { KB_DISABLE_PI_AUTH: "1" } },
        { label: "options.model = custom youtubeApiKey", model: customYoutubeKey, env: { KB_DISABLE_PI_AUTH: "1" } },
        { label: "env KB_YOUTUBE_GEMINI_MODEL = custom geminiApiKey", model: undefined, env: { KB_YOUTUBE_GEMINI_MODEL: customGeminiKey, KB_DISABLE_PI_AUTH: "1" } },
        { label: "options.model = unrelated AIza key", model: "AIzaSyUnrelatedKey1234567890", env: { KB_DISABLE_PI_AUTH: "1" } },
        { label: "options.model = ya29 OAuth token", model: "ya29.a0AfH6SMFakeOAuthToken12345", env: { KB_DISABLE_PI_AUTH: "1" } },
        { label: "options.model = gen-lang-client key", model: "gen-lang-client-0123456789", env: { KB_DISABLE_PI_AUTH: "1" } },
        { label: "env KB_YOUTUBE_GEMINI_MODEL = gen-lang-client key", model: undefined, env: { KB_YOUTUBE_GEMINI_MODEL: "gen-lang-client-0123456789", KB_DISABLE_PI_AUTH: "1" } },
      ];

      for (const tc of badModels) {
        const secretToCheck = tc.model || tc.env.KB_YOUTUBE_GEMINI_MODEL;
        await assert.rejects(
          () =>
            ingestYouTube("https://youtu.be/dQw4w9WgXcQ", {
              geminiApiKey: tc.geminiApiKey || customGeminiKey,
              youtubeApiKey: customYoutubeKey,
              model: tc.model,
              env: tc.env,
              fetchImpl: failIfCalledFetch,
            }),
          (err) => {
            assert.match(err.message, /Refusing Gemini model name/i, tc.label);
            assert.ok(!err.message.includes(secretToCheck), `Secret echoed in error for ${tc.label}`);
            return true;
          }
        );
      }
      assert.equal(networkCalled, false);

      // 2. Success-path deep redaction scrubs resolved secrets and upstream Google key/token echoes across metadata, Pass 1, Pass 2, and warnings
      const echoedAiza = "AIzaSyUpstreamEchoedKey123456";
      const echoedOauth = "ya29.a0UpstreamOAuthEcho12345";
      const res = await ingestYouTube("https://youtu.be/dQw4w9WgXcQ", {
        geminiApiKey: customGeminiKey,
        youtubeApiKey: customYoutubeKey,
        fetchImpl: async (url, init) => {
          if (url.includes("googleapis.com/youtube/v3")) {
            return new Response(
              JSON.stringify({
                items: [
                  {
                    snippet: {
                      title: `Title ${customGeminiKey} ${echoedAiza}`,
                      channelTitle: `Channel ${customYoutubeKey}`,
                      publishedAt: "2026-02-01T00:00:00Z",
                      description: `00:10 Intro ${echoedOauth}\nDocs: https://example.com/spec?token=${customGeminiKey}`,
                    },
                    contentDetails: { duration: "PT15M" },
                    topicDetails: { topicCategories: [`https://example.com/${echoedAiza}`] },
                  },
                ],
              }),
              { status: 200 }
            );
          }
          const body = JSON.parse(String(init.body));
          if (body.generationConfig.mediaResolution === "MEDIA_RESOLUTION_LOW") {
            return new Response(
              JSON.stringify({
                candidates: [
                  {
                    content: {
                      parts: [
                        {
                          text: JSON.stringify({
                            executiveThesis: `Thesis ${customGeminiKey} ${echoedOauth}`,
                            observedDurationSec: 900,
                            speakerClaims: [
                              { timestampSec: 30, claim: `Claim ${customYoutubeKey}`, kind: "code" },
                            ],
                            mentionedArtifacts: [`artifact-${customGeminiKey}`, echoedAiza],
                            visualDenseSegments: [
                              { startSec: 20, endSec: 40, reason: `Reason ${customGeminiKey}` },
                            ],
                          }),
                        },
                      ],
                    },
                  },
                ],
                usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 25, totalTokenCount: 125 },
              }),
              { status: 200 }
            );
          }
          return new Response(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    parts: [
                      {
                        text: JSON.stringify({
                          summary: `OCR Summary ${customGeminiKey} ${echoedOauth}`,
                          slidesAndCode: [
                            {
                              timestampSec: 25,
                              title: `Slide ${customYoutubeKey}`,
                              ocrText: `OCR ${echoedAiza}`,
                              codeSnippet: `GEMINI_API_KEY=${customGeminiKey}`,
                              visualTakeaway: `Takeaway ${echoedOauth}`,
                            },
                          ],
                        }),
                      },
                    ],
                  },
                },
              ],
              usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 10, totalTokenCount: 60 },
            }),
            { status: 200 }
          );
        },
      });

      const serialized = JSON.stringify(res);
      for (const secret of [customGeminiKey, customYoutubeKey, echoedAiza, echoedOauth]) {
        assert.ok(!serialized.includes(secret), `Success output leaked ${secret}`);
      }
      assert.match(res.metadata.title, /\[REDACTED\]/);
      assert.match(res.pass1.executiveThesis, /\[REDACTED\]/);
      assert.match(res.pass2.zoomSlices[0].summary, /\[REDACTED\]/);
      assert.match(res.pass2.zoomSlices[0].slidesAndCode[0].codeSnippet, /\[REDACTED\]/);
      assert.equal(res.requestedModel, DEFAULT_GEMINI_MODEL);
      assert.equal(res.model, DEFAULT_GEMINI_MODEL);
      assert.equal(res.metadata.durationSec, 900);
      assert.equal(res.pass1.observedDurationSec, 900);
      assert.equal(res.pass2.zoomStatus, "complete");
    });

    await test("http-env zero-TOCTOU 0600/0400 loader, vault containment, write-ahead reload, and precedence", () => {
      const sandbox = makeTempVault();
      tmpRoots.push(sandbox);
      const vaultRoot = path.join(sandbox, "vault");
      initVault(vaultRoot);
      const stateDir = path.join(sandbox, "kb-state");

      // defaultKbStateDir precedence: KB_STATE > XDG_CONFIG_HOME/kb > HOME/.config/kb
      assert.equal(
        defaultKbStateDir({ HOME: "/h", XDG_CONFIG_HOME: "/xdg", KB_STATE: "/kbstate" }),
        "/kbstate"
      );
      assert.equal(
        defaultKbStateDir({ HOME: "/h", XDG_CONFIG_HOME: "/xdg" }),
        "/xdg/kb"
      );
      assert.equal(defaultKbStateDir({ HOME: "/h" }), "/h/.config/kb");

      // Vault containment rejects KB_STATE == KB_ROOT or inside KB_ROOT
      assert.throws(() => assertStateDirOutsideVault(vaultRoot, vaultRoot), /inside KB_ROOT/);
      assert.throws(
        () => assertStateDirOutsideVault(path.join(vaultRoot, ".kb-state"), vaultRoot),
        /inside KB_ROOT/
      );
      assert.throws(() => assertStateDirOutsideVault("/", vaultRoot), /root directory/);

      // Parser rejects unknown keys & never echoes secret value
      const canary = "canary_kb_secret_987654";
      assert.deepEqual(
        parseKbHttpEnvText(`# comment\nKB_MCP_TOKEN="${canary}"\n`),
        { KB_MCP_TOKEN: canary }
      );
      assert.deepEqual(
        parseKbHttpEnvText(`export KB_MCP_TOKEN='${canary}' # trailing\n`),
        { KB_MCP_TOKEN: canary }
      );
      assert.throws(
        () => parseKbHttpEnvText(`QUOTA_HTTP_TOKEN="${canary}"\n`),
        (err) => /unsupported key/.test(err.message) && !err.message.includes(canary)
      );

      // Persist 0600, verify 0400 passes, 0644/0700/symlink fail closed
      const envPath = persistKbHttpEnvFile(stateDir, { KB_MCP_TOKEN: canary });
      assert.equal(fs.statSync(envPath).mode & 0o777, 0o600);
      assert.equal(loadKbHttpEnvFileWithMeta(stateDir).values.KB_MCP_TOKEN, canary);

      fs.chmodSync(envPath, 0o400);
      assert.equal(loadKbHttpEnvFileWithMeta(stateDir).values.KB_MCP_TOKEN, canary);

      fs.chmodSync(envPath, 0o644);
      assert.throws(() => loadKbHttpEnvFileWithMeta(stateDir), /0600 or 0400/);

      fs.chmodSync(envPath, 0o700);
      assert.throws(() => loadKbHttpEnvFileWithMeta(stateDir), /0600 or 0400/);

      fs.chmodSync(envPath, 0o600);
      const symDir = path.join(sandbox, "sym-kb-state");
      fs.symlinkSync(stateDir, symDir);
      assert.throws(() => loadKbHttpEnvFileWithMeta(symDir), /symlinked KB_STATE/);

      // Precedence: env.KB_MCP_TOKEN > $KB_STATE/http.env > disabled
      assert.equal(
        resolveExpectedKbToken({ stateDir, env: { KB_MCP_TOKEN: "env_override_tok" } }),
        "env_override_tok"
      );
      assert.equal(resolveExpectedKbToken({ stateDir, env: {} }), canary);
      assert.equal(
        resolveExpectedKbToken({ stateDir: path.join(sandbox, "absent-state"), env: {} }),
        ""
      );

      // Write-ahead reload marker lifecycle
      assert.equal(hasKbReloadPending(stateDir), false);
      writeKbReloadPending(stateDir);
      assert.equal(hasKbReloadPending(stateDir), true);
      assert.equal(clearKbReloadPending(stateDir), true);
      assert.equal(hasKbReloadPending(stateDir), false);
    });

    await test("kb serve --root --state-dir loads $KB_STATE/http.env with stripped env & rejects secret CLI flags", async () => {
      await withIsolatedSetupEnv(async ({ sandbox, binDir, tmpHome }) => {
        fs.symlinkSync(process.execPath, path.join(binDir, "node"));
        const customVault = path.join(sandbox, "custom-vault");
        const customState = path.join(sandbox, "custom-state");
        initVault(customVault);
        saveDraft(customVault, {
          slug: "root-flag-note",
          title: "Custom Vault Note",
          domain: "infra",
          summary: "Loaded via --root flag.",
          sources: ["https://example.com"],
          body: "Custom root content.",
        });
        promoteDraft(customVault, { slug: "root-flag-note" });

        const token = "kb_serve_http_env_token_abc123";
        persistKbHttpEnvFile(customState, { KB_MCP_TOKEN: token });

        // Reject secret flags on CLI argv
        for (const badFlag of ["--token=foo", "--mcp-token=foo", "--kb-mcp-token=foo"]) {
          assert.throws(
            () =>
              execFileSync(KB_BIN, ["serve", badFlag], {
                env: { PATH: `${binDir}:/usr/bin:/bin`, HOME: tmpHome },
                encoding: "utf8",
                stdio: ["ignore", "pipe", "pipe"],
              }),
            /Refusing --/
          );
        }

        const srvPort = await allocFreePort();
        const strippedEnv = { PATH: `${binDir}:/usr/bin:/bin`, HOME: tmpHome };
        const child = spawn(
          KB_BIN,
          [
            "serve",
            "--port",
            String(srvPort),
            "--host",
            "127.0.0.1",
            "--root",
            customVault,
            "--state-dir",
            customState,
          ],
          { env: strippedEnv, stdio: ["ignore", "pipe", "pipe"] }
        );
        try {
          const deadline = Date.now() + 5000;
          let ready = false;
          while (Date.now() < deadline) {
            try {
              const r = await fetch(`http://127.0.0.1:${srvPort}/health`);
              if (r.ok) {
                ready = true;
                break;
              }
            } catch { /* retry until ready */ }
            await new Promise((r) => setTimeout(r, 50));
          }
          assert.equal(ready, true, "kb serve --root --state-dir should respond on /health");

          const listUnauth = await fetch(`http://127.0.0.1:${srvPort}/mcp`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
          }).then((r) => r.json());
          const unauthNames = listUnauth.result.tools.map((t) => t.name);
          assert.equal(unauthNames.includes("kb_save_draft"), false);
          assert.equal(unauthNames.includes("kb_promote"), false);
          assert.equal(unauthNames.includes("kb_delete_draft"), false);
          assert.equal(unauthNames.includes("kb_ingest_youtube"), false);

          const writeDenied = await fetch(`http://127.0.0.1:${srvPort}/mcp`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 2,
              method: "tools/call",
              params: { name: "kb_save_draft", arguments: { slug: "x", title: "x", domain: "d", summary: "s", body: "b" } },
            }),
          }).then((r) => r.json());
          assert.equal(writeDenied.error.code, -32001);

          const listAuth = await fetch(`http://127.0.0.1:${srvPort}/mcp`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
          }).then((r) => r.json());
          const authNames = listAuth.result.tools.map((t) => t.name);
          for (const wt of ["kb_save_draft", "kb_promote", "kb_delete_draft", "kb_ingest_youtube"]) {
            assert.equal(authNames.includes(wt), true, `Missing ${wt} with Bearer auth`);
          }

          // Confirm note from custom --root vault is searchable
          const searchRes = await fetch(`http://127.0.0.1:${srvPort}/mcp`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 4,
              method: "tools/call",
              params: { name: "kb_search", arguments: { query: "Custom Vault Note" } },
            }),
          }).then((r) => r.json());
          assert.match(searchRes.result.content[0].text, /root-flag-note/);
        } finally {
          child.kill("SIGTERM");
          await new Promise((r) => child.once("exit", r));
        }
      });
    });

    await test("runSetup persists 0600 http.env outside vault, preserves stripped env, rotates token on reload, and preserves pending reload when stopped", async () => {
      await withIsolatedSetupEnv(async ({ sandbox, binDir, tmpHome, tmpSysBin, tmpProjState, tmpKbState }) => {
        const projBin = path.resolve(KB_DIR, "..", "proj", "proj");
        fs.symlinkSync(process.execPath, path.join(binDir, "node"));
        process.env.PATH = `${binDir}:/usr/bin:/bin`;

        const vaultDir = path.join(sandbox, "setup-auth-vault");
        const port = await allocFreePort();
        const tokenA = "kb_setup_token_alpha_12345";
        const tokenB = "kb_setup_token_beta_67890";

        // Reject KB_STATE inside KB_ROOT before touching disk
        assert.throws(
          () =>
            runSetup({
              kbRoot: vaultDir,
              stateDir: path.join(vaultDir, "bad-state"),
              skipWeb: true,
              homeDir: tmpHome,
              sysBin: tmpSysBin,
              env: { ...process.env, KB_MCP_TOKEN: tokenA },
            }),
          /inside KB_ROOT/
        );

        try {
          // 1) Initial setup with KB_MCP_TOKEN persists 0600 http.env, registers --root & --state-dir, zero token leaks
          const r1 = runSetup({
            kbRoot: vaultDir,
            stateDir: tmpKbState,
            skipWeb: false,
            port,
            homeDir: tmpHome,
            sysBin: tmpSysBin,
            env: { ...process.env, KB_MCP_TOKEN: tokenA },
          });
          assert.equal(r1.http_env.status, "created");
          assert.equal(r1.http_env.auth_configured, true);
          assert.equal(r1.web.status, "started");
          assert.equal(hasKbReloadPending(tmpKbState), false);
          assert.equal(JSON.stringify(r1).includes(tokenA), false);

          const httpEnvPath = path.join(tmpKbState, "http.env");
          assert.equal(fs.statSync(httpEnvPath).mode & 0o777, 0o600);
          assert.equal(fs.existsSync(path.join(vaultDir, "http.env")), false);

          const webTsv = fs.readFileSync(path.join(tmpProjState, "web.tsv"), "utf8");
          assert.equal(webTsv.includes(tokenA), false);
          assert.match(webTsv, /--root /);
          assert.match(webTsv, /--state-dir /);

          const logPath = path.join(tmpProjState, "web-logs", "kb-mcp.log");
          if (fs.existsSync(logPath)) {
            assert.equal(fs.readFileSync(logPath, "utf8").includes(tokenA), false);
          }

          // Verify tokenA grants write tools on live service
          const authA = await fetch(`http://127.0.0.1:${port}/mcp`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokenA}` },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
          }).then((r) => r.json());
          assert.equal(authA.result.tools.some((t) => t.name === "kb_save_draft"), true);

          // 2) Re-run in stripped env: http.env stays untouched and live service keeps auth
          const stBefore = JSON.parse(
            execFileSync(projBin, ["web", "status", "kb-mcp", "--json"], { encoding: "utf8" })
          );
          const r2 = runSetup({
            kbRoot: vaultDir,
            stateDir: tmpKbState,
            skipWeb: false,
            port,
            homeDir: tmpHome,
            sysBin: tmpSysBin,
            env: { ...process.env }, // KB_MCP_TOKEN unset
          });
          assert.equal(r2.http_env.status, "unchanged");
          assert.equal(r2.http_env.auth_configured, true);
          assert.equal(loadKbHttpEnvFileWithMeta(tmpKbState).values.KB_MCP_TOKEN, tokenA);

          // 3) Rotate KB_MCP_TOKEN -> reloads live kb-mcp and clears pending marker
          const r3 = runSetup({
            kbRoot: vaultDir,
            stateDir: tmpKbState,
            skipWeb: false,
            port,
            homeDir: tmpHome,
            sysBin: tmpSysBin,
            env: { ...process.env, KB_MCP_TOKEN: tokenB },
          });
          assert.equal(r3.http_env.status, "updated");
          assert.equal(r3.web.status, "restarted");
          assert.equal(hasKbReloadPending(tmpKbState), false);
          const stAfter = JSON.parse(
            execFileSync(projBin, ["web", "status", "kb-mcp", "--json"], { encoding: "utf8" })
          );
          assert.notEqual(stAfter.child_pid, stBefore.child_pid);

          const oldTokenRejected = await fetch(`http://127.0.0.1:${port}/mcp`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokenA}` },
            body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
          }).then((r) => r.json());
          assert.equal(oldTokenRejected.result.tools.some((t) => t.name === "kb_save_draft"), false);

          const newTokenAccepted = await fetch(`http://127.0.0.1:${port}/mcp`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokenB}` },
            body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
          }).then((r) => r.json());
          assert.equal(newTokenAccepted.result.tools.some((t) => t.name === "kb_save_draft"), true);

          // 4) When intentionally stopped, token update preserves .http-env-reload-pending and keeps service stopped
          execFileSync(projBin, ["web", "stop", "kb-mcp"], { stdio: "ignore" });
          const rStopped = runSetup({
            kbRoot: vaultDir,
            stateDir: tmpKbState,
            skipWeb: false,
            port,
            homeDir: tmpHome,
            sysBin: tmpSysBin,
            env: { ...process.env, KB_MCP_TOKEN: tokenA },
          });
          assert.equal(rStopped.web.status, "stopped");
          assert.equal(hasKbReloadPending(tmpKbState), true);
          execFileSync(projBin, ["web", "restart", "kb-mcp"], { stdio: "ignore" });
          const rReconciled = runSetup({
            kbRoot: vaultDir,
            stateDir: tmpKbState,
            skipWeb: false,
            port,
            homeDir: tmpHome,
            sysBin: tmpSysBin,
            env: { ...process.env },
          });
          assert.equal(rReconciled.web.status, "restarted");
          assert.equal(hasKbReloadPending(tmpKbState), false);

          // 5) Always registers explicit --root and --state-dir even when KB_STATE / XDG_CONFIG_HOME are unset
          const defaultStateEnv = { ...process.env };
          delete defaultStateEnv.KB_STATE;
          delete defaultStateEnv.XDG_CONFIG_HOME;
          defaultStateEnv.KB_MCP_TOKEN = tokenA;
          const rDefaultState = runSetup({
            kbRoot: vaultDir,
            skipWeb: false,
            port,
            homeDir: tmpHome,
            sysBin: tmpSysBin,
            env: defaultStateEnv,
          });
          assert.equal(rDefaultState.web.ready, true);
          const regRows = execFileSync(projBin, ["web", "registered", "--json"], {
            encoding: "utf8",
          });
          const parsedReg = JSON.parse(regRows).find((e) => e.name === "kb-mcp");
          const expectedDefaultKbState = path.join(fs.realpathSync(tmpHome), ".config", "kb");
          assert.equal(parsedReg.command.includes(`--root ${fs.realpathSync(vaultDir)}`), true);
          assert.equal(parsedReg.command.includes(`--state-dir ${expectedDefaultKbState}`), true);
        } finally {
          try {
            execFileSync(projBin, ["web", "rm", "kb-mcp", "--yes"], { stdio: "ignore" });
          } catch { /* best-effort teardown */ }
        }
      });
    });

    process.stdout.write("\nAll tools/kb tests passed.\n");
  } finally {
    if (prevToken === undefined) delete process.env.KB_MCP_TOKEN;
    else process.env.KB_MCP_TOKEN = prevToken;
    for (const dir of tmpRoots) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});

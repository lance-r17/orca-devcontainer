#!/usr/bin/env -S node --no-warnings
// Comprehensive test suite for tools/kb (vault, FTS5, stdio MCP, Streamable HTTP, Web UI).

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  mergeChangelog,
  parseFrontmatter,
  serializeNote,
  validateSlug,
} from "./lib/frontmatter.mjs";
import { createHttpServer } from "./lib/http.mjs";
import {
  getNote,
  initVault,
  listTopics,
  promoteDraft,
  reindexVault,
  saveDraft,
  searchNotes,
} from "./lib/store.mjs";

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
      assert.equal(toolsRes.result.tools.length, 7);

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

        // Authenticated MCP: all 7 tools listed and write succeeds.
        const listAuth = await fetch(`${baseUrl}/mcp`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer super-secret-token",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/list" }),
        }).then((r) => r.json());
        assert.equal(listAuth.result.tools.length, 7);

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

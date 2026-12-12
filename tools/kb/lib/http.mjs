// Streamable HTTP MCP endpoint (/mcp) and Read-Only Web Knowledge Reader (/)

import crypto from "node:crypto";
import http from "node:http";
import { validateSlug } from "./frontmatter.mjs";
import {
  assertStateDirOutsideVault,
  defaultKbStateDir,
  loadKbHttpEnvFile,
  validateKbToken,
} from "./http-env.mjs";
import { handleMcpMessage } from "./mcp.mjs";
import { defaultKbRoot, getNote, getStatus, listTopics, searchNotes } from "./store.mjs";

const MAX_BODY_BYTES = 5 * 1024 * 1024;

export function resolveExpectedKbToken({ stateDir = null, env = process.env } = {}) {
  const rawEnvToken = env?.KB_MCP_TOKEN;
  if (typeof rawEnvToken === "string" && rawEnvToken !== "") {
    return validateKbToken(rawEnvToken);
  }
  if (stateDir) {
    const fileValues = loadKbHttpEnvFile(stateDir);
    const fileToken = fileValues.KB_MCP_TOKEN;
    if (typeof fileToken === "string" && fileToken !== "") {
      return validateKbToken(fileToken);
    }
  }
  return "";
}

function isAuthorizedWrite(req, { stateDir = null, env = process.env } = {}) {
  let expected = "";
  try {
    expected = resolveExpectedKbToken({ stateDir, env });
  } catch {
    return false;
  }
  if (!expected) return false;
  const auth = req.headers.authorization;
  if (typeof auth !== "string") return false;
  const match = auth.match(/^Bearer\s+(.+)$/i);
  if (!match) return false;
  const provided = match[1].trim();
  const expectedBuf = Buffer.from(expected, "utf8");
  const providedBuf = Buffer.from(provided, "utf8");
  if (expectedBuf.length !== providedBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        const err = new Error("Payload Too Large");
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        const err = new Error("Empty request body");
        err.statusCode = 400;
        reject(err);
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        const err = new Error("Invalid JSON body");
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, statusCode, data, extraHeaders = {}) {
  const payload = JSON.stringify(data);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(payload);
}

const READER_HTML = `<!doctype html>
<html lang="en" data-theme="dark">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Orca Knowledge Base</title>
  <style>
    :root {
      --bg: #0d1117;
      --surface: #161b22;
      --surface-2: #1f2630;
      --border: #2d3748;
      --text: #e6edf3;
      --muted: #8b949e;
      --accent: #38bdf8;
      --accent-soft: rgba(56, 189, 248, 0.14);
      --ok: #34d399;
      --warn: #fbbf24;
      --danger: #f87171;
      --code-bg: #0b0f14;
    }
    [data-theme="light"] {
      --bg: #f6f8fa;
      --surface: #ffffff;
      --surface-2: #f0f4f8;
      --border: #d0d7de;
      --text: #1f2328;
      --muted: #59636e;
      --accent: #0969da;
      --accent-soft: rgba(9, 105, 218, 0.1);
      --ok: #1a7f37;
      --warn: #9a6700;
      --danger: #cf222e;
      --code-bg: #f6f8fa;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.55;
    }
    header {
      position: sticky;
      top: 0;
      z-index: 10;
      background: var(--surface);
      border-bottom: 1px solid var(--border);
      padding: 0.75rem 1rem;
      display: flex;
      flex-wrap: wrap;
      gap: 0.75rem;
      align-items: center;
      justify-content: space-between;
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 0.6rem;
      font-weight: 700;
      font-size: 1.05rem;
    }
    .badge {
      display: inline-block;
      font-size: 0.75rem;
      font-weight: 600;
      padding: 0.15rem 0.5rem;
      border-radius: 999px;
      border: 1px solid var(--border);
      background: var(--surface-2);
      color: var(--muted);
    }
    .badge.ok { color: var(--ok); border-color: color-mix(in srgb, var(--ok) 40%, transparent); }
    .badge.medium { color: var(--accent); border-color: color-mix(in srgb, var(--accent) 40%, transparent); }
    .badge.warn, .badge.stale { color: var(--warn); border-color: color-mix(in srgb, var(--warn) 50%, transparent); }
    .controls {
      display: flex;
      flex: 1;
      max-width: 680px;
      gap: 0.5rem;
      align-items: center;
    }
    input[type="search"] {
      flex: 1;
      min-width: 160px;
      padding: 0.5rem 0.75rem;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--bg);
      color: var(--text);
      font-size: 0.95rem;
    }
    button {
      cursor: pointer;
      padding: 0.45rem 0.75rem;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--surface-2);
      color: var(--text);
      font-size: 0.85rem;
    }
    button.active {
      background: var(--accent-soft);
      border-color: var(--accent);
      color: var(--accent);
      font-weight: 600;
    }
    .layout {
      display: grid;
      grid-template-columns: 330px 1fr;
      min-height: calc(100vh - 60px);
    }
    @media (max-width: 820px) {
      .layout { grid-template-columns: 1fr; }
      aside { border-right: none !important; border-bottom: 1px solid var(--border); max-height: 45vh; }
    }
    aside {
      border-right: 1px solid var(--border);
      background: var(--surface);
      padding: 0.85rem;
      overflow-y: auto;
    }
    .filters {
      display: flex;
      flex-wrap: wrap;
      gap: 0.35rem;
      margin-bottom: 0.75rem;
    }
    .note-list {
      display: flex;
      flex-direction: column;
      gap: 0.45rem;
    }
    .note-card {
      text-align: left;
      width: 100%;
      padding: 0.65rem 0.75rem;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--bg);
    }
    .note-card.selected {
      border-color: var(--accent);
      background: var(--accent-soft);
    }
    .note-card h3 {
      margin: 0 0 0.25rem;
      font-size: 0.95rem;
      color: var(--text);
    }
    .note-card p {
      margin: 0.25rem 0 0;
      font-size: 0.82rem;
      color: var(--muted);
    }
    .meta-row {
      display: flex;
      flex-wrap: wrap;
      gap: 0.35rem;
      align-items: center;
      font-size: 0.75rem;
      color: var(--muted);
    }
    main {
      padding: 1.5rem 2rem;
      max-width: 920px;
      width: 100%;
    }
    @media (max-width: 820px) {
      main { padding: 1rem; }
    }
    .stale-banner {
      padding: 0.65rem 0.9rem;
      border-radius: 8px;
      border: 1px solid color-mix(in srgb, var(--warn) 50%, transparent);
      background: color-mix(in srgb, var(--warn) 10%, transparent);
      color: var(--warn);
      margin-bottom: 1rem;
      font-size: 0.9rem;
    }
    .article-body h1, .article-body h2, .article-body h3 {
      margin-top: 1.4em;
      border-bottom: 1px solid var(--border);
      padding-bottom: 0.25rem;
    }
    .article-body pre {
      background: var(--code-bg);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 0.85rem;
      overflow-x: auto;
    }
    .article-body code {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 0.88em;
      background: var(--surface-2);
      padding: 0.1rem 0.35rem;
      border-radius: 4px;
    }
    .article-body pre code { background: none; padding: 0; }
    .article-body table {
      border-collapse: collapse;
      width: 100%;
      margin: 1rem 0;
    }
    .article-body th, .article-body td {
      border: 1px solid var(--border);
      padding: 0.45rem 0.65rem;
      text-align: left;
    }
    .article-body blockquote {
      margin: 0.8rem 0;
      padding: 0.2rem 0.9rem;
      border-left: 3px solid var(--accent);
      color: var(--muted);
    }
    a { color: var(--accent); }
    .sources-box {
      margin-top: 1.75rem;
      padding: 0.9rem 1rem;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--surface);
    }
  </style>
</head>
<body>
  <header>
    <div class="brand">
      <span>Orca Knowledge Base</span>
      <span id="count-badge" class="badge">0 notes</span>
    </div>
    <div class="controls">
      <input id="search" type="search" placeholder="Search verified notes..." autocomplete="off">
      <button id="stale-btn" type="button">Stale only</button>
      <button id="theme-btn" type="button">Theme</button>
    </div>
  </header>
  <div class="layout">
    <aside>
      <div id="domain-filters" class="filters"></div>
      <div id="tag-filters" class="filters"></div>
      <div id="note-list" class="note-list"></div>
    </aside>
    <main id="detail">
      <p style="color: var(--muted);">Select a canonical note from the sidebar or search to read.</p>
    </main>
  </div>
  <script>
    const state = { q: "", domain: "", tag: "", stale: false, selected: "", notes: [] };

    const esc = (s) => String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");

    const safeHref = (url) => {
      try {
        const u = new URL(String(url));
        return (u.protocol === "http:" || u.protocol === "https:") ? u.href : null;
      } catch { return null; }
    };

    function renderMarkdown(md) {
      const blocks = [];
      let text = esc(String(md ?? "").replace(/\\r\\n/g, "\\n"));
      text = text.replace(/\`\`\`([a-zA-Z0-9_-]*)\\n([\\s\\S]*?)\`\`\`/g, (_m, _lang, code) => {
        const idx = blocks.length;
        blocks.push("<pre><code>" + code + "</code></pre>");
        return "@@BLOCK_" + idx + "@@";
      });

      const lines = text.split("\\n");
      const out = [];
      let inList = false;
      let inTable = false;

      const inlineFmt = (s) => s
        .replace(/\`([^\`]+)\`/g, "<code>$1</code>")
        .replace(/\\*\\*([^*]+)\\*\\*/g, "<strong>$1</strong>")
        .replace(/\\[([^\\]]+)\\]\\(([^)]+)\\)/g, (_m, label, rawUrl) => {
          const decodedUrl = rawUrl.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'");
          const href = safeHref(decodedUrl);
          return href ? '<a href="' + esc(href) + '" target="_blank" rel="noopener noreferrer">' + label + "</a>" : label + " (" + rawUrl + ")";
        });

      const closeList = () => { if (inList) { out.push("</ul>"); inList = false; } };
      const closeTable = () => { if (inTable) { out.push("</tbody></table>"); inTable = false; } };

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const blockMatch = line.match(/^@@BLOCK_(\\d+)@@$/);
        if (blockMatch) {
          closeList(); closeTable();
          out.push(blocks[Number(blockMatch[1])]);
          continue;
        }
        if (/^\\|.*\\|$/.test(line.trim())) {
          closeList();
          const cells = line.trim().slice(1, -1).split("|").map((c) => c.trim());
          if (!inTable) {
            const next = (lines[i + 1] || "").trim();
            if (/^\\|[\\s:-]+(\\|[\\s:-]+)*\\|$/.test(next)) {
              out.push("<table><thead><tr>" + cells.map((c) => "<th>" + inlineFmt(c) + "</th>").join("") + "</tr></thead><tbody>");
              inTable = true;
              i++;
              continue;
            }
            out.push("<table><tbody>");
            inTable = true;
          }
          out.push("<tr>" + cells.map((c) => "<td>" + inlineFmt(c) + "</td>").join("") + "</tr>");
          continue;
        }
        closeTable();

        const heading = line.match(/^(#{1,3})\\s+(.*)$/);
        if (heading) {
          closeList();
          const lvl = heading[1].length;
          out.push("<h" + lvl + ">" + inlineFmt(heading[2]) + "</h" + lvl + ">");
          continue;
        }
        if (line.startsWith("&gt; ")) {
          closeList();
          out.push("<blockquote>" + inlineFmt(line.slice(5)) + "</blockquote>");
          continue;
        }
        const li = line.match(/^[-*]\\s+(.*)$/);
        if (li) {
          if (!inList) { out.push("<ul>"); inList = true; }
          out.push("<li>" + inlineFmt(li[1]) + "</li>");
          continue;
        }
        closeList();
        if (!line.trim()) {
          out.push("");
        } else {
          out.push("<p>" + inlineFmt(line) + "</p>");
        }
      }
      closeList(); closeTable();
      return out.join("\\n");
    }

    async function loadList() {
      const params = new URLSearchParams();
      if (state.q) params.set("q", state.q);
      if (state.domain) params.set("domain", state.domain);
      if (state.tag) params.set("tag", state.tag);
      if (state.stale) params.set("stale", "1");
      const res = await fetch("/api/notes?" + params.toString());
      const data = await res.json();
      state.notes = data.notes || [];
      document.getElementById("count-badge").textContent = data.totalCanonical + " canonical notes";

      const domWrap = document.getElementById("domain-filters");
      domWrap.innerHTML = "";
      const allBtn = document.createElement("button");
      allBtn.textContent = "All domains";
      if (!state.domain) allBtn.className = "active";
      allBtn.onclick = () => { state.domain = ""; loadList(); };
      domWrap.appendChild(allBtn);
      for (const [dom, cnt] of Object.entries(data.domains || {})) {
        const b = document.createElement("button");
        b.textContent = dom + " (" + cnt + ")";
        if (state.domain === dom) b.className = "active";
        b.onclick = () => { state.domain = state.domain === dom ? "" : dom; loadList(); };
        domWrap.appendChild(b);
      }

      const tagWrap = document.getElementById("tag-filters");
      tagWrap.innerHTML = "";
      for (const [t, cnt] of Object.entries(data.tags || {}).slice(0, 14)) {
        const b = document.createElement("button");
        b.textContent = "#" + t + " (" + cnt + ")";
        if (state.tag === t) b.className = "active";
        b.onclick = () => { state.tag = state.tag === t ? "" : t; loadList(); };
        tagWrap.appendChild(b);
      }

      const listWrap = document.getElementById("note-list");
      listWrap.innerHTML = "";
      if (state.notes.length === 0) {
        listWrap.innerHTML = '<p style="color:var(--muted);font-size:0.9rem;">No matching notes.</p>';
        return;
      }
      for (const n of state.notes) {
        const card = document.createElement("button");
        card.className = "note-card" + (state.selected === n.id ? " selected" : "");
        card.dataset.id = n.id;
        card.innerHTML =
          "<h3>" + esc(n.title) + "</h3>" +
          '<div class="meta-row">' +
            '<span class="badge">' + esc(n.domain) + "</span>" +
            '<span class="badge ' + (n.confidence === "high" ? "ok" : n.confidence === "low" ? "warn" : "medium") + '">' + esc(n.confidence) + "</span>" +
            (n.stale ? '<span class="badge stale">STALE</span>' : "") +
            "<span>" + esc(n.verified_at) + "</span>" +
          "</div>" +
          "<p>" + esc(n.summary) + "</p>";
        card.onclick = () => selectNote(n.id);
        listWrap.appendChild(card);
      }
      if (!state.selected && state.notes.length > 0) {
        selectNote(state.notes[0].id);
      }
    }

    async function selectNote(id) {
      state.selected = id;
      for (const el of document.querySelectorAll(".note-card")) {
        el.classList.toggle("selected", el.dataset.id === id);
      }
      const res = await fetch("/api/notes/" + id);
      const detail = document.getElementById("detail");
      if (!res.ok) {
        detail.innerHTML = "<p>Note not found.</p>";
        return;
      }
      const n = await res.json();
      const sourcesHtml = (n.sources || []).map((s) => {
        const href = safeHref(s);
        return href
          ? '<li><a href="' + esc(href) + '" target="_blank" rel="noopener noreferrer">' + esc(s) + "</a></li>"
          : "<li><code>" + esc(s) + "</code></li>";
      }).join("");
      const relatedHtml = (n.related || []).length
        ? "<p><strong>Related:</strong> " + n.related.map((r) => '<button type="button" data-related="' + esc(r) + '">' + esc(r) + "</button> ").join("") + "</p>"
        : "";
      detail.innerHTML =
        (n.stale ? '<div class="stale-banner">' + esc(n.stale_warning) + "</div>" : "") +
        '<div class="meta-row" style="margin-bottom:0.6rem;">' +
          '<span class="badge">' + esc(n.id) + "</span>" +
          '<span class="badge ' + (n.confidence === "high" ? "ok" : n.confidence === "low" ? "warn" : "medium") + '">confidence: ' + esc(n.confidence) + "</span>" +
          '<span class="badge">verified: ' + esc(n.verified_at) + "</span>" +
          (n.review_after ? '<span class="badge ' + (n.stale ? "stale" : "") + '">review_after: ' + esc(n.review_after) + "</span>" : "") +
          (n.tags || []).map((t) => '<span class="badge">#' + esc(t) + "</span>").join("") +
        "</div>" +
        '<h1 style="margin-top:0.25rem;">' + esc(n.title) + "</h1>" +
        '<p style="color:var(--muted);">' + esc(n.summary) + "</p>" +
        '<article class="article-body">' + renderMarkdown(n.body) + "</article>" +
        relatedHtml +
        '<div class="sources-box"><strong>Primary Sources</strong><ul>' + (sourcesHtml || "<li>None listed</li>") + "</ul></div>";
      for (const btn of detail.querySelectorAll("[data-related]")) {
        btn.addEventListener("click", () => selectNote(btn.dataset.related));
      }
    }

    let timer = null;
    document.getElementById("search").addEventListener("input", (e) => {
      state.q = e.target.value.trim();
      clearTimeout(timer);
      timer = setTimeout(loadList, 140);
    });
    document.getElementById("stale-btn").addEventListener("click", (e) => {
      state.stale = !state.stale;
      e.target.classList.toggle("active", state.stale);
      loadList();
    });
    document.getElementById("theme-btn").addEventListener("click", () => {
      const root = document.documentElement;
      const next = root.getAttribute("data-theme") === "dark" ? "light" : "dark";
      root.setAttribute("data-theme", next);
      localStorage.setItem("kb-theme", next);
    });
    const savedTheme = localStorage.getItem("kb-theme");
    if (savedTheme === "light" || savedTheme === "dark") {
      document.documentElement.setAttribute("data-theme", savedTheme);
    }
    loadList();
  </script>
</body>
</html>
`;

/**
 * Create the Streamable HTTP MCP + Web Reader HTTP server instance (caller listens).
 */
export function createHttpServer(
  kbRoot,
  { stateDir = null, env = process.env, youtubeOptions = undefined } = {}
) {
  return http.createServer(async (req, res) => {
    try {
      const parsedUrl = new URL(req.url || "/", "http://127.0.0.1");
      const pathname = parsedUrl.pathname;

      if (pathname === "/mcp") {
        if (req.method === "GET") {
          return sendJson(
            res,
            405,
            {
              jsonrpc: "2.0",
              error: {
                code: -32000,
                message: "Method Not Allowed: use POST /mcp for Streamable HTTP requests",
              },
              id: null,
            },
            { Allow: "POST, DELETE" }
          );
        }
        if (req.method === "DELETE") {
          return sendJson(res, 200, { ok: true });
        }
        if (req.method !== "POST") {
          return sendJson(res, 405, { error: "Method Not Allowed" }, { Allow: "POST, DELETE" });
        }

        const body = await readJsonBody(req);
        const canWrite = isAuthorizedWrite(req, { stateDir, env });

        if (Array.isArray(body)) {
          const replies = [];
          for (const msg of body) {
            const reply = await handleMcpMessage(kbRoot, msg, {
              canWrite,
              youtubeOptions,
            });
            if (reply) replies.push(reply);
          }
          if (replies.length === 0) {
            res.writeHead(202);
            res.end();
            return;
          }
          return sendJson(res, 200, replies);
        }

        const reply = await handleMcpMessage(kbRoot, body, {
          canWrite,
          youtubeOptions,
        });
        if (!reply) {
          res.writeHead(202);
          res.end();
          return;
        }
        return sendJson(res, 200, reply);
      }

      if (req.method === "GET" && pathname === "/health") {
        const status = getStatus(kbRoot);
        return sendJson(res, 200, { ok: true, ...status });
      }

      if (req.method === "GET" && pathname === "/api/notes") {
        const q = parsedUrl.searchParams.get("q") || "";
        const domain = parsedUrl.searchParams.get("domain") || "";
        const tag = parsedUrl.searchParams.get("tag") || "";
        const staleParam = parsedUrl.searchParams.get("stale") || "";
        const staleOnly = staleParam === "1" || staleParam === "true";
        const limit = Number(parsedUrl.searchParams.get("limit") || 100);

        const topics = listTopics(kbRoot);
        // Never expose unapproved drafts/ via unauthenticated Web Reader API.
        const notes = searchNotes(kbRoot, {
          query: q,
          domain,
          tag,
          includeDrafts: false,
          staleOnly,
          limit,
        });
        return sendJson(res, 200, {
          notes,
          totalCanonical: topics.totalCanonical,
          domains: topics.domains,
          tags: topics.tags,
        });
      }

      if (req.method === "GET" && pathname.startsWith("/api/notes/")) {
        const rest = pathname.slice("/api/notes/".length);
        const parts = rest.split("/").filter(Boolean);
        if (parts.length !== 2) {
          return sendJson(res, 400, { error: "Expected /api/notes/<domain>/<slug>" });
        }
        let domain;
        let slug;
        try {
          domain = validateSlug(decodeURIComponent(parts[0]), "domain");
          slug = validateSlug(decodeURIComponent(parts[1]), "slug");
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
        }
        try {
          const note = getNote(kbRoot, `${domain}/${slug}`);
          return sendJson(res, 200, note);
        } catch (err) {
          return sendJson(res, 404, { error: err.message });
        }
      }

      if (req.method === "GET" && pathname === "/") {
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(READER_HTML);
        return;
      }

      return sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      const code = typeof err.statusCode === "number" ? err.statusCode : 500;
      return sendJson(res, code, { error: err.message || "Internal error" });
    }
  });
}

export function runHttpServer(
  kbRoot = defaultKbRoot(),
  {
    port = Number(process.env.KB_PORT || 6770),
    host = "0.0.0.0",
    stateDir = null,
    env = process.env,
    youtubeOptions = undefined,
  } = {}
) {
  const effectiveStateDir = stateDir || defaultKbStateDir(env);
  assertStateDirOutsideVault(effectiveStateDir, kbRoot);
  loadKbHttpEnvFile(effectiveStateDir);
  resolveExpectedKbToken({ stateDir: effectiveStateDir, env });
  const server = createHttpServer(kbRoot, {
    stateDir: effectiveStateDir,
    env,
    youtubeOptions,
  });
  server.listen(port, host, () => {
    const addr = server.address();
    process.stderr.write(
      `orca-kb listening on http://${host}:${addr.port} (MCP: POST /mcp, Reader: GET /)\n`
    );
  });
  return server;
}

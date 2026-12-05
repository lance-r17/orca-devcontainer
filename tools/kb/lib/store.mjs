// Knowledge Base vault storage, Git lifecycle, and SQLite FTS5 indexing.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import {
  mergeChangelog,
  normalizeCanonicalInput,
  normalizeDraftInput,
  normalizeStringList,
  parseFrontmatter,
  renderIndexMarkdown,
  serializeNote,
  validateSlug,
} from "./frontmatter.mjs";

export function defaultKbRoot() {
  return path.resolve(
    process.env.KB_ROOT || "/workspaces/projects/personal/knowledge"
  );
}

export function todayISO(now = new Date()) {
  return now.toISOString().slice(0, 10);
}

export function isStale(reviewAfter, today = todayISO()) {
  return Boolean(
    reviewAfter &&
      /^\d{4}-\d{2}-\d{2}$/.test(reviewAfter) &&
      reviewAfter < today
  );
}

export function staleWarningFor(reviewAfter, today = todayISO()) {
  if (!isStale(reviewAfter, today)) return "";
  return `[STALE: review_after ${reviewAfter} passed — re-verify volatile claims]`;
}

function resolveInside(baseDir, relPath) {
  const root = path.resolve(baseDir);
  const full = path.resolve(root, relPath);
  if (full !== root && !full.startsWith(root + path.sep)) {
    throw new Error(`Path escapes vault directory: ${relPath}`);
  }
  return full;
}

function runGit(kbRoot, args, { allowFail = false } = {}) {
  try {
    return execFileSync("git", ["-C", kbRoot, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (err) {
    if (allowFail) return null;
    const msg = err.stderr?.toString().trim() || err.message;
    throw new Error(`git ${args.join(" ")} failed: ${msg}`);
  }
}

function ensureGitRepo(kbRoot) {
  const gitDir = path.join(kbRoot, ".git");
  if (!fs.existsSync(gitDir)) {
    try {
      runGit(kbRoot, ["init", "-b", "main"]);
    } catch {
      runGit(kbRoot, ["init"]);
      runGit(kbRoot, ["symbolic-ref", "HEAD", "refs/heads/main"], {
        allowFail: true,
      });
    }
  }
  // Ensure Git can commit in clean CI/container environments without overwriting global config.
  const name = runGit(kbRoot, ["config", "user.name"], { allowFail: true });
  const email = runGit(kbRoot, ["config", "user.email"], { allowFail: true });
  if (!name) runGit(kbRoot, ["config", "user.name", "Orca KB"]);
  if (!email) runGit(kbRoot, ["config", "user.email", "kb@orca.local"]);
}

function commitPaths(kbRoot, relPaths, message) {
  runGit(kbRoot, ["add", "-A", "--", ...relPaths]);
  try {
    execFileSync(
      "git",
      ["-C", kbRoot, "diff", "--cached", "--quiet", "--", ...relPaths],
      { stdio: "ignore" }
    );
    return {
      committed: false,
      sha: runGit(kbRoot, ["rev-parse", "--short", "HEAD"], { allowFail: true }),
    };
  } catch {
    runGit(kbRoot, ["commit", "-m", message, "--", ...relPaths]);
    const sha = runGit(kbRoot, ["rev-parse", "--short", "HEAD"], {
      allowFail: true,
    });
    return { committed: true, sha };
  }
}

function openDatabase(kbRoot) {
  const dbPath = path.join(kbRoot, ".kb", "index.sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS kb_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS notes (
      id TEXT PRIMARY KEY,
      slug TEXT NOT NULL,
      domain TEXT NOT NULL,
      title TEXT NOT NULL,
      summary TEXT NOT NULL,
      tags_json TEXT NOT NULL,
      sources_json TEXT NOT NULL,
      related_json TEXT NOT NULL,
      confidence TEXT NOT NULL,
      verified_at TEXT NOT NULL,
      review_after TEXT,
      body TEXT NOT NULL,
      rel_path TEXT NOT NULL,
      mtime_ms INTEGER NOT NULL,
      sha256 TEXT NOT NULL
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(
      id UNINDEXED,
      title,
      summary,
      tags,
      domain,
      body,
      tokenize='porter unicode61'
    );

    -- Reserved seam for future semantic embeddings / RRF hybrid search (Option 3)
    CREATE TABLE IF NOT EXISTS note_embeddings (
      id TEXT PRIMARY KEY REFERENCES notes(id) ON DELETE CASCADE,
      model TEXT NOT NULL,
      dims INTEGER NOT NULL,
      vector BLOB NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  db.prepare(
    "INSERT OR IGNORE INTO kb_meta(key, value) VALUES ('schema_version', '1')"
  ).run();
  return db;
}

function withDb(kbRoot, fn) {
  initVault(kbRoot);
  const db = openDatabase(kbRoot);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

const DEFAULT_GITIGNORE = `.kb/
drafts/
`;

const DEFAULT_README = `# Personal Knowledge Base

Environment-wide curated research notes managed by \`kb\` and the \`researcher\` skill.

- \`notes/<domain>/<slug>.md\` — Canonical, citation-backed living topic notes (source of truth, committed to Git).
- \`drafts/<slug>.md\` — Active iterative research drafts (gitignored and excluded from default search until promoted).
- \`INDEX.md\` — Auto-generated directory of all canonical notes.
- \`.kb/index.sqlite\` — Disposable SQLite FTS5 search index rebuilt automatically from Markdown files.

## Quick Commands

\`\`\`bash
kb status --json
kb search "<query>" --json
kb topics --json
kb remote create-github <owner/repo>   # Optional private GitHub backup
\`\`\`
`;

/**
 * Initialize vault directory layout, .gitignore, INDEX.md, Git repo, and SQLite schema.
 */
export function initVault(kbRoot = defaultKbRoot()) {
  const root = path.resolve(kbRoot);
  fs.mkdirSync(path.join(root, "notes"), { recursive: true });
  fs.mkdirSync(path.join(root, "drafts"), { recursive: true });
  fs.mkdirSync(path.join(root, ".kb"), { recursive: true });

  const gitignorePath = path.join(root, ".gitignore");
  if (!fs.existsSync(gitignorePath)) {
    fs.writeFileSync(gitignorePath, DEFAULT_GITIGNORE, "utf8");
  }
  const readmePath = path.join(root, "README.md");
  if (!fs.existsSync(readmePath)) {
    fs.writeFileSync(readmePath, DEFAULT_README, "utf8");
  }
  const indexPath = path.join(root, "INDEX.md");
  if (!fs.existsSync(indexPath)) {
    fs.writeFileSync(indexPath, renderIndexMarkdown([]), "utf8");
  }

  ensureGitRepo(root);
  const head = runGit(root, ["rev-parse", "--verify", "HEAD"], {
    allowFail: true,
  });
  if (!head) {
    commitPaths(
      root,
      [".gitignore", "README.md", "INDEX.md"],
      "kb: initialize knowledge vault"
    );
  }

  const db = openDatabase(root);
  db.close();
  return root;
}

function collectCanonicalFiles(notesDir) {
  const results = [];
  if (!fs.existsSync(notesDir)) return results;

  const walk = (dir, depth) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith(".md")) {
        const relFromNotes = path
          .relative(notesDir, full)
          .split(path.sep)
          .join("/");
        const slug = path.basename(entry.name, ".md");
        const parts = relFromNotes.split("/");
        const dirDomain = parts.length > 1 ? parts[0] : "general";
        results.push({
          fullPath: full,
          relPath: `notes/${relFromNotes}`,
          dirDomain,
          slug,
        });
      }
    }
  };
  walk(notesDir, 0);
  return results;
}

function parseCanonicalFile(item) {
  const stat = fs.statSync(item.fullPath);
  const raw = fs.readFileSync(item.fullPath, "utf8");
  const sha256 = crypto.createHash("sha256").update(raw).digest("hex");
  const { meta, body } = parseFrontmatter(raw);
  const domain = String(meta.domain || item.dirDomain).trim().toLowerCase();
  const slug = item.slug.toLowerCase();
  const id = `${domain}/${slug}`;
  const title = String(meta.title || slug).trim();
  const summary = String(meta.summary || "").trim();
  const tags = normalizeStringList(meta.tags, "tags").map((t) =>
    t.toLowerCase()
  );
  const sources = normalizeStringList(meta.sources, "sources");
  const related = normalizeStringList(meta.related, "related");
  const confidence = String(meta.confidence || "medium").trim().toLowerCase();
  const verified_at = String(meta.verified_at || stat.mtime.toISOString().slice(0, 10)).trim();
  const review_after = meta.review_after ? String(meta.review_after).trim() : null;
  return {
    id,
    slug,
    domain,
    title,
    summary,
    tags,
    sources,
    related,
    confidence,
    verified_at,
    review_after,
    body,
    rel_path: item.relPath,
    mtime_ms: Math.trunc(stat.mtimeMs),
    sha256,
  };
}

function syncDatabase(kbRoot, db, { force = false } = {}) {
  const files = collectCanonicalFiles(path.join(kbRoot, "notes"));
  const existingRows = db
    .prepare("SELECT id, rel_path, mtime_ms, sha256 FROM notes")
    .all();
  const byRel = new Map();
  for (const r of existingRows) {
    byRel.set(r.rel_path, { id: r.id, mtime_ms: r.mtime_ms, sha256: r.sha256 });
  }

  const seenRel = new Set();
  const toUpsert = [];
  for (const file of files) {
    seenRel.add(file.relPath);
    const stat = fs.statSync(file.fullPath);
    const mtimeMs = Math.trunc(stat.mtimeMs);
    const prev = byRel.get(file.relPath);
    if (!force && prev && prev.mtime_ms === mtimeMs) continue;
    const parsed = parseCanonicalFile(file);
    if (!force && prev && prev.sha256 === parsed.sha256 && prev.id === parsed.id) {
      db.prepare("UPDATE notes SET mtime_ms = ? WHERE id = ?").run(
        mtimeMs,
        parsed.id
      );
      continue;
    }
    toUpsert.push({ parsed, prevId: prev?.id });
  }

  const toDeleteIds = [];
  for (const r of existingRows) {
    if (!seenRel.has(r.rel_path)) {
      toDeleteIds.push(r.id);
    }
  }

  if (!force && toUpsert.length === 0 && toDeleteIds.length === 0) {
    return { updated: 0, deleted: 0 };
  }

  const delNote = db.prepare("DELETE FROM notes WHERE id = ?");
  const delFts = db.prepare("DELETE FROM notes_fts WHERE id = ?");
  const insNote = db.prepare(`
    INSERT OR REPLACE INTO notes
      (id, slug, domain, title, summary, tags_json, sources_json, related_json,
       confidence, verified_at, review_after, body, rel_path, mtime_ms, sha256)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insFts = db.prepare(`
    INSERT INTO notes_fts (id, title, summary, tags, domain, body)
    VALUES (?, ?, ?, ?, ?, ?)
  `);

  db.exec("BEGIN IMMEDIATE");
  try {
    if (force) {
      db.exec("DELETE FROM notes_fts");
      db.exec("DELETE FROM notes");
    } else {
      for (const id of toDeleteIds) {
        delFts.run(id);
        delNote.run(id);
      }
    }
    for (const item of toUpsert) {
      const n = item.parsed;
      if (!force && item.prevId && item.prevId !== n.id) {
        delFts.run(item.prevId);
        delNote.run(item.prevId);
      }
      delFts.run(n.id);
      insNote.run(
        n.id,
        n.slug,
        n.domain,
        n.title,
        n.summary,
        JSON.stringify(n.tags),
        JSON.stringify(n.sources),
        JSON.stringify(n.related),
        n.confidence,
        n.verified_at,
        n.review_after,
        n.body,
        n.rel_path,
        n.mtime_ms,
        n.sha256
      );
      insFts.run(
        n.id,
        n.title,
        n.summary,
        n.tags.join(" "),
        n.domain,
        n.body
      );
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }

  return { updated: toUpsert.length, deleted: toDeleteIds.length };
}

function hydrateNoteRow(row, today, { includeBody = false } = {}) {
  const tags = JSON.parse(row.tags_json || "[]");
  const sources = JSON.parse(row.sources_json || "[]");
  const related = JSON.parse(row.related_json || "[]");
  const stale = isStale(row.review_after, today);
  const out = {
    status: "canonical",
    id: row.id,
    slug: row.slug,
    domain: row.domain,
    title: row.title,
    summary: row.summary,
    tags,
    sources,
    related,
    confidence: row.confidence,
    verified_at: row.verified_at,
    review_after: row.review_after || null,
    stale,
    stale_warning: stale ? staleWarningFor(row.review_after, today) : "",
    rel_path: row.rel_path,
  };
  if (includeBody) out.body = row.body;
  return out;
}

function tokenizeQuery(query) {
  const raw = String(query ?? "").trim();
  if (!raw) return [];
  const matches = raw.match(/[\p{L}\p{N}]+/gu) || [];
  return [...new Set(matches)];
}

/**
 * Rebuild INDEX.md from all canonical notes synced in the database.
 */
function writeIndexFile(kbRoot, db) {
  const rows = db
    .prepare(
      "SELECT id, slug, domain, title, summary, tags_json, confidence, verified_at, review_after, rel_path FROM notes"
    )
    .all();
  const notes = rows.map((r) => ({
    id: r.id,
    slug: r.slug,
    domain: r.domain,
    title: r.title,
    summary: r.summary,
    tags: JSON.parse(r.tags_json || "[]"),
    confidence: r.confidence,
    verified_at: r.verified_at,
    review_after: r.review_after || "",
    rel_path: r.rel_path,
  }));
  const md = renderIndexMarkdown(notes);
  fs.writeFileSync(path.join(kbRoot, "INDEX.md"), md, "utf8");
}

export function reindexVault(kbRoot = defaultKbRoot()) {
  return withDb(kbRoot, (db) => {
    const syncRes = syncDatabase(path.resolve(kbRoot), db, { force: true });
    writeIndexFile(path.resolve(kbRoot), db);
    const total = db.prepare("SELECT COUNT(*) AS c FROM notes").get().c;
    return { reindexed: total, ...syncRes };
  });
}

function readAllDrafts(kbRoot) {
  const draftsDir = path.join(kbRoot, "drafts");
  if (!fs.existsSync(draftsDir)) return [];
  const out = [];
  for (const name of fs.readdirSync(draftsDir).sort()) {
    if (!name.endsWith(".md")) continue;
    const full = path.join(draftsDir, name);
    const stat = fs.statSync(full);
    if (!stat.isFile()) continue;
    const slug = path.basename(name, ".md");
    const raw = fs.readFileSync(full, "utf8");
    const { meta, body } = parseFrontmatter(raw);
    out.push({
      status: "draft",
      id: `draft:${slug}`,
      slug,
      domain: String(meta.domain || "general").toLowerCase(),
      title: String(meta.title || slug),
      summary: String(meta.summary || ""),
      tags: normalizeStringList(meta.tags, "tags").map((t) => t.toLowerCase()),
      sources: normalizeStringList(meta.sources, "sources"),
      related: normalizeStringList(meta.related, "related"),
      open_questions: normalizeStringList(meta.open_questions, "open_questions"),
      target_slug: meta.target_slug ? String(meta.target_slug) : "",
      confidence: String(meta.confidence || "medium").toLowerCase(),
      verified_at: String(meta.verified_at || stat.mtime.toISOString().slice(0, 10)),
      review_after: meta.review_after ? String(meta.review_after) : null,
      rel_path: `drafts/${name}`,
      updated_at: stat.mtime.toISOString(),
      body,
    });
  }
  return out;
}

/**
 * Search canonical notes (plus optional drafts) using SQLite FTS5 BM25 ranking.
 * Includes a pluggable optionalVectorScores hook for future hybrid RRF retrieval.
 */
export function searchNotes(
  kbRoot = defaultKbRoot(),
  {
    query = "",
    domain = "",
    tag = "",
    includeDrafts = false,
    staleOnly = false,
    limit = 10,
    today = todayISO(),
    optionalVectorScores = null,
  } = {}
) {
  const root = path.resolve(kbRoot);
  const cleanDomain = domain ? validateSlug(domain, "domain") : "";
  const cleanTag = tag ? String(tag).trim().toLowerCase() : "";
  const maxLimit = Math.min(Math.max(Number(limit) || 10, 1), 100);

  return withDb(root, (db) => {
    syncDatabase(root, db);

    const tokens = tokenizeQuery(query);
    let results = [];

    const runFts = (ftsExpr) => {
      const sql = `
        SELECT n.*, bm25(notes_fts, 0.0, 10.0, 6.0, 5.0, 3.0, 1.0) AS bm25_score,
               snippet(notes_fts, 5, '«', '»', ' … ', 32) AS snippet
        FROM notes_fts
        JOIN notes n ON n.id = notes_fts.id
        WHERE notes_fts MATCH ?
        ${cleanDomain ? "AND n.domain = ?" : ""}
        ORDER BY bm25_score ASC, n.verified_at DESC
        LIMIT ?
      `;
      const params = cleanDomain
        ? [ftsExpr, cleanDomain, maxLimit * 3]
        : [ftsExpr, maxLimit * 3];
      return db.prepare(sql).all(...params);
    };

    if (tokens.length > 0) {
      const andExpr = tokens.map((t) => `"${t}"`).join(" ");
      let rows = runFts(andExpr);
      if (rows.length === 0 && tokens.length > 1) {
        const orExpr = tokens.map((t) => `"${t}"`).join(" OR ");
        rows = runFts(orExpr);
      }
      results = rows.map((r) => {
        const item = hydrateNoteRow(r, today, { includeBody: false });
        item.score = Number((-r.bm25_score).toFixed(4));
        item.snippet = r.snippet || item.summary;
        return item;
      });
    } else {
      const sql = `
        SELECT * FROM notes
        ${cleanDomain ? "WHERE domain = ?" : ""}
        ORDER BY verified_at DESC, title ASC
        LIMIT ?
      `;
      const rows = cleanDomain
        ? db.prepare(sql).all(cleanDomain, maxLimit * 3)
        : db.prepare(sql).all(maxLimit * 3);
      results = rows.map((r) => {
        const item = hydrateNoteRow(r, today, { includeBody: false });
        item.score = 0;
        item.snippet = item.summary;
        return item;
      });
    }

    if (typeof optionalVectorScores === "function") {
      const vecScores = optionalVectorScores(query, results);
      if (vecScores instanceof Map && vecScores.size > 0) {
        results = results
          .map((r, idx) => ({
            ...r,
            score: Number(
              (1 / (60 + idx) + (vecScores.get(r.id) || 0)).toFixed(6)
            ),
          }))
          .sort((a, b) => b.score - a.score);
      }
    }

    if (cleanTag) {
      results = results.filter((n) => n.tags.includes(cleanTag));
    }
    if (staleOnly) {
      results = results.filter((n) => n.stale);
    }

    if (includeDrafts) {
      const drafts = readAllDrafts(root).filter((d) => {
        if (cleanDomain && d.domain !== cleanDomain) return false;
        if (cleanTag && !d.tags.includes(cleanTag)) return false;
        if (staleOnly) return false;
        if (tokens.length === 0) return true;
        const hay = `${d.title}\n${d.summary}\n${d.tags.join(" ")}\n${d.body}`.toLowerCase();
        return tokens.some((t) => hay.includes(t.toLowerCase()));
      });
      for (const d of drafts) {
        const lowerHay = `${d.title} ${d.summary} ${d.body}`.toLowerCase();
        const hits = tokens.filter((t) => lowerHay.includes(t.toLowerCase())).length;
        results.push({
          status: "draft",
          id: d.id,
          slug: d.slug,
          domain: d.domain,
          title: d.title,
          summary: d.summary,
          tags: d.tags,
          sources: d.sources,
          related: d.related,
          confidence: d.confidence,
          verified_at: d.verified_at,
          review_after: d.review_after,
          stale: false,
          stale_warning: "",
          rel_path: d.rel_path,
          score: hits,
          snippet: `[DRAFT] ${d.summary}`,
        });
      }
    }

    return results.slice(0, maxLimit);
  });
}

export function getNote(
  kbRoot = defaultKbRoot(),
  idOrSlug,
  { today = todayISO() } = {}
) {
  const root = path.resolve(kbRoot);
  const raw = String(idOrSlug ?? "").trim();
  if (!raw) throw new Error("Note identifier is required");

  if (raw.startsWith("draft:")) {
    const slug = validateSlug(raw.slice("draft:".length), "slug");
    const full = resolveInside(path.join(root, "drafts"), `${slug}.md`);
    if (!fs.existsSync(full)) {
      throw new Error(`Draft not found: ${raw}`);
    }
    initVault(root);
    const drafts = readAllDrafts(root);
    const found = drafts.find((d) => d.slug === slug);
    if (!found) throw new Error(`Draft not found: ${raw}`);
    return found;
  }

  return withDb(root, (db) => {
    syncDatabase(root, db);

    if (raw.includes("/")) {
      const parts = raw.split("/");
      if (parts.length !== 2) {
        throw new Error(`Invalid note id "${raw}": expected <domain>/<slug>`);
      }
      const domain = validateSlug(parts[0], "domain");
      const slug = validateSlug(parts[1], "slug");
      const id = `${domain}/${slug}`;
      const row = db.prepare("SELECT * FROM notes WHERE id = ?").get(id);
      if (!row) throw new Error(`Note not found: ${id}`);
      return hydrateNoteRow(row, today, { includeBody: true });
    }

    const slug = validateSlug(raw, "slug");
    const rows = db.prepare("SELECT * FROM notes WHERE slug = ?").all(slug);
    if (rows.length === 0) {
      throw new Error(`Canonical note not found: ${slug}`);
    }
    if (rows.length > 1) {
      const ids = rows.map((r) => r.id).join(", ");
      throw new Error(
        `Ambiguous slug "${slug}" exists in multiple domains (${ids}); pass <domain>/<slug>`
      );
    }
    return hydrateNoteRow(rows[0], today, { includeBody: true });
  });
}

export function listTopics(
  kbRoot = defaultKbRoot(),
  { domain = "", tag = "", staleOnly = false, today = todayISO() } = {}
) {
  const root = path.resolve(kbRoot);
  const cleanDomain = domain ? validateSlug(domain, "domain") : "";
  const cleanTag = tag ? String(tag).trim().toLowerCase() : "";

  return withDb(root, (db) => {
    syncDatabase(root, db);
    const rows = db
      .prepare("SELECT * FROM notes ORDER BY domain ASC, title ASC")
      .all();
    const allNotes = rows.map((r) => hydrateNoteRow(r, today, { includeBody: false }));

    const domainCounts = {};
    const tagCounts = {};
    for (const n of allNotes) {
      domainCounts[n.domain] = (domainCounts[n.domain] || 0) + 1;
      for (const t of n.tags) {
        tagCounts[t] = (tagCounts[t] || 0) + 1;
      }
    }

    const filtered = allNotes.filter((n) => {
      if (cleanDomain && n.domain !== cleanDomain) return false;
      if (cleanTag && !n.tags.includes(cleanTag)) return false;
      if (staleOnly && !n.stale) return false;
      return true;
    });

    return {
      totalCanonical: allNotes.length,
      domains: domainCounts,
      tags: tagCounts,
      notes: filtered,
    };
  });
}

export function listDrafts(kbRoot = defaultKbRoot()) {
  const root = path.resolve(kbRoot);
  initVault(root);
  return readAllDrafts(root).map(({ body: _body, ...meta }) => meta);
}

export function saveDraft(kbRoot = defaultKbRoot(), input, { today = todayISO() } = {}) {
  const root = path.resolve(kbRoot);
  initVault(root);

  const slug = validateSlug(input.slug, "slug");
  let meta = {};
  let body = "";

  if (typeof input.markdown === "string" && input.markdown.trim()) {
    const parsed = parseFrontmatter(input.markdown);
    meta = { ...parsed.meta };
    body = parsed.body;
  }

  const overrideKeys = [
    "title",
    "domain",
    "tags",
    "summary",
    "confidence",
    "verified_at",
    "review_after",
    "sources",
    "related",
    "open_questions",
    "target_slug",
  ];
  for (const k of overrideKeys) {
    if (input[k] !== undefined) meta[k] = input[k];
  }
  if (input.body !== undefined) body = input.body;

  const normalized = normalizeDraftInput(meta, body, today);
  const content = serializeNote(normalized.meta, normalized.body, {
    isDraft: true,
  });

  const dest = resolveInside(path.join(root, "drafts"), `${slug}.md`);
  fs.writeFileSync(dest, content, "utf8");

  return {
    status: "draft",
    id: `draft:${slug}`,
    slug,
    path: dest,
    rel_path: `drafts/${slug}.md`,
    ...normalized.meta,
  };
}

export function promoteDraft(
  kbRoot = defaultKbRoot(),
  {
    slug,
    domain = "",
    targetSlug = "",
    changelogNote = "",
    today = todayISO(),
  }
) {
  const root = path.resolve(kbRoot);
  initVault(root);

  const draftSlug = validateSlug(slug, "slug");
  const draftPath = resolveInside(path.join(root, "drafts"), `${draftSlug}.md`);
  if (!fs.existsSync(draftPath)) {
    throw new Error(`Draft not found: drafts/${draftSlug}.md`);
  }

  const rawDraft = fs.readFileSync(draftPath, "utf8");
  const parsed = parseFrontmatter(rawDraft);
  const effectiveMeta = { ...parsed.meta };
  if (domain) effectiveMeta.domain = domain;

  const resolvedSlug = validateSlug(
    targetSlug || parsed.meta.target_slug || draftSlug,
    "target_slug"
  );
  const canonical = normalizeCanonicalInput(effectiveMeta, parsed.body, today);

  const domainDir = resolveInside(path.join(root, "notes"), canonical.meta.domain);
  fs.mkdirSync(domainDir, { recursive: true });
  const targetPath = resolveInside(domainDir, `${resolvedSlug}.md`);

  const updatedExisting = fs.existsSync(targetPath);
  let finalBody = canonical.body;
  if (updatedExisting) {
    const existingRaw = fs.readFileSync(targetPath, "utf8");
    const existingParsed = parseFrontmatter(existingRaw);
    finalBody = mergeChangelog(
      canonical.body,
      existingParsed.body,
      today,
      changelogNote || "Updated via researcher"
    );
  } else if (changelogNote) {
    finalBody = mergeChangelog(canonical.body, "", today, changelogNote);
  }

  const outputText = serializeNote(canonical.meta, finalBody, {
    isDraft: false,
  });
  fs.writeFileSync(targetPath, outputText, "utf8");
  fs.unlinkSync(draftPath);

  withDb(root, (db) => {
    syncDatabase(root, db);
    writeIndexFile(root, db);
  });

  const relPath = `notes/${canonical.meta.domain}/${resolvedSlug}.md`;
  const gitRes = commitPaths(
    root,
    [relPath, "INDEX.md"],
    `kb: record ${canonical.meta.domain}/${resolvedSlug}`
  );

  return {
    promoted: true,
    id: `${canonical.meta.domain}/${resolvedSlug}`,
    slug: resolvedSlug,
    domain: canonical.meta.domain,
    path: targetPath,
    rel_path: relPath,
    updatedExisting,
    committed: gitRes.committed,
    commitSha: gitRes.sha,
    verified_at: canonical.meta.verified_at,
    review_after: canonical.meta.review_after || null,
  };
}

export function deleteDraft(kbRoot = defaultKbRoot(), slug) {
  const root = path.resolve(kbRoot);
  initVault(root);
  const cleanSlug = validateSlug(slug, "slug");
  const target = resolveInside(path.join(root, "drafts"), `${cleanSlug}.md`);
  if (!fs.existsSync(target)) {
    throw new Error(`Draft not found: drafts/${cleanSlug}.md`);
  }
  fs.unlinkSync(target);
  return { deleted: true, id: `draft:${cleanSlug}`, rel_path: `drafts/${cleanSlug}.md` };
}

export function getStatus(kbRoot = defaultKbRoot(), { today = todayISO() } = {}) {
  const root = path.resolve(kbRoot);
  return withDb(root, (db) => {
    syncDatabase(root, db);
    const rows = db.prepare("SELECT domain, review_after FROM notes").all();
    const domains = {};
    let staleCount = 0;
    for (const r of rows) {
      domains[r.domain] = (domains[r.domain] || 0) + 1;
      if (isStale(r.review_after, today)) staleCount++;
    }
    const draftsCount = readAllDrafts(root).length;
    const branch = runGit(root, ["rev-parse", "--abbrev-ref", "HEAD"], {
      allowFail: true,
    });
    const head = runGit(root, ["rev-parse", "--short", "HEAD"], {
      allowFail: true,
    });
    const porcelain = runGit(root, ["status", "--porcelain"], {
      allowFail: true,
    });
    const remote = runGit(root, ["remote", "get-url", "origin"], {
      allowFail: true,
    });
    return {
      kbRoot: root,
      notesCount: rows.length,
      draftsCount,
      staleCount,
      domains,
      gitInitialized: fs.existsSync(path.join(root, ".git")),
      gitBranch: branch || null,
      gitHead: head || null,
      gitClean: porcelain === "",
      gitRemote: remote || null,
      indexPath: path.join(root, ".kb", "index.sqlite"),
    };
  });
}

export function configureRemote(
  kbRoot = defaultKbRoot(),
  { action, target = "" }
) {
  const root = path.resolve(kbRoot);
  initVault(root);

  if (action === "set") {
    if (!target) throw new Error("Usage: kb remote set <git-url>");
    const existing = runGit(root, ["remote", "get-url", "origin"], {
      allowFail: true,
    });
    if (existing) {
      runGit(root, ["remote", "set-url", "origin", target]);
    } else {
      runGit(root, ["remote", "add", "origin", target]);
    }
    return { action: "set", remote: target };
  }

  if (action === "create-github") {
    const repoName = target || "knowledge";
    const existing = runGit(root, ["remote", "get-url", "origin"], {
      allowFail: true,
    });
    if (existing) {
      throw new Error(`origin remote is already configured (${existing})`);
    }
    const out = execFileSync(
      "gh",
      [
        "repo",
        "create",
        repoName,
        "--private",
        "--source",
        root,
        "--remote",
        "origin",
        "--push",
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
    ).trim();
    return {
      action: "create-github",
      remote: runGit(root, ["remote", "get-url", "origin"], { allowFail: true }),
      detail: out,
    };
  }

  if (action === "push") {
    const existing = runGit(root, ["remote", "get-url", "origin"], {
      allowFail: true,
    });
    if (!existing) {
      throw new Error("No origin remote configured. Run `kb remote set <url>` or `kb remote create-github <name>` first.");
    }
    runGit(root, ["push", "-u", "origin", "HEAD"]);
    return { action: "push", remote: existing };
  }

  throw new Error(`Unknown remote action: ${action}`);
}

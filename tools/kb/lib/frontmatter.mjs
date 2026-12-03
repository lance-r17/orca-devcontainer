// Deterministic YAML frontmatter parser/serializer, slug validation,
// changelog merging, and INDEX.md rendering for Knowledge Base Markdown notes.

export const VALID_CONFIDENCE = new Set(["high", "medium", "low"]);

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,79}$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Validate a domain or note slug against strict kebab-case rules.
 * Rejects path traversal segments, slashes, spaces, and empty values.
 */
export function validateSlug(value, fieldName = "slug") {
  if (typeof value !== "string") {
    throw new Error(`Invalid ${fieldName}: expected a string`);
  }
  const clean = value.trim().toLowerCase();
  if (!clean || !SLUG_RE.test(clean)) {
    throw new Error(
      `Invalid ${fieldName} "${value}": must match ^[a-z0-9][a-z0-9-]{0,79}$ (no slashes, "..", or spaces)`
    );
  }
  return clean;
}

/**
 * Derive a valid slug from arbitrary human text (only when caller didn't pass one).
 */
export function slugify(text) {
  const s = String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80)
    .replace(/-+$/, "");
  return s || "untitled-note";
}

export function validateIsoDate(value, fieldName = "date") {
  if (typeof value !== "string" || !ISO_DATE_RE.test(value.trim())) {
    throw new Error(`Invalid ${fieldName} "${value}": expected YYYY-MM-DD`);
  }
  return value.trim();
}

export function normalizeStringList(value, fieldName = "list") {
  if (value === undefined || value === null || value === "") return [];
  if (Array.isArray(value)) {
    return value.map((v) => String(v).trim()).filter(Boolean);
  }
  if (typeof value === "string") {
    return value
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  throw new Error(`Invalid ${fieldName}: expected array of strings`);
}

function unquoteYamlScalar(raw) {
  const s = raw.trim();
  if (!s) return "";
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try {
      return JSON.parse(s);
    } catch {
      return s.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    }
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  return s;
}

function parseInlineArray(raw) {
  const inner = raw.slice(1, -1).trim();
  if (!inner) return [];
  const items = [];
  let cur = "";
  let quote = null;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote) {
      if (quote === '"' && ch === "\\" && i + 1 < inner.length) {
        cur += ch + inner[i + 1];
        i++;
        continue;
      }
      if (quote === "'" && ch === "'" && inner[i + 1] === "'") {
        cur += "''";
        i++;
        continue;
      }
      cur += ch;
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === ",") {
      const val = unquoteYamlScalar(cur);
      if (val !== "") items.push(val);
      cur = "";
    } else {
      cur += ch;
    }
  }
  const tail = unquoteYamlScalar(cur);
  if (tail !== "") items.push(tail);
  return items;
}

function formatYamlScalar(value) {
  const s = String(value ?? "");
  if (
    s !== "" &&
    /^[A-Za-z0-9._/@+-]+$/.test(s) &&
    !/^(true|false|null|yes|no|on|off|~)$/i.test(s) &&
    !/^[-+]?(\d+(\.\d+)?|\.\d+)$/.test(s)
  ) {
    return s;
  }
  if (ISO_DATE_RE.test(s)) return s;
  return JSON.stringify(s);
}

/**
 * Parse YAML frontmatter and Markdown body from a note string.
 */
export function parseFrontmatter(markdownText) {
  const text = String(markdownText ?? "")
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n");
  if (!text.startsWith("---\n")) {
    return { meta: {}, body: text.trim() };
  }
  const endMarker = text.indexOf("\n---\n", 4);
  const eofMarker = endMarker === -1 && text.endsWith("\n---") ? text.length - 4 : -1;
  const closePos = endMarker !== -1 ? endMarker : eofMarker;
  if (closePos === -1) {
    return { meta: {}, body: text.trim() };
  }

  const rawYaml = text.slice(4, closePos);
  const body = endMarker !== -1 ? text.slice(closePos + 5).replace(/^\n+/, "") : "";
  const meta = {};
  const lines = rawYaml.split("\n");
  let activeArrayKey = null;

  for (const line of lines) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue;

    const listMatch = line.match(/^\s*-\s+(.*)$/);
    if (listMatch && activeArrayKey) {
      meta[activeArrayKey].push(unquoteYamlScalar(listMatch[1]));
      continue;
    }

    const kvMatch = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!kvMatch) {
      activeArrayKey = null;
      continue;
    }

    const key = kvMatch[1];
    const rest = kvMatch[2].trim();
    if (rest === "") {
      meta[key] = [];
      activeArrayKey = key;
    } else if (rest.startsWith("[") && rest.endsWith("]")) {
      meta[key] = parseInlineArray(rest);
      activeArrayKey = null;
    } else if (rest === "null" || rest === "~") {
      meta[key] = "";
      activeArrayKey = null;
    } else {
      meta[key] = unquoteYamlScalar(rest);
      activeArrayKey = null;
    }
  }

  return { meta, body: body.trimEnd() };
}

const CANONICAL_ORDER = [
  "title",
  "domain",
  "tags",
  "summary",
  "confidence",
  "verified_at",
  "review_after",
  "sources",
  "related",
];

const DRAFT_EXTRA_ORDER = ["target_slug", "open_questions"];

/**
 * Serialize metadata and Markdown body deterministically for storage.
 */
export function serializeNote(meta, body, { isDraft = false } = {}) {
  const orderedKeys = isDraft
    ? [...CANONICAL_ORDER, ...DRAFT_EXTRA_ORDER]
    : [...CANONICAL_ORDER];

  const lines = ["---"];
  const emitted = new Set();

  const emitKey = (key, val) => {
    if (val === undefined || val === null || val === "") return;
    if (Array.isArray(val)) {
      const cleaned = val.map((v) => String(v).trim()).filter(Boolean);
      if (cleaned.length === 0) {
        lines.push(`${key}: []`);
      } else {
        lines.push(`${key}:`);
        for (const item of cleaned) {
          lines.push(`  - ${formatYamlScalar(item)}`);
        }
      }
      return;
    }
    lines.push(`${key}: ${formatYamlScalar(val)}`);
  };

  for (const key of orderedKeys) {
    if (key in meta) {
      emitKey(key, meta[key]);
      emitted.add(key);
    }
  }
  for (const key of Object.keys(meta).sort()) {
    if (!emitted.has(key)) emitKey(key, meta[key]);
  }
  lines.push("---", "");
  const trimmedBody = String(body ?? "").trim();
  if (trimmedBody) {
    lines.push(trimmedBody, "");
  }
  return lines.join("\n");
}

/**
 * Validate and normalize frontmatter + body for a staged draft.
 */
export function normalizeDraftInput(meta, body, todayIso) {
  const title = String(meta.title ?? "").trim();
  if (!title) throw new Error("Draft validation failed: 'title' is required");

  const domain = validateSlug(String(meta.domain ?? ""), "domain");
  const summary = String(meta.summary ?? "").trim();
  if (!summary) throw new Error("Draft validation failed: 'summary' is required");

  const confidence = String(meta.confidence || "medium").trim().toLowerCase();
  if (!VALID_CONFIDENCE.has(confidence)) {
    throw new Error(
      `Draft validation failed: 'confidence' must be high, medium, or low (got "${confidence}")`
    );
  }

  const verified_at = meta.verified_at
    ? validateIsoDate(String(meta.verified_at), "verified_at")
    : todayIso;
  const review_after = meta.review_after
    ? validateIsoDate(String(meta.review_after), "review_after")
    : "";

  const tags = normalizeStringList(meta.tags, "tags").map((t) =>
    t.toLowerCase()
  );
  const sources = normalizeStringList(meta.sources, "sources");
  const related = normalizeStringList(meta.related, "related");
  const open_questions = normalizeStringList(
    meta.open_questions,
    "open_questions"
  );
  const target_slug = meta.target_slug
    ? validateSlug(String(meta.target_slug), "target_slug")
    : "";

  const cleanBody = String(body ?? "").trim();
  if (!cleanBody) {
    throw new Error("Draft validation failed: Markdown 'body' cannot be empty");
  }

  const normalizedMeta = {
    title,
    domain,
    tags,
    summary,
    confidence,
    verified_at,
    ...(review_after ? { review_after } : {}),
    sources,
    related,
    ...(target_slug ? { target_slug } : {}),
    ...(open_questions.length ? { open_questions } : {}),
  };

  return { meta: normalizedMeta, body: cleanBody };
}

/**
 * Validate metadata + body before promoting a draft to canonical notes/.
 */
export function normalizeCanonicalInput(meta, body, todayIso) {
  const { meta: base, body: cleanBody } = normalizeDraftInput(
    meta,
    body,
    todayIso
  );
  if (!base.sources || base.sources.length === 0) {
    throw new Error(
      "Promotion blocked: canonical notes require at least one primary source in 'sources'"
    );
  }
  const canonicalMeta = {
    title: base.title,
    domain: base.domain,
    tags: base.tags,
    summary: base.summary,
    confidence: base.confidence,
    verified_at: todayIso,
    ...(base.review_after ? { review_after: base.review_after } : {}),
    sources: base.sources,
    related: base.related,
  };
  return { meta: canonicalMeta, body: cleanBody };
}

function extractChangelogLines(markdownBody) {
  const text = String(markdownBody ?? "").replace(/\r\n/g, "\n");
  const match = text.match(/(?:^|\n)## Changelog\s*\n([\s\S]*?)(?=\n##\s+[^\n]+|$)/);
  if (!match) {
    return { strippedBody: text.trimEnd(), entries: [] };
  }
  const headerStart =
    match.index + (text[match.index] === "\n" ? 1 : 0);
  const blockEnd = match.index + match[0].length;
  const before = text.slice(0, headerStart).trimEnd();
  const after = text.slice(blockEnd).trimStart();
  const strippedBody = [before, after].filter(Boolean).join("\n\n").trimEnd();
  const entries = match[1]
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.startsWith("- "));
  return { strippedBody, entries };
}

/**
 * Preserve previous changelog entries when updating an existing living note,
 * and append a new dated bullet at the bottom.
 */
export function mergeChangelog(newBody, existingBody, dateIso, entryText) {
  const existingParsed = extractChangelogLines(existingBody);
  const newParsed = extractChangelogLines(newBody);
  const combined = [...existingParsed.entries];
  for (const line of newParsed.entries) {
    if (!combined.includes(line)) combined.push(line);
  }
  const bullet = `- ${dateIso}: ${String(entryText || "Updated via researcher").trim()}`;
  if (combined[combined.length - 1] !== bullet) {
    combined.push(bullet);
  }
  const baseBody = newParsed.strippedBody || existingParsed.strippedBody;
  return `${baseBody}\n\n## Changelog\n\n${combined.join("\n")}`;
}

/**
 * Render vault INDEX.md grouped alphabetically by domain.
 */
export function renderIndexMarkdown(notes) {
  const lines = [
    "# Knowledge Base Index",
    "",
    `Canonical verified topic notes (${notes.length}). Drafts under \`drafts/\` are excluded until explicitly promoted.`,
    "",
  ];

  if (notes.length === 0) {
    lines.push("_No canonical topic notes recorded yet._", "");
    return lines.join("\n");
  }

  const byDomain = new Map();
  for (const n of notes) {
    if (!byDomain.has(n.domain)) byDomain.set(n.domain, []);
    byDomain.get(n.domain).push(n);
  }

  for (const domain of [...byDomain.keys()].sort()) {
    lines.push(`## ${domain}`, "");
    const list = byDomain
      .get(domain)
      .slice()
      .sort((a, b) => a.title.localeCompare(b.title));
    for (const n of list) {
      const tagStr =
        n.tags && n.tags.length ? ` · tags: \`${n.tags.join("`, `")}\`` : "";
      const reviewStr = n.review_after ? ` · review after ${n.review_after}` : "";
      lines.push(
        `- [${n.title}](${n.rel_path}) — verified ${n.verified_at}${reviewStr} · \`${n.confidence}\`${tagStr}`
      );
      if (n.summary) lines.push(`  ${n.summary}`);
    }
    lines.push("");
  }

  return lines.join("\n");
}

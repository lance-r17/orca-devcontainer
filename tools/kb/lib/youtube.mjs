// Zero-scrape YouTube multimodal Two-Pass Zoom-In ingestion for `kb`.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { searchNotes } from "./store.mjs";

export const DEFAULT_GEMINI_MODEL = "gemini-flash-latest";
export const DEFAULT_FALLBACK_GEMINI_MODEL = "gemini-flash-lite-latest";
export const DEFAULT_MAX_ZOOMS = 4;
export const MAX_ALLOWED_ZOOMS = 12;
export const MAX_FOCUS_LENGTH = 500;
export const MAX_FOCUS_FILE_BYTES = 2048;
export const ALLOWED_FOCUS_EXTENSIONS = new Set([".txt", ".md"]);
export const PASS1_CHUNK_THRESHOLD_SEC = 7200;
export const PASS1_CHUNK_WINDOW_SEC = 3600;
export const PASS2_MIN_WINDOW_SEC = 10;
export const PASS2_MAX_WINDOW_SEC = 120;
export const PASS2_MERGE_GAP_SEC = 20;
export const MAX_RETRY_AFTER_MS = 15000;

const DEFAULT_YOUTUBE_API_BASE = "https://www.googleapis.com/youtube/v3";
const DEFAULT_OEMBED_BASE = "https://www.youtube.com/oembed";
const DEFAULT_GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta";
const DEFAULT_HTTP_TIMEOUT_MS = 15000;
const DEFAULT_GEMINI_TIMEOUT_MS = 120000;
const MAX_HTTP_BODY_BYTES = 4 * 1024 * 1024;

const CANONICAL_GOOGLE_RPC_STATUSES = new Set([
  "CANCELLED",
  "UNKNOWN",
  "INVALID_ARGUMENT",
  "DEADLINE_EXCEEDED",
  "NOT_FOUND",
  "ALREADY_EXISTS",
  "PERMISSION_DENIED",
  "RESOURCE_EXHAUSTED",
  "FAILED_PRECONDITION",
  "ABORTED",
  "OUT_OF_RANGE",
  "UNIMPLEMENTED",
  "INTERNAL",
  "UNAVAILABLE",
  "DATA_LOSS",
  "UNAUTHENTICATED",
]);

const PROTECTED_HOME_SUBDIRS = [
  ".ssh",
  ".gnupg",
  ".aws",
  ".config",
  ".pi",
  ".claude",
  ".codex",
  ".orca",
  ".gemini",
];
const PROTECTED_SYSTEM_DIRS = ["/etc", "/proc", "/sys", "/dev", "/run"];
const PROTECTED_PATH_SEGMENTS = new Set([".git", ".devcontainer"]);
const SECRET_FILENAME_RE = /^(?:auth\.json|http\.env|id_(?:rsa|ed25519|ecdsa|dsa)(?:\..+)?)$/i;
const SECRET_BASENAME_SUBSTRING_RE = /(?:credentials|secret|token)/i;
// oxlint-disable-next-line no-control-regex -- intentional ASCII control-char rejection
const FOCUS_CONTROL_CHAR_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
const FOCUS_SECRET_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i,
  /AIza[0-9A-Za-z_-]{20,}/,
  /\bsk-[A-Za-z0-9_-]{10,}/,
  /\bgh[pou]_[A-Za-z0-9_]{10,}/,
  /\bgithub_pat_[A-Za-z0-9_]{10,}/,
  /orca:\/\/pair\?/i,
  /\b(?:GEMINI_API_KEY|GOOGLE_API_KEY|YOUTUBE_API_KEY|KB_MCP_TOKEN|QUOTA_HTTP_TOKEN|GH_TOKEN|GITHUB_TOKEN|OPENAI_API_KEY|ANTHROPIC_API_KEY)\s*=/i,
];

const ALLOWED_YOUTUBE_HOSTS = new Set([
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "youtu.be",
]);
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const MODEL_NAME_RE = /^[A-Za-z0-9._-]{1,128}$/;
const MODEL_SECRET_PATTERNS = [
  /AIza[0-9A-Za-z_-]{10,}/,
  /\bya29\.[0-9A-Za-z._-]{10,}/i,
  /^gen-lang-client-[0-9A-Za-z._-]+/i,
  /^sk-[A-Za-z0-9_-]{10,}/,
  /^gh[pou]_[A-Za-z0-9_]{10,}/,
  /^github_pat_[A-Za-z0-9_]{10,}/,
  /^Bearer\s+/i,
];

const QUERY_STOPWORDS = new Set([
  "about",
  "after",
  "also",
  "and",
  "are",
  "been",
  "before",
  "being",
  "between",
  "building",
  "built",
  "can",
  "deep",
  "demo",
  "dive",
  "does",
  "episode",
  "for",
  "from",
  "guide",
  "have",
  "how",
  "into",
  "its",
  "live",
  "more",
  "new",
  "not",
  "our",
  "out",
  "over",
  "part",
  "session",
  "should",
  "show",
  "talk",
  "that",
  "the",
  "their",
  "them",
  "then",
  "there",
  "these",
  "they",
  "this",
  "those",
  "through",
  "tutorial",
  "use",
  "using",
  "video",
  "walkthrough",
  "what",
  "when",
  "where",
  "which",
  "while",
  "who",
  "why",
  "will",
  "with",
  "you",
  "your",
]);

const ELAPSED_SECONDS_DESCRIPTION =
  "strict integer elapsed seconds from 00:00 (e.g. 9m31s = 571, 12m59s = 779; NEVER decimal MMSS integers like 931 or 1299)";

export const PASS1_RESPONSE_SCHEMA = {
  type: "OBJECT",
  properties: {
    executiveThesis: { type: "STRING" },
    observedDurationSec: {
      type: "INTEGER",
      description:
        "Observed total video duration in integer elapsed seconds if visible/known.",
    },
    speakerClaims: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          timestampSec: {
            type: "INTEGER",
            description: ELAPSED_SECONDS_DESCRIPTION,
          },
          claim: { type: "STRING" },
          kind: {
            type: "STRING",
            enum: [
              "architecture",
              "benchmark",
              "code",
              "caveat",
              "definition",
              "claim",
            ],
          },
        },
        required: ["timestampSec", "claim", "kind"],
      },
    },
    mentionedArtifacts: {
      type: "ARRAY",
      items: { type: "STRING" },
    },
    visualDenseSegments: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          startSec: {
            type: "INTEGER",
            description: ELAPSED_SECONDS_DESCRIPTION,
          },
          endSec: {
            type: "INTEGER",
            description: ELAPSED_SECONDS_DESCRIPTION,
          },
          reason: { type: "STRING" },
        },
        required: ["startSec", "endSec", "reason"],
      },
    },
  },
  required: [
    "executiveThesis",
    "speakerClaims",
    "mentionedArtifacts",
    "visualDenseSegments",
  ],
};

const PASS2_RESPONSE_SCHEMA = {
  type: "OBJECT",
  properties: {
    summary: { type: "STRING" },
    slidesAndCode: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          timestampSec: { type: "INTEGER" },
          title: { type: "STRING" },
          ocrText: { type: "STRING" },
          codeSnippet: { type: "STRING" },
          visualTakeaway: { type: "STRING" },
        },
        required: ["timestampSec", "ocrText", "visualTakeaway"],
      },
    },
  },
  required: ["summary", "slidesAndCode"],
};

function trimNonEmpty(val) {
  if (typeof val !== "string") return "";
  return val.trim();
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function formatTimestamp(sec) {
  const total = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = String(m).padStart(2, "0");
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

/**
 * Parse a YouTube timestamp query value (`125`, `125s`, `2m05s`, `1h02m03s`, `0`).
 * Rejects empty, negative, fractional, or malformed values fail-closed.
 */
export function parseTimestampSeconds(raw) {
  if (typeof raw === "number") {
    if (!Number.isInteger(raw) || raw < 0) {
      throw new Error("Invalid YouTube timestamp: expected non-negative integer");
    }
    return raw;
  }
  if (typeof raw !== "string") {
    throw new Error("Invalid YouTube timestamp");
  }
  const s = raw.trim();
  if (!s) {
    throw new Error("Invalid YouTube timestamp: empty value");
  }
  if (/^\d+$/.test(s)) {
    const val = Number(s);
    if (!Number.isSafeInteger(val)) {
      throw new Error("Invalid YouTube timestamp: out of range");
    }
    return val;
  }
  const m = s.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/i);
  if (!m || (!m[1] && !m[2] && !m[3])) {
    throw new Error(`Invalid YouTube timestamp: "${s}"`);
  }
  const hours = m[1] ? Number(m[1]) : 0;
  const mins = m[2] ? Number(m[2]) : 0;
  const secs = m[3] ? Number(m[3]) : 0;
  const total = hours * 3600 + mins * 60 + secs;
  if (!Number.isSafeInteger(total)) {
    throw new Error("Invalid YouTube timestamp: out of range");
  }
  return total;
}

function parseClipEndpoint(raw) {
  const s = trimNonEmpty(raw);
  if (!s) {
    throw new Error("Invalid clip range: empty endpoint");
  }
  if (/^\d+(?::\d{2}){1,2}$/.test(s)) {
    const parts = s.split(":").map(Number);
    if (parts.length === 2) {
      const [mm, ss] = parts;
      if (ss >= 60) throw new Error(`Invalid clip timestamp: "${s}"`);
      return mm * 60 + ss;
    }
    const [hh, mm, ss] = parts;
    if (mm >= 60 || ss >= 60) throw new Error(`Invalid clip timestamp: "${s}"`);
    return hh * 3600 + mm * 60 + ss;
  }
  return parseTimestampSeconds(s);
}

/**
 * Parse `--clip <start..end>` accepting seconds (`120..180`), HMS (`2m00s..3m00s`),
 * or colon timestamps (`02:00..03:00`, `1:02:03..1:03:03`).
 */
export function parseClipRange(raw) {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new Error("Invalid clip range: expected <start..end>");
  }
  const parts = raw.trim().split("..");
  if (parts.length !== 2) {
    throw new Error(`Invalid clip range "${raw}": expected <start..end>`);
  }
  const startSec = parseClipEndpoint(parts[0]);
  const endSec = parseClipEndpoint(parts[1]);
  if (endSec <= startSec) {
    throw new Error(
      `Invalid clip range "${raw}": end (${endSec}s) must be greater than start (${startSec}s)`
    );
  }
  return { startSec, endSec };
}

/**
 * Strictly validate and normalize a public YouTube video URL against SSRF and URL smuggling.
 */
export function normalizeYouTubeUrl(rawUrl) {
  if (typeof rawUrl !== "string") {
    throw new Error("YouTube URL must be a string");
  }
  const trimmed = rawUrl.trim();
  // oxlint-disable-next-line no-control-regex -- intentional ASCII control-char rejection
  if (!trimmed || /[\u0000-\u001F\u007F\s]/.test(trimmed)) {
    throw new Error("Invalid YouTube URL: empty or contains whitespace/control characters");
  }

  const schemeIdx = trimmed.indexOf("://");
  if (schemeIdx === -1) {
    throw new Error("Invalid YouTube URL: missing http/https scheme");
  }
  const afterScheme = trimmed.slice(schemeIdx + 3);
  const authorityEnd = afterScheme.search(/[/?#]/);
  const rawAuthority =
    authorityEnd === -1 ? afterScheme : afterScheme.slice(0, authorityEnd);
  if (rawAuthority.includes("@") || rawAuthority.includes(":")) {
    throw new Error("Invalid YouTube URL: credentials and custom ports are not allowed");
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Invalid YouTube URL: malformed URL");
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported URL protocol "${parsed.protocol}": expected http or https`);
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error("Invalid YouTube URL: embedded credentials are not allowed");
  }
  if (parsed.port !== "") {
    throw new Error("Invalid YouTube URL: custom ports are not allowed");
  }

  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_YOUTUBE_HOSTS.has(host)) {
    throw new Error(`Unsupported YouTube host "${parsed.hostname}"`);
  }

  let videoId = "";
  if (host === "youtu.be") {
    const match = parsed.pathname.match(/^\/([A-Za-z0-9_-]{11})\/?$/);
    if (!match) {
      throw new Error("Invalid youtu.be URL: expected youtu.be/<11-char-videoId>");
    }
    videoId = match[1];
  } else if (parsed.pathname === "/watch" || parsed.pathname === "/watch/") {
    const vAll = parsed.searchParams.getAll("v");
    if (vAll.length !== 1 || !VIDEO_ID_RE.test(vAll[0])) {
      throw new Error("Invalid YouTube watch URL: expected single 11-char v=<videoId>");
    }
    videoId = vAll[0];
  } else {
    const match = parsed.pathname.match(/^\/(?:live|shorts)\/([A-Za-z0-9_-]{11})\/?$/);
    if (!match) {
      throw new Error(
        `Unsupported YouTube URL path "${parsed.pathname}": expected /watch, /live/<id>, /shorts/<id>, or youtu.be/<id>`
      );
    }
    videoId = match[1];
  }

  let tSec = null;
  for (const val of parsed.searchParams.getAll("t")) {
    const sec = parseTimestampSeconds(val);
    if (tSec === null) tSec = sec;
  }
  let startSec = null;
  for (const val of parsed.searchParams.getAll("start")) {
    const sec = parseTimestampSeconds(val);
    if (startSec === null) startSec = sec;
  }
  const anchorSec = tSec !== null ? tSec : startSec;

  return {
    videoId,
    canonicalUrl: `https://www.youtube.com/watch?v=${videoId}`,
    anchorSec,
  };
}

/**
 * Scrub resolved secret substrings and API-key patterns from logs, errors, and warnings.
 */
export function redactSecrets(text, secrets = []) {
  let out = String(text ?? "");
  const uniqueSecrets = [
    ...new Set(
      (Array.isArray(secrets) ? secrets : [])
        .map((s) => (typeof s === "string" ? s.trim() : ""))
        .filter((s) => s.length >= 4)
    ),
  ].sort((a, b) => b.length - a.length);

  for (const secret of uniqueSecrets) {
    out = out.split(secret).join("[REDACTED]");
    const encoded = encodeURIComponent(secret);
    if (encoded && encoded !== secret) {
      out = out.split(encoded).join("[REDACTED]");
    }
  }

  out = out
    .replace(/AIza[0-9A-Za-z_-]{10,}/g, "[REDACTED]")
    .replace(/\bya29\.[0-9A-Za-z._-]{10,}/g, "[REDACTED]")
    .replace(/([?&](?:key|api_key|apikey)=)[^&\s"'<>]+/gi, "$1[REDACTED]")
    .replace(/(x-goog-api-key\s*[:=]\s*)[^\s"',;]+/gi, "$1[REDACTED]")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[REDACTED]");

  return out;
}

function deepRedactSecrets(value, secrets = []) {
  if (typeof value === "string") {
    return redactSecrets(value, secrets);
  }
  if (Array.isArray(value)) {
    return value.map((item) => deepRedactSecrets(item, secrets));
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = deepRedactSecrets(v, secrets);
    }
    return out;
  }
  return value;
}

function validateGeminiModelName(rawModel, secrets = []) {
  const model = trimNonEmpty(rawModel);
  const uniqueSecrets = [
    ...new Set(
      (Array.isArray(secrets) ? secrets : [])
        .map((s) => (typeof s === "string" ? s.trim() : ""))
        .filter((s) => s.length >= 4)
    ),
  ];
  for (const secret of uniqueSecrets) {
    if (model.includes(secret)) {
      throw new Error(
        "Refusing Gemini model name: resolved API key or credential cannot be used as a model identifier"
      );
    }
    const encoded = encodeURIComponent(secret);
    if (encoded && encoded !== secret && model.includes(encoded)) {
      throw new Error(
        "Refusing Gemini model name: resolved API key or credential cannot be used as a model identifier"
      );
    }
  }
  for (const pat of MODEL_SECRET_PATTERNS) {
    if (pat.test(model)) {
      throw new Error(
        "Refusing Gemini model name: credential or API key pattern cannot be used as a model identifier"
      );
    }
  }
  if (!MODEL_NAME_RE.test(model)) {
    throw new Error(
      `Invalid Gemini model name "${redactSecrets(model, secrets)}": expected [A-Za-z0-9._-] (1-128 chars)`
    );
  }
  return model;
}

export function normalizeGoogleRpcStatus(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return CANONICAL_GOOGLE_RPC_STATUSES.has(trimmed) ? trimmed : null;
}

/**
 * Validate and screen a public focus prompt string before storing or sending to Gemini.
 * Never echoes offending content or secret values in thrown errors.
 */
export function validatePublicFocusText(rawFocus, secrets = []) {
  if (typeof rawFocus !== "string") {
    throw new Error("focus must be a string");
  }
  if (FOCUS_CONTROL_CHAR_RE.test(rawFocus)) {
    throw new Error("Refusing focus text: binary or control characters are not allowed");
  }
  const clean = rawFocus.trim();
  if (clean.length > MAX_FOCUS_LENGTH) {
    throw new Error(
      `focus must be at most ${MAX_FOCUS_LENGTH} characters (got ${clean.length})`
    );
  }
  for (const pat of FOCUS_SECRET_PATTERNS) {
    if (pat.test(clean)) {
      throw new Error(
        "Refusing focus text: secret-like credentials or tokens cannot be sent to Gemini"
      );
    }
  }
  const uniqueSecrets = [
    ...new Set(
      (Array.isArray(secrets) ? secrets : [])
        .map((s) => (typeof s === "string" ? s.trim() : ""))
        .filter((s) => s.length >= 4)
    ),
  ];
  for (const secret of uniqueSecrets) {
    if (clean.includes(secret)) {
      throw new Error(
        "Refusing focus text: resolved API key substring cannot be sent to Gemini"
      );
    }
    const encoded = encodeURIComponent(secret);
    if (encoded && encoded !== secret && clean.includes(encoded)) {
      throw new Error(
        "Refusing focus text: resolved API key substring cannot be sent to Gemini"
      );
    }
  }
  return clean;
}

function isSameOrInsidePath(targetPath, rootPath) {
  if (!rootPath) return false;
  const target = path.resolve(targetPath);
  const root = path.resolve(rootPath);
  if (root === "/") return false;
  return target === root || target.startsWith(root + path.sep);
}

function addProtectedRootVariants(set, candidateDir) {
  if (!candidateDir) return;
  const resolved = path.resolve(candidateDir);
  set.add(resolved);
  try {
    set.add(fs.realpathSync(resolved));
  } catch {
    // Directory may not exist yet; keep resolved prefix.
  }
}

function resolveTmpRoot(env = process.env) {
  return path.resolve(trimNonEmpty(env.TMPDIR) || os.tmpdir());
}

export function defaultPublicFocusDir(env = process.env) {
  return path.join(resolveTmpRoot(env), "kb-public-focus");
}

function buildProtectedFocusRoots({ kbRoot = "", env = process.env } = {}) {
  const roots = new Set();
  addProtectedRootVariants(roots, kbRoot);
  addProtectedRootVariants(roots, trimNonEmpty(env.KB_ROOT));
  addProtectedRootVariants(roots, "/workspaces/projects/personal/knowledge");

  // Block workspaces and project checkouts even when outside a Git subdirectory.
  addProtectedRootVariants(roots, "/workspaces");
  addProtectedRootVariants(roots, trimNonEmpty(env.PROJ_ROOT) || "/workspaces/projects");
  addProtectedRootVariants(roots, "/workspaces/projects");

  const homeCandidates = new Set([trimNonEmpty(env.HOME), os.homedir()].filter(Boolean));
  for (const homeDir of homeCandidates) {
    addProtectedRootVariants(roots, path.join(homeDir, "orca", "workspaces"));
    for (const sub of PROTECTED_HOME_SUBDIRS) {
      addProtectedRootVariants(roots, path.join(homeDir, sub));
    }
  }
  for (const sysDir of PROTECTED_SYSTEM_DIRS) {
    addProtectedRootVariants(roots, sysDir);
  }
  return [...roots];
}

function buildBareForbiddenFocusRoots(env = process.env) {
  const roots = new Set(["/"]);
  const candidates = [
    trimNonEmpty(env.HOME),
    os.homedir(),
    resolveTmpRoot(env),
    os.tmpdir(),
    "/tmp",
    "/var/tmp",
  ];
  for (const c of candidates) {
    if (!c) continue;
    addProtectedRootVariants(roots, c);
  }
  return roots;
}

function assertNoGitAncestor(targetPath) {
  let cur = path.resolve(targetPath);
  while (true) {
    const gitMarker = path.join(cur, ".git");
    let hasGit = false;
    try {
      fs.lstatSync(gitMarker);
      hasGit = true;
    } catch (err) {
      if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") {
        throw new Error(
          "Refusing --focus-file: unable to verify ancestor Git repository boundary"
        );
      }
    }
    if (hasGit) {
      throw new Error(
        "Refusing --focus-file inside a Git repository checkout: place public focus files in a dedicated kb-public-focus directory outside Git repositories"
      );
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
}

function assertPublicFocusPathAllowed(targetPath, protectedRoots) {
  const segments = path.resolve(targetPath).split(path.sep);
  for (const seg of segments) {
    if (PROTECTED_PATH_SEGMENTS.has(seg)) {
      throw new Error(
        `Refusing --focus-file inside protected "${seg}" directory: only explicit public .txt/.md files inside kb-public-focus are allowed`
      );
    }
  }
  for (const root of protectedRoots) {
    if (isSameOrInsidePath(targetPath, root)) {
      throw new Error(
        "Refusing --focus-file inside protected Knowledge vault, workspace, credential, or system directory: use a dedicated kb-public-focus directory"
      );
    }
  }
}

function resolveAndValidatePublicFocusDir({
  publicFocusDir = "",
  kbRoot = "",
  env = process.env,
} = {}) {
  let rawDir = "";
  if (publicFocusDir !== undefined && publicFocusDir !== null && String(publicFocusDir) !== "") {
    if (typeof publicFocusDir !== "string" || publicFocusDir.includes("\0")) {
      throw new Error("Invalid publicFocusDir path");
    }
    rawDir = publicFocusDir.trim();
    if (!rawDir) {
      throw new Error("Refusing empty publicFocusDir");
    }
  } else if (
    env.KB_PUBLIC_FOCUS_DIR !== undefined &&
    String(env.KB_PUBLIC_FOCUS_DIR) !== ""
  ) {
    if (typeof env.KB_PUBLIC_FOCUS_DIR !== "string" || env.KB_PUBLIC_FOCUS_DIR.includes("\0")) {
      throw new Error("Invalid KB_PUBLIC_FOCUS_DIR path");
    }
    rawDir = env.KB_PUBLIC_FOCUS_DIR.trim();
    if (!rawDir) {
      rawDir = defaultPublicFocusDir(env);
    }
  } else {
    rawDir = defaultPublicFocusDir(env);
  }

  const protectedRoots = buildProtectedFocusRoots({ kbRoot, env });
  const bareForbiddenRoots = buildBareForbiddenFocusRoots(env);
  const absDir = path.resolve(rawDir);

  if (bareForbiddenRoots.has(absDir)) {
    throw new Error(
      "Refusing public-input directory: must be a dedicated subdirectory, not /, $HOME, or bare temp root"
    );
  }
  assertPublicFocusPathAllowed(absDir, protectedRoots);
  assertNoGitAncestor(absDir);

  let dirStat;
  try {
    dirStat = fs.lstatSync(absDir);
  } catch (err) {
    if (err?.code === "ENOENT") {
      throw new Error(
        `Designated public focus directory does not exist (${absDir}): create it outside workspaces, Git checkouts, and the Knowledge vault`
      );
    }
    throw err;
  }
  if (dirStat.isSymbolicLink()) {
    throw new Error(
      "Refusing public-input directory: symbolic links are not allowed"
    );
  }
  if (!dirStat.isDirectory()) {
    throw new Error(
      "Refusing public-input directory: expected a directory"
    );
  }

  const realDir = fs.realpathSync(absDir);
  if (bareForbiddenRoots.has(realDir)) {
    throw new Error(
      "Refusing public-input directory: must be a dedicated subdirectory, not /, $HOME, or bare temp root"
    );
  }
  assertPublicFocusPathAllowed(realDir, protectedRoots);
  assertNoGitAncestor(realDir);

  return { absDir, realDir, protectedRoots };
}

/**
 * Fail-closed reader for `--focus-file`: enforces a designated non-workspace, non-vault,
 * non-Git `kb-public-focus` directory, extension allowlist, segment-by-segment non-symlink
 * checks, no-symlink/no-device open flags, bounded 2048-byte read, and secret screening
 * BEFORE opening or uploading anything to Gemini.
 */
export function readPublicFocusFile(
  filePath,
  { kbRoot = "", env = process.env, secrets = [], publicFocusDir = "" } = {}
) {
  if (typeof filePath !== "string" || !filePath.trim() || filePath.includes("\0")) {
    throw new Error("Invalid --focus-file path");
  }

  const { absDir, realDir, protectedRoots } = resolveAndValidatePublicFocusDir({
    publicFocusDir,
    kbRoot,
    env,
  });

  const absPath = path.resolve(filePath.trim());
  const base = path.basename(absPath);
  const lowerBase = base.toLowerCase();

  if (base.startsWith(".")) {
    throw new Error(
      `Refusing --focus-file "${base}": dotfiles are not allowed as public focus inputs`
    );
  }
  if (SECRET_FILENAME_RE.test(lowerBase) || SECRET_BASENAME_SUBSTRING_RE.test(lowerBase)) {
    throw new Error(
      `Refusing --focus-file "${base}": credential or secret filenames are not allowed`
    );
  }
  const ext = path.extname(lowerBase);
  if (!ALLOWED_FOCUS_EXTENSIONS.has(ext)) {
    throw new Error(
      `Refusing --focus-file "${base}": only public .txt and .md files are allowed`
    );
  }

  assertPublicFocusPathAllowed(absPath, protectedRoots);
  assertNoGitAncestor(absPath);

  const matchedRoot = isSameOrInsidePath(absPath, absDir) && absPath !== absDir
    ? absDir
    : isSameOrInsidePath(absPath, realDir) && absPath !== realDir
      ? realDir
      : null;
  if (!matchedRoot) {
    throw new Error(
      `Refusing --focus-file outside designated public-input directory (${absDir}): copy public .txt/.md prompt files there or set KB_PUBLIC_FOCUS_DIR`
    );
  }

  const rel = path.relative(matchedRoot, absPath);
  if (!rel || rel === "." || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(
      `Refusing --focus-file outside designated public-input directory (${absDir})`
    );
  }

  const segments = rel.split(path.sep).filter(Boolean);
  let cur = matchedRoot;
  let lst = null;
  for (let i = 0; i < segments.length; i++) {
    cur = path.join(cur, segments[i]);
    const st = fs.lstatSync(cur);
    if (st.isSymbolicLink()) {
      throw new Error("Refusing --focus-file: symbolic links are not allowed");
    }
    const isLeaf = i === segments.length - 1;
    if (isLeaf) {
      if (!st.isFile()) {
        throw new Error("Refusing --focus-file: expected a regular file");
      }
      lst = st;
    } else if (!st.isDirectory()) {
      throw new Error("Refusing --focus-file: expected directory segment");
    }
  }

  if (!lst || lst.size > MAX_FOCUS_FILE_BYTES) {
    throw new Error(
      `--focus-file exceeds ${MAX_FOCUS_FILE_BYTES} byte limit (${lst?.size ?? 0} bytes)`
    );
  }

  const parentReal = fs.realpathSync(path.dirname(absPath));
  if (!isSameOrInsidePath(parentReal, realDir)) {
    throw new Error(
      `Refusing --focus-file outside designated public-input directory (${absDir})`
    );
  }
  const candidate = path.join(parentReal, base);
  assertPublicFocusPathAllowed(candidate, protectedRoots);
  assertNoGitAncestor(candidate);

  const openFlags =
    fs.constants.O_RDONLY |
    (fs.constants.O_NOFOLLOW || 0) |
    (fs.constants.O_NONBLOCK || 0);
  const fd = fs.openSync(candidate, openFlags);
  try {
    const fst = fs.fstatSync(fd);
    if (!fst.isFile()) {
      throw new Error("Refusing --focus-file: expected a regular file");
    }
    if (fst.dev !== lst.dev || fst.ino !== lst.ino) {
      throw new Error("Refusing --focus-file: file changed while opening");
    }
    if (fst.size > MAX_FOCUS_FILE_BYTES) {
      throw new Error(
        `--focus-file exceeds ${MAX_FOCUS_FILE_BYTES} byte limit (${fst.size} bytes)`
      );
    }

    const buf = Buffer.alloc(MAX_FOCUS_FILE_BYTES + 1);
    let totalRead = 0;
    while (totalRead < buf.length) {
      const n = fs.readSync(fd, buf, totalRead, buf.length - totalRead, null);
      if (n === 0) break;
      totalRead += n;
    }
    if (totalRead > MAX_FOCUS_FILE_BYTES) {
      throw new Error(
        `--focus-file exceeds ${MAX_FOCUS_FILE_BYTES} byte limit`
      );
    }

    const slice = buf.subarray(0, totalRead);
    if (slice.includes(0)) {
      throw new Error("Refusing --focus-file: binary/NUL bytes are not allowed");
    }

    return validatePublicFocusText(slice.toString("utf8"), secrets);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Resolve Gemini & YouTube Data API keys without ever reading credential files directly.
 */
export function resolveCredentials(options = {}, env = options.env || process.env) {
  const execImpl = options.execFileSyncImpl || execFileSync;

  let geminiApiKey = trimNonEmpty(options.geminiApiKey);
  if (!geminiApiKey) {
    geminiApiKey = trimNonEmpty(env.GEMINI_API_KEY) || trimNonEmpty(env.GOOGLE_API_KEY);
  }
  if (!geminiApiKey && env.KB_DISABLE_PI_AUTH !== "1") {
    try {
      const resolved = execImpl(
        "pi",
        ["auth", "print-api-key", "--provider", "google"],
        {
          timeout: 5000,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
          env,
        }
      );
      geminiApiKey = trimNonEmpty(resolved);
    } catch {
      geminiApiKey = "";
    }
  }

  let youtubeApiKey = "";
  if (options.youtubeApiKey !== undefined) {
    youtubeApiKey = trimNonEmpty(options.youtubeApiKey);
  } else {
    youtubeApiKey = trimNonEmpty(env.YOUTUBE_API_KEY) || geminiApiKey;
  }

  const secrets = [
    geminiApiKey,
    youtubeApiKey,
    trimNonEmpty(options.geminiApiKey),
    trimNonEmpty(options.youtubeApiKey),
    trimNonEmpty(env.GEMINI_API_KEY),
    trimNonEmpty(env.GOOGLE_API_KEY),
    trimNonEmpty(env.YOUTUBE_API_KEY),
  ].filter((s) => s.length >= 4);

  return {
    geminiApiKey,
    youtubeApiKey,
    secrets: [...new Set(secrets)],
  };
}

export function parseIso8601Duration(iso) {
  if (typeof iso !== "string" || !iso.trim()) return null;
  const match = iso
    .trim()
    .match(/^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/i);
  if (!match || (!match[1] && !match[2] && !match[3] && !match[4])) {
    return null;
  }
  const days = match[1] ? Number(match[1]) : 0;
  const hours = match[2] ? Number(match[2]) : 0;
  const mins = match[3] ? Number(match[3]) : 0;
  const secs = match[4] ? Number(match[4]) : 0;
  const total = days * 86400 + hours * 3600 + mins * 60 + secs;
  return Number.isSafeInteger(total) ? total : null;
}

export function parseChapters(description) {
  if (typeof description !== "string" || !description.trim()) return [];
  const chapters = [];
  const seen = new Set();

  for (const rawLine of description.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const m = line.match(
      /^(?:[-*•]\s*)?(?:\[|\()?(?:(\d{1,2}):)?(\d{1,2}):(\d{2})(?:\]|\))?(?:\s*[-–—:|]\s*|\s+)(.+)$/
    );
    if (!m) continue;
    const hours = m[1] ? Number(m[1]) : 0;
    const mins = Number(m[2]);
    const secs = Number(m[3]);
    if (secs >= 60 || (m[1] && mins >= 60)) continue;
    const startSec = hours * 3600 + mins * 60 + secs;
    const title = m[4].trim();
    if (!title) continue;
    const key = `${startSec}:${title}`;
    if (seen.has(key)) continue;
    seen.add(key);
    chapters.push({
      startSec,
      timestamp: formatTimestamp(startSec),
      title,
    });
  }

  return chapters.sort((a, b) => a.startSec - b.startSec);
}

function stripTrailingUrlPunctuation(raw) {
  let s = raw;
  while (s.length > 0) {
    if (/[.,;:!?'"\]>]/.test(s[s.length - 1])) {
      s = s.slice(0, -1);
      continue;
    }
    if (s.endsWith(")")) {
      const openCount = (s.match(/\(/g) || []).length;
      const closeCount = (s.match(/\)/g) || []).length;
      if (closeCount > openCount) {
        s = s.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return s;
}

function isYouTubeDomain(hostname) {
  const h = hostname.toLowerCase();
  return (
    h === "youtu.be" ||
    h === "youtube.com" ||
    h.endsWith(".youtube.com") ||
    h === "youtube-nocookie.com" ||
    h.endsWith(".youtube-nocookie.com")
  );
}

export function extractOutboundLinks(description) {
  if (typeof description !== "string" || !description.trim()) return [];
  const matches = description.match(/https?:\/\/[^\s<>"'`]+/gi) || [];
  const seen = new Set();
  const out = [];

  for (const raw of matches) {
    const cleaned = stripTrailingUrlPunctuation(raw);
    if (!cleaned) continue;
    let parsed;
    try {
      parsed = new URL(cleaned);
    } catch {
      continue;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
    if (parsed.username || parsed.password) continue;
    if (isYouTubeDomain(parsed.hostname)) continue;
    const href = parsed.href;
    if (!seen.has(href)) {
      seen.add(href);
      out.push(href);
    }
  }

  return out;
}

function buildVaultSearchQuery(title, focus) {
  const sourceText = trimNonEmpty(title) || trimNonEmpty(focus);
  if (!sourceText) return "";
  const tokens = sourceText.match(/[\p{L}\p{N}]{2,}/gu) || [];
  const picked = [];
  const seen = new Set();
  for (const tok of tokens) {
    const lower = tok.toLowerCase();
    if (QUERY_STOPWORDS.has(lower) || seen.has(lower)) continue;
    seen.add(lower);
    picked.push(tok);
    if (picked.length >= 8) break;
  }
  return picked.join(" ");
}

function findRelatedKbMatches(kbRoot, title, focus) {
  if (!kbRoot) return [];
  const resolvedRoot = path.resolve(kbRoot);
  if (
    !fs.existsSync(resolvedRoot) ||
    (!fs.existsSync(path.join(resolvedRoot, ".kb")) &&
      !fs.existsSync(path.join(resolvedRoot, "notes")) &&
      !fs.existsSync(path.join(resolvedRoot, "drafts")))
  ) {
    return [];
  }
  const query = buildVaultSearchQuery(title, focus);
  if (!query) return [];
  try {
    const rows = searchNotes(resolvedRoot, {
      query,
      includeDrafts: true,
      limit: 5,
    });
    return rows.map((r) => ({
      id: r.id,
      status: r.status,
      title: r.title,
      domain: r.domain,
      summary: r.summary,
      stale: Boolean(r.stale),
      score: r.score,
      rel_path: r.rel_path,
    }));
  } catch {
    return [];
  }
}

async function raceWithAbort(promise, signal, onAbort) {
  if (signal.aborted) {
    try {
      await onAbort?.();
    } catch { /* best-effort abort cleanup */ }
    const reason = signal.reason;
    throw reason instanceof Error ? reason : new Error(String(reason || "Aborted"));
  }

  let abortListener = null;
  const abortPromise = new Promise((_, reject) => {
    abortListener = () => {
      const reason = signal.reason;
      reject(reason instanceof Error ? reason : new Error(String(reason || "Aborted")));
      try {
        Promise.resolve(onAbort?.()).catch(() => {});
      } catch { /* best-effort abort cleanup */ }
    };
    signal.addEventListener("abort", abortListener, { once: true });
  });
  abortPromise.catch(() => {});

  try {
    const result = await Promise.race([
      Promise.resolve(promise),
      abortPromise,
    ]);
    if (signal.aborted) {
      const reason = signal.reason;
      throw reason instanceof Error ? reason : new Error(String(reason || "Aborted"));
    }
    return result;
  } finally {
    if (abortListener) {
      signal.removeEventListener("abort", abortListener);
    }
  }
}

/**
 * Execute `fetchImpl` and consume the full response body while holding a single
 * `AbortController` deadline across headers and stream completion.
 */
async function fetchTextWithDeadline(
  fetchImpl,
  url,
  init,
  { timeoutMs, maxBytes = MAX_HTTP_BODY_BYTES }
) {
  const controller = new AbortController();
  const makeTimeoutErr = () => {
    const err = new Error(`Request timed out after ${timeoutMs}ms`);
    err.name = "AbortError";
    return err;
  };
  const timer = setTimeout(() => {
    controller.abort(makeTimeoutErr());
  }, timeoutMs);

  let res = null;
  try {
    res = await raceWithAbort(
      fetchImpl(url, { ...init, signal: controller.signal }),
      controller.signal
    );

    let text = "";
    if (res?.body && typeof res.body.getReader === "function") {
      const reader = res.body.getReader();
      const chunks = [];
      let totalBytes = 0;
      const cancelReader = () => reader.cancel().catch(() => {});
      try {
        while (true) {
          const step = await raceWithAbort(
            reader.read(),
            controller.signal,
            cancelReader
          );
          if (step.done) break;
          const chunk =
            step.value instanceof Uint8Array
              ? step.value
              : Buffer.from(step.value || "");
          totalBytes += chunk.byteLength;
          if (totalBytes > maxBytes) {
            await cancelReader();
            throw new Error(`Response body exceeded ${maxBytes} byte cap`);
          }
          chunks.push(chunk);
        }
        text = Buffer.concat(chunks).toString("utf8");
      } finally {
        try {
          reader.releaseLock();
        } catch { /* best-effort reader lock release */ }
      }
    } else if (typeof res?.text === "function") {
      text = await raceWithAbort(
        res.text(),
        controller.signal,
        () => res.body?.cancel?.().catch?.(() => {})
      );
      if (Buffer.byteLength(text, "utf8") > maxBytes) {
        throw new Error(`Response body exceeded ${maxBytes} byte cap`);
      }
    }

    return {
      ok: Boolean(res?.ok),
      status: Number(res?.status || 0),
      headers: res?.headers,
      text,
    };
  } catch (err) {
    if (res?.body && !res.body.locked && typeof res.body.cancel === "function") {
      res.body.cancel().catch(() => {});
    }
    const receivedStatus = Number(res?.status || 0);
    if (res && Number.isInteger(receivedStatus) && receivedStatus > 0) {
      const bodyErr = new Error(err?.message || "Response body read failed");
      if (err?.name) bodyErr.name = err.name;
      if (err?.code) bodyErr.code = err.code;
      bodyErr.httpStatus = receivedStatus;
      bodyErr.httpOk = Boolean(res.ok);
      bodyErr.headers = res.headers;
      throw bodyErr;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Pass 0: Fetch public YouTube metadata via YouTube Data API v3 (`x-goog-api-key`)
 * with automatic fallback to zero-auth YouTube oEmbed on missing key or errors.
 */
export async function fetchVideoMetadata(canonical, options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw new Error("Global fetch is unavailable");
  }
  const youtubeApiBase = (options.youtubeApiBase || DEFAULT_YOUTUBE_API_BASE).replace(
    /\/+$/,
    ""
  );
  const oembedBase = (options.oembedBase || DEFAULT_OEMBED_BASE).replace(/\/+$/, "");
  const timeoutMs =
    Number(options.httpTimeoutMs ?? options.timeoutMs) || DEFAULT_HTTP_TIMEOUT_MS;
  const secrets = options.secrets || [];
  const youtubeApiKey = trimNonEmpty(options.youtubeApiKey);
  const warnings = [];

  if (youtubeApiKey) {
    const url = `${youtubeApiBase}/videos?part=snippet,contentDetails,topicDetails&id=${encodeURIComponent(
      canonical.videoId
    )}`;
    try {
      const res = await fetchTextWithDeadline(
        fetchImpl,
        url,
        {
          method: "GET",
          headers: {
            "x-goog-api-key": youtubeApiKey,
            Accept: "application/json",
          },
          redirect: "error",
        },
        { timeoutMs }
      );
      let data = null;
      try {
        data = res.text ? JSON.parse(res.text) : null;
      } catch {
        data = null;
      }

      if (res.ok && Array.isArray(data?.items) && data.items.length > 0) {
        const item = data.items[0] || {};
        const snippet = item.snippet || {};
        const contentDetails = item.contentDetails || {};
        const topicDetails = item.topicDetails || {};
        const description =
          typeof snippet.description === "string" ? snippet.description : "";
        const durationIso = trimNonEmpty(contentDetails.duration) || null;
        return deepRedactSecrets(
          {
            metadataSource: "youtube_data_api",
            title: trimNonEmpty(snippet.title),
            channelTitle: trimNonEmpty(snippet.channelTitle),
            publishedAt: trimNonEmpty(snippet.publishedAt) || null,
            durationIso,
            durationSec: parseIso8601Duration(durationIso),
            chapters: parseChapters(description),
            outboundLinks: extractOutboundLinks(description),
            topicCategories: Array.isArray(topicDetails.topicCategories)
              ? topicDetails.topicCategories.filter((x) => typeof x === "string")
              : [],
            warnings,
          },
          secrets
        );
      }

      const rawReason = trimNonEmpty(data?.error?.errors?.[0]?.reason);
      const safeReason = /^[A-Za-z0-9_.-]{1,64}$/.test(rawReason)
        ? redactSecrets(rawReason, secrets)
        : normalizeGoogleRpcStatus(data?.error?.status) || "";
      const apiMsg = data?.error?.message || `HTTP ${res.status}`;
      const detail = res.ok
        ? "empty video items"
        : `HTTP ${res.status}${safeReason ? ` (${safeReason})` : ""}: ${apiMsg}`;
      warnings.push(
        redactSecrets(
          `YouTube Data API v3 lookup failed (${detail}); falling back to zero-auth oEmbed.`,
          secrets
        )
      );
    } catch (err) {
      warnings.push(
        redactSecrets(
          `YouTube Data API v3 request failed (${err?.message || "network error"}); falling back to zero-auth oEmbed.`,
          secrets
        )
      );
    }
  } else {
    warnings.push(
      "YOUTUBE_API_KEY and GEMINI_API_KEY unavailable for YouTube Data API v3; using zero-auth oEmbed fallback."
    );
  }

  // Zero-auth oEmbed fallback: never send x-goog-api-key or Authorization headers.
  const oembedUrl = `${oembedBase}?url=${encodeURIComponent(
    canonical.canonicalUrl
  )}&format=json`;
  try {
    const res = await fetchTextWithDeadline(
      fetchImpl,
      oembedUrl,
      {
        method: "GET",
        headers: { Accept: "application/json" },
        redirect: "error",
      },
      { timeoutMs }
    );
    if (res.ok) {
      const data = res.text ? JSON.parse(res.text) : null;
      return deepRedactSecrets(
        {
          metadataSource: "oembed",
          title: trimNonEmpty(data?.title),
          channelTitle: trimNonEmpty(data?.author_name),
          publishedAt: null,
          durationIso: null,
          durationSec: null,
          chapters: [],
          outboundLinks: [],
          topicCategories: [],
          warnings,
        },
        secrets
      );
    }
    warnings.push(
      redactSecrets(`YouTube oEmbed fallback failed with HTTP ${res.status}.`, secrets)
    );
  } catch (err) {
    warnings.push(
      redactSecrets(
        `YouTube oEmbed fallback failed (${err?.message || "network error"}).`,
        secrets
      )
    );
  }

  return deepRedactSecrets(
    {
      metadataSource: "none",
      title: "",
      channelTitle: "",
      publishedAt: null,
      durationIso: null,
      durationSec: null,
      chapters: [],
      outboundLinks: [],
      topicCategories: [],
      warnings,
    },
    secrets
  );
}

function parseRetryAfterMs(headerVal) {
  if (typeof headerVal !== "string" || !headerVal.trim()) return null;
  const s = headerVal.trim();
  if (/^\d+(?:\.\d+)?$/.test(s)) {
    return Math.round(Number(s) * 1000);
  }
  const dateMs = Date.parse(s);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - Date.now());
  }
  return null;
}

function parseGeminiJsonCandidate(data) {
  const parts = data?.candidates?.[0]?.content?.parts;
  const raw = Array.isArray(parts)
    ? parts
        .map((p) => (typeof p?.text === "string" ? p.text : ""))
        .join("")
        .trim()
    : "";
  if (!raw) {
    throw new Error("Gemini response contained empty candidate text");
  }
  const stripped = raw
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  return JSON.parse(stripped);
}

function accumulateUsage(usageTotals, usageMetadata) {
  if (!usageMetadata || typeof usageMetadata !== "object") return;
  const prompt = Number(usageMetadata.promptTokenCount);
  const candidates = Number(usageMetadata.candidatesTokenCount);
  const total = Number(usageMetadata.totalTokenCount);
  if (Number.isFinite(prompt) && prompt >= 0) usageTotals.promptTokenCount += prompt;
  if (Number.isFinite(candidates) && candidates >= 0) {
    usageTotals.candidatesTokenCount += candidates;
  }
  if (Number.isFinite(total) && total >= 0) usageTotals.totalTokenCount += total;
}

function hasDefinitiveErrorHttpStatus(err) {
  return Number.isInteger(err?.status) && err.status >= 400;
}

function isGeminiTimeoutError(err) {
  if (!err) return false;
  if (hasDefinitiveErrorHttpStatus(err)) return false;
  if (err.isTimeout === true) return true;
  if (err.name === "AbortError" || err.name === "TimeoutError") return true;
  if (err.code === "ABORT_ERR" || err.code === "ETIMEDOUT") return true;
  return (
    (err.status === 0 || err.status === undefined) &&
    /\b(?:timed?\s*out|timeout|aborted)\b/i.test(String(err.message || ""))
  );
}

function isGeminiFailClosedAuthOrInternal(err) {
  if (!err) return false;
  if (err.status === 401 || err.status === 403 || err.status === 500) {
    return true;
  }
  return (
    err.apiStatus === "UNAUTHENTICATED" ||
    err.apiStatus === "PERMISSION_DENIED" ||
    err.apiStatus === "INTERNAL"
  );
}

function isGeminiQuotaError(err) {
  if (!err) return false;
  if (hasDefinitiveErrorHttpStatus(err)) {
    return err.status === 429;
  }
  return (
    err.apiStatus === "RESOURCE_EXHAUSTED" ||
    /RESOURCE_EXHAUSTED/i.test(String(err.message || ""))
  );
}

function isGeminiUnavailableError(err) {
  if (!err) return false;
  if (hasDefinitiveErrorHttpStatus(err)) {
    return err.status === 503;
  }
  if (isGeminiFailClosedAuthOrInternal(err)) return false;
  return err.apiStatus === "UNAVAILABLE";
}

function isGeminiPass2RecoverableError(err) {
  if (!err) return false;
  if (hasDefinitiveErrorHttpStatus(err)) {
    if (err.status === 503) return true;
    if (
      err.status === 400 &&
      (err.apiStatus === null ||
        err.apiStatus === undefined ||
        err.apiStatus === "INVALID_ARGUMENT" ||
        err.apiStatus === "OUT_OF_RANGE")
    ) {
      return true;
    }
    return false;
  }
  if (isGeminiFailClosedAuthOrInternal(err)) return false;
  return isGeminiTimeoutError(err) || isGeminiUnavailableError(err);
}

async function callGeminiSingleModelWithRetry(payload, ctx, phase = "pass1") {
  const endpoint = `${ctx.geminiApiBase}/models/${encodeURIComponent(
    ctx.model
  )}:generateContent`;

  for (let attempt = 0; attempt < 2; attempt++) {
    if (ctx.attemptTotals && typeof ctx.attemptTotals[phase] === "number") {
      ctx.attemptTotals[phase] += 1;
    }
    let res = null;
    let bodyReadErr = null;
    try {
      res = await fetchTextWithDeadline(
        ctx.fetchImpl,
        endpoint,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": ctx.geminiApiKey,
          },
          body: JSON.stringify(payload),
          redirect: "error",
        },
        { timeoutMs: ctx.timeoutMs }
      );
    } catch (err) {
      const receivedStatus = Number(err?.httpStatus || 0);
      if (Number.isInteger(receivedStatus) && receivedStatus >= 400) {
        res = {
          ok: false,
          status: receivedStatus,
          headers: err.headers,
          text: "",
        };
        bodyReadErr = err;
      } else {
        const timedOut = isGeminiTimeoutError(err);
        if (timedOut && attempt === 0) {
          await ctx.sleepImpl(1000);
          continue;
        }
        const wrapped = new Error(
          redactSecrets(
            `Gemini API request failed: ${err?.message || "network error"}`,
            ctx.secrets
          )
        );
        if (timedOut) {
          wrapped.name = err?.name === "TimeoutError" ? "TimeoutError" : "AbortError";
          wrapped.isTimeout = true;
        }
        wrapped.status = 0;
        wrapped.apiStatus = null;
        throw wrapped;
      }
    }

    let data = null;
    try {
      data = res.text ? JSON.parse(res.text) : null;
    } catch {
      data = null;
    }

    if (res.ok) {
      accumulateUsage(ctx.usageTotals, data?.usageMetadata);
      return parseGeminiJsonCandidate(data);
    }

    const apiStatus = normalizeGoogleRpcStatus(data?.error?.status);
    const fallbackMsg = bodyReadErr
      ? `response body read failed (${bodyReadErr.message || "stream error"})`
      : `HTTP ${res.status}`;
    const apiMessage = redactSecrets(
      data?.error?.message || res.text || fallbackMsg,
      ctx.secrets
    );
    const retryable = res.status === 429 || res.status === 503;

    if (retryable && attempt === 0) {
      const headerFn = res.headers?.get?.bind(res.headers);
      const retryHeader = headerFn ? headerFn("retry-after") : null;
      const parsedMs = parseRetryAfterMs(retryHeader);
      if (parsedMs !== null && parsedMs > MAX_RETRY_AFTER_MS) {
        const err = new Error(
          redactSecrets(
            `Gemini API HTTP ${res.status}${
              apiStatus ? ` (${apiStatus})` : ""
            }: Retry-After ${Math.ceil(parsedMs / 1000)}s exceeds ${
              MAX_RETRY_AFTER_MS / 1000
            }s cap (${apiMessage})`,
            ctx.secrets
          )
        );
        err.status = res.status;
        err.apiStatus = apiStatus;
        throw err;
      }
      const delayMs = parsedMs !== null ? Math.max(0, parsedMs) : 1000;
      await ctx.sleepImpl(delayMs);
      continue;
    }

    const err = new Error(
      redactSecrets(
        `Gemini API HTTP ${res.status}${
          apiStatus ? ` (${apiStatus})` : ""
        }: ${apiMessage}`,
        ctx.secrets
      )
    );
    err.status = res.status;
    err.apiStatus = apiStatus;
    throw err;
  }

  throw new Error("Gemini API retry loop exhausted");
}

async function callGeminiWithRetry(payload, ctx, phase = "pass1") {
  try {
    return await callGeminiSingleModelWithRetry(payload, ctx, phase);
  } catch (err) {
    const canFallback =
      !ctx.modelPinned &&
      ctx.model === DEFAULT_GEMINI_MODEL &&
      DEFAULT_FALLBACK_GEMINI_MODEL !== ctx.model &&
      (isGeminiUnavailableError(err) || isGeminiTimeoutError(err));
    if (!canFallback) {
      throw err;
    }

    const previousModel = ctx.model;
    ctx.model = DEFAULT_FALLBACK_GEMINI_MODEL;
    const reason = isGeminiTimeoutError(err)
      ? "request timeout"
      : `HTTP ${err.status || 503}${err.apiStatus ? ` (${err.apiStatus})` : ""}`;
    if (Array.isArray(ctx.warnings)) {
      ctx.warnings.push(
        redactSecrets(
          `Default Gemini model "${previousModel}" failed during ${phase} (${reason}: ${err.message}); falling back to "${ctx.model}" for this and all remaining requests in this run.`,
          ctx.secrets
        )
      );
    }
    return await callGeminiSingleModelWithRetry(payload, ctx, phase);
  }
}

export function buildPass1Prompt(focus, chunkRange) {
  const lines = [
    "Analyze this public technical YouTube video as a global structural index.",
    "Extract ONLY information directly observed in the video audio/visuals:",
    "- executiveThesis: 1-2 sentence core technical thesis.",
    "- observedDurationSec (optional): observed total video duration in integer elapsed seconds if visible/known.",
    "- speakerClaims: timestamped concrete technical claims, benchmarks, architecture facts, code mentions, or caveats.",
    "- mentionedArtifacts: named tools, RFCs, models, repos, papers, flags, or APIs shown or spoken.",
    "- visualDenseSegments: timestamp ranges [startSec, endSec] where dense slides, architecture diagrams, terminal output, or code blocks appear and require high-resolution OCR.",
    `All timestamp fields (timestampSec, startSec, endSec, observedDurationSec) MUST be ${ELAPSED_SECONDS_DESCRIPTION}.`,
  ];
  if (chunkRange) {
    lines.push(
      `This request covers only the segment from ${chunkRange.startSec}s to ${chunkRange.endSec}s; keep all timestamps in absolute video seconds.`
    );
  }
  if (focus) {
    lines.push(`Optional user focus angle: ${focus}`);
  }
  return lines.join("\n");
}

function buildPass2Prompt(win, focus) {
  const lines = [
    `Perform high-resolution OCR and visual inspection for the YouTube video segment from ${win.startSec}s to ${win.endSec}s.`,
    `Target reason: ${win.reason}.`,
    "Transcribe all legible slide headings, diagram labels, configuration values, commands, and code snippets with exact syntax.",
  ];
  if (focus) {
    lines.push(`Optional user focus angle: ${focus}`);
  }
  return lines.join("\n");
}

function clampSegmentToDuration(startSec, endSec, durationSec) {
  let start = Math.max(0, Math.round(startSec));
  let end = Math.max(start, Math.round(endSec));
  if (Number.isFinite(durationSec) && durationSec > 0) {
    if (start >= durationSec) {
      return null;
    }
    end = Math.min(durationSec, end);
    if (end <= start) {
      end = Math.min(durationSec, start + 1);
    }
    if (end <= start) {
      return null;
    }
  }
  return { startSec: start, endSec: end };
}

/**
 * Merge nearby visualDenseSegments (gap <= 20s) + explicit `--clip` / `?t=` anchors,
 * clamp each window to [10s, 120s], prioritize explicit focal windows, and cap to maxZooms.
 */
export function planZoomWindows({
  visualDenseSegments = [],
  clip = null,
  anchorSec = null,
  durationSec = null,
  maxZooms = DEFAULT_MAX_ZOOMS,
} = {}) {
  if (!Number.isInteger(maxZooms) || maxZooms < 0 || maxZooms > MAX_ALLOWED_ZOOMS) {
    throw new Error(
      `Invalid maxZooms "${maxZooms}": expected integer between 0 and ${MAX_ALLOWED_ZOOMS}`
    );
  }
  if (maxZooms === 0) return [];

  const candidates = [];
  for (const seg of visualDenseSegments) {
    if (!seg || !Number.isFinite(seg.startSec) || !Number.isFinite(seg.endSec)) continue;
    const clamped = clampSegmentToDuration(seg.startSec, seg.endSec, durationSec);
    if (!clamped) continue;
    candidates.push({
      startSec: clamped.startSec,
      endSec: clamped.endSec,
      reason: trimNonEmpty(seg.reason) || "Dense slide/code segment",
      priority: false,
    });
  }

  if (
    anchorSec !== null &&
    Number.isFinite(anchorSec) &&
    anchorSec >= 0 &&
    !(Number.isFinite(durationSec) && durationSec > 0 && anchorSec >= durationSec)
  ) {
    const clamped = clampSegmentToDuration(
      Math.max(0, anchorSec - 30),
      anchorSec + 30,
      durationSec
    );
    if (clamped) {
      candidates.push({
        startSec: clamped.startSec,
        endSec: clamped.endSec,
        reason: `URL timestamp anchor (${formatTimestamp(anchorSec)})`,
        priority: true,
      });
    }
  }

  if (clip && Number.isFinite(clip.startSec) && Number.isFinite(clip.endSec)) {
    const clamped = clampSegmentToDuration(clip.startSec, clip.endSec, durationSec);
    if (clamped) {
      candidates.push({
        startSec: clamped.startSec,
        endSec: clamped.endSec,
        reason: `Explicit clip (${formatTimestamp(clamped.startSec)}..${formatTimestamp(
          clamped.endSec
        )})`,
        priority: true,
      });
    }
  }

  if (candidates.length === 0) return [];

  candidates.sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec);

  const merged = [];
  for (const cand of candidates) {
    const prev = merged[merged.length - 1];
    const withinGap = prev && cand.startSec - prev.endSec <= PASS2_MERGE_GAP_SEC;
    const combinedSpan = prev
      ? Math.max(prev.endSec, cand.endSec) - prev.startSec
      : 0;
    const canMergeWithPriority =
      withinGap &&
      (!(prev.priority || cand.priority) || combinedSpan <= PASS2_MAX_WINDOW_SEC);

    if (canMergeWithPriority) {
      prev.endSec = Math.max(prev.endSec, cand.endSec);
      prev.priority = prev.priority || cand.priority;
      prev.members.push(cand);
    } else {
      merged.push({
        startSec: cand.startSec,
        endSec: cand.endSec,
        priority: cand.priority,
        members: [cand],
      });
    }
  }

  const normalized = merged.map((w) => {
    let start = w.startSec;
    let end = w.endSec;
    const span = end - start;
    if (span < PASS2_MIN_WINDOW_SEC) {
      end = start + PASS2_MIN_WINDOW_SEC;
      if (Number.isFinite(durationSec) && durationSec > 0 && end > durationSec) {
        end = durationSec;
        start = Math.max(0, end - PASS2_MIN_WINDOW_SEC);
      }
    } else if (span > PASS2_MAX_WINDOW_SEC) {
      const firstPriority = w.members.find((m) => m.priority);
      if (firstPriority) {
        start = Math.min(
          firstPriority.startSec,
          Math.max(w.startSec, w.endSec - PASS2_MAX_WINDOW_SEC)
        );
        end = Math.min(w.endSec, start + PASS2_MAX_WINDOW_SEC);
      } else {
        end = start + PASS2_MAX_WINDOW_SEC;
      }
    }

    const overlappingReasons = [];
    for (const m of w.members) {
      const overlaps =
        (m.endSec > start && m.startSec < end) ||
        (m.startSec === m.endSec && m.startSec >= start && m.startSec <= end);
      if (overlaps && !overlappingReasons.includes(m.reason)) {
        overlappingReasons.push(m.reason);
      }
    }
    if (overlappingReasons.length === 0 && w.members.length > 0) {
      overlappingReasons.push(w.members[0].reason);
    }

    return {
      startSec: start,
      endSec: end,
      reason: overlappingReasons.join("; "),
      priority: w.priority,
    };
  });

  const priorityWins = normalized.filter((w) => w.priority && w.endSec > w.startSec);
  const regularWins = normalized.filter((w) => !w.priority && w.endSec > w.startSec);
  const selected = [...priorityWins, ...regularWins]
    .slice(0, maxZooms)
    .sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec)
    .map(({ startSec, endSec, reason, priority }) => ({
      startSec,
      endSec,
      reason,
      priority,
    }));

  return selected;
}

function parsePositiveInteger(raw) {
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw) && raw > 0 ? raw : null;
  }
  if (typeof raw === "string" && /^\s*\d+\s*$/.test(raw)) {
    const n = Number(raw.trim());
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  }
  return null;
}

function normalizePass1Results(chunkResults) {
  const theses = [];
  const claims = [];
  const seenClaims = new Set();
  const artifacts = [];
  const seenArtifacts = new Set();
  const denseSegments = [];
  const seenSegments = new Set();
  let observedDurationSec = null;

  for (const res of chunkResults) {
    const thesis = trimNonEmpty(res?.executiveThesis);
    if (thesis && !theses.includes(thesis)) theses.push(thesis);

    const chunkObserved = parsePositiveInteger(res?.observedDurationSec);
    if (chunkObserved !== null) {
      observedDurationSec =
        observedDurationSec === null
          ? chunkObserved
          : Math.max(observedDurationSec, chunkObserved);
    }

    if (Array.isArray(res?.speakerClaims)) {
      for (const c of res.speakerClaims) {
        const claim = trimNonEmpty(c?.claim);
        if (!claim) continue;
        const timestampSec = Math.max(0, Math.round(Number(c?.timestampSec) || 0));
        const kind = trimNonEmpty(c?.kind) || "claim";
        const key = `${timestampSec}:${kind}:${claim}`;
        if (!seenClaims.has(key)) {
          seenClaims.add(key);
          claims.push({
            timestampSec,
            timestamp: formatTimestamp(timestampSec),
            claim,
            kind,
          });
        }
      }
    }

    if (Array.isArray(res?.mentionedArtifacts)) {
      for (const a of res.mentionedArtifacts) {
        const clean = trimNonEmpty(a);
        if (clean && !seenArtifacts.has(clean)) {
          seenArtifacts.add(clean);
          artifacts.push(clean);
        }
      }
    }

    if (Array.isArray(res?.visualDenseSegments)) {
      for (const seg of res.visualDenseSegments) {
        const startSec = Math.max(0, Math.round(Number(seg?.startSec) || 0));
        const endSec = Math.max(startSec, Math.round(Number(seg?.endSec) || startSec));
        const reason = trimNonEmpty(seg?.reason) || "Dense visual content";
        const key = `${startSec}-${endSec}-${reason}`;
        if (!seenSegments.has(key)) {
          seenSegments.add(key);
          denseSegments.push({ startSec, endSec, reason });
        }
      }
    }
  }

  claims.sort((a, b) => a.timestampSec - b.timestampSec);
  denseSegments.sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec);

  return {
    executiveThesis: theses.join("\n\n"),
    observedDurationSec,
    speakerClaims: claims,
    mentionedArtifacts: artifacts,
    visualDenseSegments: denseSegments,
  };
}

/**
 * Execute the full Two-Pass Zoom-In YouTube ingestion pipeline over Gemini API native fileUri.
 */
export async function ingestYouTube(rawUrl, options = {}) {
  const env = options.env || process.env;
  const creds = resolveCredentials(options, env);

  try {
    const canonical = normalizeYouTubeUrl(rawUrl);

    const hasExplicitOptionModel =
      options.model !== undefined && options.model !== null;
    const rawRequestedModel = hasExplicitOptionModel
      ? options.model
      : trimNonEmpty(env.KB_YOUTUBE_GEMINI_MODEL) || DEFAULT_GEMINI_MODEL;
    const modelPinned = Boolean(
      trimNonEmpty(options.model) || trimNonEmpty(env.KB_YOUTUBE_GEMINI_MODEL)
    );
    const requestedModel = validateGeminiModelName(rawRequestedModel, creds.secrets);

    let cleanFocus = "";
    if (options.focus !== undefined && options.focus !== null) {
      cleanFocus = validatePublicFocusText(options.focus, creds.secrets);
    }

    let parsedClip = null;
    if (options.clip !== undefined && options.clip !== null && options.clip !== "") {
      parsedClip = parseClipRange(String(options.clip));
    }

    const rawMaxZooms =
      options.maxZooms !== undefined && options.maxZooms !== null
        ? options.maxZooms
        : DEFAULT_MAX_ZOOMS;
    const maxZooms = Number(rawMaxZooms);
    if (!Number.isInteger(maxZooms) || maxZooms < 0 || maxZooms > MAX_ALLOWED_ZOOMS) {
      throw new Error(
        `Invalid maxZooms "${rawMaxZooms}": expected integer between 0 and ${MAX_ALLOWED_ZOOMS}`
      );
    }

    if (!creds.geminiApiKey) {
      throw new Error(
        "Missing Gemini API key: set GEMINI_API_KEY / GOOGLE_API_KEY or configure `pi auth login google --api-key`."
      );
    }

    const fetchImpl = options.fetchImpl || globalThis.fetch;
    if (typeof fetchImpl !== "function") {
      throw new Error("Global fetch is unavailable");
    }
    const sleepImpl = options.sleepImpl || defaultSleep;
    const geminiApiBase = (
      options.geminiApiBase || DEFAULT_GEMINI_API_BASE
    ).replace(/\/+$/, "");

    // Pass 0: Zero-scrape metadata + local KB dedupe
    const metadata = await fetchVideoMetadata(canonical, {
      ...options,
      youtubeApiKey: creds.youtubeApiKey,
      secrets: creds.secrets,
      fetchImpl,
    });
    const warnings = [...metadata.warnings];
    if (!Number.isFinite(metadata.durationSec)) {
      warnings.push(
        "Video duration is unavailable (oEmbed fallback does not provide durationSec); automatic > 120m Pass 1 chunking cannot be pre-planned, so Pass 1 sends one unchunked request over the full video (--clip only affects Pass 2 high-res OCR zoom windows, not Pass 1). Enable YouTube Data API v3 on your Google Cloud project or set YOUTUBE_API_KEY to restore duration detection, > 120m Pass 1 chunking, chapters, and description links."
      );
    }
    const resolvedKbRoot = options.kbRoot || env.KB_ROOT || "";
    const relatedKbMatches = findRelatedKbMatches(
      resolvedKbRoot,
      metadata.title,
      cleanFocus
    );

    const usageTotals = {
      promptTokenCount: 0,
      candidatesTokenCount: 0,
      totalTokenCount: 0,
    };
    const attemptTotals = { pass1: 0, pass2: 0 };
    const geminiCtx = {
      fetchImpl,
      sleepImpl,
      geminiApiBase,
      geminiApiKey: creds.geminiApiKey,
      model: requestedModel,
      modelPinned,
      warnings,
      secrets: creds.secrets,
      usageTotals,
      attemptTotals,
      timeoutMs:
        Number(options.geminiTimeoutMs ?? options.timeoutMs) ||
        DEFAULT_GEMINI_TIMEOUT_MS,
    };

    // Pass 1: Low-res 0.5fps global structural index (auto-chunked > 120m)
    const durationSec = metadata.durationSec;
    const pass1Chunks = [];
    if (Number.isFinite(durationSec) && durationSec > PASS1_CHUNK_THRESHOLD_SEC) {
      for (let start = 0; start < durationSec; start += PASS1_CHUNK_WINDOW_SEC) {
        const end = Math.min(durationSec, start + PASS1_CHUNK_WINDOW_SEC);
        pass1Chunks.push({ startSec: start, endSec: end });
      }
    } else {
      pass1Chunks.push(null);
    }

    const pass1Raw = [];
    let pass1Requests = 0;
    for (const chunkRange of pass1Chunks) {
      const videoMetadata = chunkRange
        ? {
            fps: 0.5,
            startOffset: `${chunkRange.startSec}s`,
            endOffset: `${chunkRange.endSec}s`,
          }
        : { fps: 0.5 };
      const payload = {
        contents: [
          {
            role: "user",
            parts: [
              {
                fileData: {
                  mimeType: "video/*",
                  fileUri: canonical.canonicalUrl,
                },
                videoMetadata,
              },
              { text: buildPass1Prompt(cleanFocus, chunkRange) },
            ],
          },
        ],
        generationConfig: {
          mediaResolution: "MEDIA_RESOLUTION_LOW",
          responseMimeType: "application/json",
          responseSchema: PASS1_RESPONSE_SCHEMA,
        },
      };
      pass1Requests += 1;
      const chunkRes = await callGeminiWithRetry(payload, geminiCtx, "pass1");
      pass1Raw.push(chunkRes);
    }

    const pass1Normalized = normalizePass1Results(pass1Raw);
    const effectiveDurationSec =
      metadata.durationSec ?? pass1Normalized.observedDurationSec;

    // Pass 2: Sequential high-res 1.0fps slide/code OCR Zoom-In
    const plannedWindows = planZoomWindows({
      visualDenseSegments: pass1Normalized.visualDenseSegments,
      clip: parsedClip,
      anchorSec: canonical.anchorSec,
      durationSec: effectiveDurationSec,
      maxZooms,
    });

    const zoomSlices = [];
    let pass2Requests = 0;
    let zoomStatus = maxZooms === 0 || plannedWindows.length === 0 ? "skipped" : "complete";

    for (const win of plannedWindows) {
      const payload = {
        contents: [
          {
            role: "user",
            parts: [
              {
                fileData: {
                  mimeType: "video/*",
                  fileUri: canonical.canonicalUrl,
                },
                videoMetadata: {
                  startOffset: `${win.startSec}s`,
                  endOffset: `${win.endSec}s`,
                  fps: 1.0,
                },
              },
              { text: buildPass2Prompt(win, cleanFocus) },
            ],
          },
        ],
        generationConfig: {
          mediaResolution: "MEDIA_RESOLUTION_HIGH",
          responseMimeType: "application/json",
          responseSchema: PASS2_RESPONSE_SCHEMA,
        },
      };

      pass2Requests += 1;
      try {
        const res = await callGeminiWithRetry(payload, geminiCtx, "pass2");
        const slidesAndCode = Array.isArray(res?.slidesAndCode)
          ? res.slidesAndCode.map((item) => {
              const ts = Math.max(0, Math.round(Number(item?.timestampSec) || win.startSec));
              return {
                timestampSec: ts,
                timestamp: formatTimestamp(ts),
                title: trimNonEmpty(item?.title),
                ocrText: trimNonEmpty(item?.ocrText),
                codeSnippet: trimNonEmpty(item?.codeSnippet),
                visualTakeaway: trimNonEmpty(item?.visualTakeaway),
              };
            })
          : [];
        zoomSlices.push({
          startSec: win.startSec,
          endSec: win.endSec,
          startTimestamp: formatTimestamp(win.startSec),
          endTimestamp: formatTimestamp(win.endSec),
          reason: win.reason,
          summary: trimNonEmpty(res?.summary),
          slidesAndCode,
        });
      } catch (err) {
        if (isGeminiQuotaError(err)) {
          zoomStatus = "partial_quota_limited";
          warnings.push(
            redactSecrets(
              `Pass 2 zoom paused at ${win.startSec}s..${win.endSec}s due to quota limit (${err.message}); preserving Pass 0, Pass 1, and ${zoomSlices.length} completed zoom slice(s).`,
              creds.secrets
            )
          );
          break;
        }
        if (isGeminiPass2RecoverableError(err)) {
          if (zoomStatus !== "partial_quota_limited") {
            zoomStatus = "partial_degraded";
          }
          warnings.push(
            redactSecrets(
              `Pass 2 zoom slice ${win.startSec}s..${win.endSec}s skipped due to recoverable error (${err.message}); continuing remaining slices.`,
              creds.secrets
            )
          );
          continue;
        }
        throw err;
      }
    }

    return deepRedactSecrets(
      {
        videoId: canonical.videoId,
        canonicalUrl: canonical.canonicalUrl,
        anchorSec: canonical.anchorSec,
        requestedModel,
        model: geminiCtx.model,
        focus: cleanFocus || null,
        metadata: {
          source: metadata.metadataSource,
          title: metadata.title,
          channelTitle: metadata.channelTitle,
          publishedAt: metadata.publishedAt,
          durationIso: metadata.durationIso,
          durationSec: metadata.durationSec,
          chapters: metadata.chapters,
          outboundLinks: metadata.outboundLinks,
          topicCategories: metadata.topicCategories,
        },
        relatedKbMatches,
        pass1: {
          chunks: pass1Chunks.length,
          ...pass1Normalized,
        },
        pass2: {
          zoomStatus,
          maxZooms,
          plannedWindows,
          zoomSlices,
        },
        usageMetadata: {
          ...usageTotals,
          requests: {
            pass1: pass1Requests,
            pass2: pass2Requests,
            total: pass1Requests + pass2Requests,
          },
          httpAttempts: {
            pass1: attemptTotals.pass1,
            pass2: attemptTotals.pass2,
            total: attemptTotals.pass1 + attemptTotals.pass2,
          },
        },
        warnings,
      },
      creds.secrets
    );
  } catch (err) {
    const safeErr = new Error(
      redactSecrets(err?.message || "YouTube ingestion failed", creds.secrets)
    );
    if (err && Number.isInteger(err.status)) safeErr.status = err.status;
    safeErr.apiStatus = normalizeGoogleRpcStatus(err?.apiStatus);
    throw safeErr;
  }
}

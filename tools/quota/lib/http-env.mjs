// Zero-TOCTOU $QUOTA_STATE/http.env (0600) loader, strict pure-JS dotenv parser,
// host allowlist validation, and atomic persistence helpers.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { assertSafeRegularPath, ensureSafeStateDir } from "./store.mjs";

export const HTTP_ENV_FILENAME = "http.env";
export const MAX_HTTP_ENV_BYTES = 16 * 1024; // 16 KiB
export const ALLOWED_HTTP_ENV_KEYS = Object.freeze([
  "QUOTA_HTTP_TOKEN",
  "QUOTA_ALLOWED_HOSTS",
]);

const ALLOWED_HTTP_ENV_KEY_SET = new Set(ALLOWED_HTTP_ENV_KEYS);

function usageError(message) {
  const err = new Error(message);
  err.isUsageError = true;
  return err;
}

/**
 * Parse a Host header or QUOTA_ALLOWED_HOSTS entry into normalized { hostname, port, raw }.
 */
export function parseHostHeaderValue(rawHost) {
  if (typeof rawHost !== "string") return null;
  const trimmed = rawHost.trim();
  if (!trimmed || /[\s/@?#\x00-\x1f\x7f]/.test(trimmed)) return null;

  let hostname;
  let portStr = null;
  if (trimmed.startsWith("[")) {
    const m = trimmed.match(/^\[([0-9A-Fa-f:]+)\](?::(\d{1,5}))?$/);
    if (!m) return null;
    hostname = m[1].toLowerCase();
    portStr = m[2] || null;
  } else {
    const m = trimmed.match(/^([A-Za-z0-9.-]+)(?::(\d{1,5}))?$/);
    if (!m) return null;
    hostname = m[1].toLowerCase();
    portStr = m[2] || null;
  }

  let port = null;
  if (portStr !== null) {
    port = Number(portStr);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  }
  return { hostname, port, raw: trimmed.toLowerCase() };
}

/**
 * Parse a comma-separated host string or array into normalized host descriptors.
 */
export function normalizeAllowedHosts(rawAllowed) {
  const list = Array.isArray(rawAllowed)
    ? rawAllowed
    : typeof rawAllowed === "string"
      ? rawAllowed
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : [];
  const out = [];
  for (const entry of list) {
    const parsed = parseHostHeaderValue(entry);
    if (parsed) out.push(parsed);
  }
  return out;
}

/**
 * Validate non-empty QUOTA_ALLOWED_HOSTS config for persistence, rejecting
 * control characters, empty lists, or malformed entries without echoing raw input.
 */
export function validateAllowedHostsConfig(rawAllowedHosts) {
  if (
    typeof rawAllowedHosts !== "string" ||
    /[\x00-\x1f\x7f]/.test(rawAllowedHosts)
  ) {
    throw usageError("QUOTA_ALLOWED_HOSTS must not contain control characters");
  }
  const segments = rawAllowedHosts
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (segments.length === 0) {
    throw usageError("QUOTA_ALLOWED_HOSTS must contain at least one valid host entry");
  }
  const seen = new Set();
  const entries = [];
  for (const seg of segments) {
    const parsed = parseHostHeaderValue(seg);
    if (!parsed) {
      throw usageError("QUOTA_ALLOWED_HOSTS contains an invalid host entry");
    }
    if (!seen.has(parsed.raw)) {
      seen.add(parsed.raw);
      entries.push(parsed);
    }
  }
  return {
    entries,
    canonical: entries.map((e) => e.raw).join(","),
  };
}

/**
 * Pure-JS strict dotenv parser for $QUOTA_STATE/http.env.
 * Never echoes secret values or raw line contents in thrown errors.
 */
export function parseHttpEnvText(rawText) {
  if (typeof rawText !== "string") {
    throw usageError("Invalid http.env content");
  }
  const text = rawText.startsWith("\uFEFF") ? rawText.slice(1) : rawText;
  const lines = text.split(/\r?\n/);
  const values = {};

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const line = lines[i];

    // Reject non-tab control characters (including bare CR, NUL, DEL) before comment skipping.
    if (/[\x00-\x08\x0b-\x1f\x7f]/.test(line)) {
      throw usageError(
        `Invalid http.env line ${lineNo}: control characters are not allowed`
      );
    }

    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }

    const assignment = trimmed.replace(/^export[ \t]+/, "");
    const eqIdx = assignment.indexOf("=");
    if (eqIdx <= 0) {
      throw usageError(
        `Invalid http.env line ${lineNo}: expected KEY=VALUE assignment`
      );
    }

    const key = assignment.slice(0, eqIdx).trim();
    if (
      !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) ||
      !ALLOWED_HTTP_ENV_KEY_SET.has(key)
    ) {
      throw usageError(
        `Invalid http.env line ${lineNo}: unsupported key (allowed: ${ALLOWED_HTTP_ENV_KEYS.join(", ")})`
      );
    }

    const rawRest = assignment.slice(eqIdx + 1);
    const rhs = rawRest.trimStart();
    let val;

    if (rhs.startsWith("'")) {
      const closeIdx = rhs.indexOf("'", 1);
      if (closeIdx === -1) {
        throw usageError(
          `Invalid http.env line ${lineNo}: unclosed single quote`
        );
      }
      val = rhs.slice(1, closeIdx);
      const trailing = rhs.slice(closeIdx + 1);
      if (!/^(?:[ \t]+#.*|[ \t]*)$/.test(trailing)) {
        throw usageError(
          `Invalid http.env line ${lineNo}: unexpected trailing content after closing quote`
        );
      }
      if (/[\x00-\x1f\x7f]/.test(val)) {
        throw usageError(
          `Invalid http.env line ${lineNo}: control characters are not allowed in value`
        );
      }
    } else if (rhs.startsWith('"')) {
      let acc = "";
      let closed = false;
      let closeIdx = -1;
      for (let j = 1; j < rhs.length; j++) {
        const ch = rhs[j];
        if (ch === '"') {
          closed = true;
          closeIdx = j;
          break;
        }
        if (ch === "\\") {
          if (j + 1 >= rhs.length) {
            throw usageError(
              `Invalid http.env line ${lineNo}: unclosed double quote`
            );
          }
          const next = rhs[j + 1];
          if (next === "\\" || next === '"' || next === "$") {
            acc += next;
            j++;
            continue;
          }
          throw usageError(
            `Invalid http.env line ${lineNo}: unsupported escape sequence in double-quoted value`
          );
        }
        acc += ch;
      }
      if (!closed) {
        throw usageError(
          `Invalid http.env line ${lineNo}: unclosed double quote`
        );
      }
      const trailing = rhs.slice(closeIdx + 1);
      if (!/^(?:[ \t]+#.*|[ \t]*)$/.test(trailing)) {
        throw usageError(
          `Invalid http.env line ${lineNo}: unexpected trailing content after closing quote`
        );
      }
      if (/[\x00-\x1f\x7f]/.test(acc)) {
        throw usageError(
          `Invalid http.env line ${lineNo}: control characters are not allowed in value`
        );
      }
      val = acc;
    } else {
      val = rawRest.replace(/[ \t]+#.*$/, "").trim();
      if (/[\x00-\x1f\x7f]/.test(val)) {
        throw usageError(
          `Invalid http.env line ${lineNo}: control characters are not allowed in value`
        );
      }
    }

    values[key] = val;
  }

  return values;
}

function escapeDoubleQuotedValue(value) {
  return String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/**
 * Format allowlisted HTTP auth/host settings for 0600 $QUOTA_STATE/http.env persistence.
 */
export function formatHttpEnvText({
  QUOTA_HTTP_TOKEN = "",
  QUOTA_ALLOWED_HOSTS = "",
} = {}) {
  const lines = [
    "# Managed by `quota setup` (mode 0600); auto-loaded by `quota serve` and claude-statusline-hook.sh.",
    '# Remove persisted Tailnet/auth config: rm -f "${QUOTA_STATE:-$HOME/.config/quota}/http.env" && proj web restart quota-mcp',
  ];
  if (typeof QUOTA_HTTP_TOKEN === "string" && QUOTA_HTTP_TOKEN !== "") {
    lines.push(`QUOTA_HTTP_TOKEN="${escapeDoubleQuotedValue(QUOTA_HTTP_TOKEN)}"`);
  }
  if (typeof QUOTA_ALLOWED_HOSTS === "string" && QUOTA_ALLOWED_HOSTS !== "") {
    lines.push(
      `QUOTA_ALLOWED_HOSTS="${escapeDoubleQuotedValue(QUOTA_ALLOWED_HOSTS)}"`
    );
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Strictly read and validate ${stateDir}/http.env using zero-TOCTOU fd checks.
 * Strictly read-only on disk; returns { exists: false, path, values: {} } on ENOENT.
 */
export function loadHttpEnvFileWithMeta(stateDir) {
  const dir = path.resolve(stateDir);
  const filePath = path.join(dir, HTTP_ENV_FILENAME);

  try {
    const dirSt = fs.lstatSync(dir);
    if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
      throw usageError("Refusing unsafe or symlinked QUOTA_STATE directory");
    }
  } catch (err) {
    if (err?.code === "ENOENT") {
      return { exists: false, path: filePath, values: {} };
    }
    throw err;
  }

  const openFlags =
    fs.constants.O_RDONLY |
    (fs.constants.O_NOFOLLOW ?? 0) |
    (fs.constants.O_NONBLOCK ?? 0);

  let fd;
  try {
    fd = fs.openSync(filePath, openFlags);
  } catch (err) {
    if (err?.code === "ENOENT") {
      return { exists: false, path: filePath, values: {} };
    }
    if (err?.code === "ELOOP" || err?.code === "EMLINK") {
      throw usageError("Refusing symlinked http.env");
    }
    if (err?.code === "ENXIO" || err?.code === "EISDIR") {
      throw usageError("Refusing unsafe http.env: must be a regular file");
    }
    throw usageError(
      `Refusing unsafe or unreadable http.env (${err?.code || "error"})`
    );
  }

  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      throw usageError("Refusing unsafe http.env: must be a regular file");
    }
    if (st.size > MAX_HTTP_ENV_BYTES) {
      throw usageError(`Refusing http.env exceeding ${MAX_HTTP_ENV_BYTES} bytes`);
    }
    if (process.platform !== "win32") {
      if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
        throw usageError("Refusing http.env not owned by current user");
      }
      if ((st.mode & 0o077) !== 0) {
        throw usageError(
          "Refusing http.env with group/world permissions; require mode 0600 or 0400"
        );
      }
    }

    const chunks = [];
    let totalBytes = 0;
    const buf = Buffer.allocUnsafe(4096);
    while (true) {
      const remaining = MAX_HTTP_ENV_BYTES + 1 - totalBytes;
      if (remaining <= 0) {
        throw usageError(`Refusing http.env exceeding ${MAX_HTTP_ENV_BYTES} bytes`);
      }
      const n = fs.readSync(fd, buf, 0, Math.min(buf.length, remaining), null);
      if (n <= 0) break;
      totalBytes += n;
      if (totalBytes > MAX_HTTP_ENV_BYTES) {
        throw usageError(`Refusing http.env exceeding ${MAX_HTTP_ENV_BYTES} bytes`);
      }
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    const rawText = Buffer.concat(chunks, totalBytes).toString("utf8");
    const values = parseHttpEnvText(rawText);
    return { exists: true, path: filePath, values };
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // Ignore close error on cleanup path.
    }
  }
}

/**
 * Load parsed key/value pairs from ${stateDir}/http.env, returning {} when absent.
 */
export function loadHttpEnvFile(stateDir) {
  return loadHttpEnvFileWithMeta(stateDir).values;
}

/**
 * Atomically persist ${stateDir}/http.env with strict 0600 permissions.
 */
export function persistHttpEnvFile(stateDir, values) {
  const dir = ensureSafeStateDir(stateDir);
  const filePath = path.join(dir, HTTP_ENV_FILENAME);
  assertSafeRegularPath(filePath, HTTP_ENV_FILENAME);

  const content = formatHttpEnvText(values);
  const tmpPath = path.join(
    dir,
    `.${HTTP_ENV_FILENAME}.tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}`
  );
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW ?? 0);

  let fd = null;
  try {
    fd = fs.openSync(tmpPath, flags, 0o600);
    fs.writeFileSync(fd, content, "utf8");
    fs.fchmodSync(fd, 0o600);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error on cleanup path.
      }
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore temp file cleanup error.
    }
    throw err;
  }

  return filePath;
}

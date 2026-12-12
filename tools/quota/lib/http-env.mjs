// Zero-TOCTOU $QUOTA_STATE/http.env (0600) loader, strict pure-JS dotenv parser,
// host allowlist validation, and atomic persistence helpers.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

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
  // oxlint-disable-next-line no-control-regex -- intentional ASCII control-char rejection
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
    // oxlint-disable-next-line no-control-regex -- intentional ASCII control-char rejection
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
    // oxlint-disable-next-line no-control-regex -- intentional ASCII control-char rejection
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
      // oxlint-disable-next-line no-control-regex -- intentional ASCII control-char rejection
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
      // oxlint-disable-next-line no-control-regex -- intentional ASCII control-char rejection
      if (/[\x00-\x1f\x7f]/.test(acc)) {
        throw usageError(
          `Invalid http.env line ${lineNo}: control characters are not allowed in value`
        );
      }
      val = acc;
    } else {
      val = rawRest.replace(/[ \t]+#.*$/, "").trim();
      // oxlint-disable-next-line no-control-regex -- intentional ASCII control-char rejection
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

const MAX_ANCESTOR_SYMLINK_DEPTH = 8;

function currentUidOrNull() {
  return typeof process.getuid === "function" ? process.getuid() : null;
}

function verifyAncestorDirStat(st, myUid) {
  if (!st.isDirectory()) {
    throw usageError("Refusing QUOTA_STATE with non-directory ancestor");
  }
  if (process.platform !== "win32") {
    if (myUid !== null && st.uid !== 0 && st.uid !== myUid) {
      throw usageError("Refusing QUOTA_STATE with untrusted ancestor directory owner");
    }
    if ((st.mode & 0o022) !== 0 && (st.mode & 0o1000) === 0) {
      throw usageError(
        "Refusing QUOTA_STATE with group/world-writable ancestor directory"
      );
    }
  }
}

function verifyLeafDirStat(st, myUid) {
  if (!st.isDirectory()) {
    throw usageError("Refusing unsafe QUOTA_STATE directory: not a directory");
  }
  if (process.platform !== "win32") {
    if (myUid !== null && st.uid !== myUid) {
      throw usageError("Refusing QUOTA_STATE directory not owned by current user");
    }
    if ((st.mode & 0o022) !== 0) {
      throw usageError(
        "Refusing QUOTA_STATE directory with group/world-writable permissions"
      );
    }
  }
}

function isTrustedOsAncestorSymlink(st, parentSt) {
  return (
    process.platform !== "win32" &&
    st.uid === 0 &&
    parentSt.uid === 0 &&
    (parentSt.mode & 0o022) === 0
  );
}

function verifyAncestorChain(
  ancestorDir,
  { allowMissingTail = false, depth = 0 } = {}
) {
  if (process.platform === "win32") {
    return { missing: false, canonicalAncestor: ancestorDir };
  }
  if (depth > MAX_ANCESTOR_SYMLINK_DEPTH) {
    throw usageError(
      "Refusing QUOTA_STATE path: too many symbolic links in ancestor path"
    );
  }
  const myUid = currentUidOrNull();
  const rootDir = path.parse(ancestorDir).root || "/";
  let parentSt;
  try {
    parentSt = fs.lstatSync(rootDir);
  } catch (err) {
    throw usageError(
      `Refusing unreadable QUOTA_STATE root directory (${err?.code || "error"})`
    );
  }
  if (parentSt.isSymbolicLink()) {
    throw usageError("Refusing symlinked root directory in QUOTA_STATE path");
  }
  verifyAncestorDirStat(parentSt, myUid);

  const rel = path.relative(rootDir, ancestorDir);
  const parts = rel ? rel.split(path.sep).filter(Boolean) : [];
  let cur = rootDir;

  for (const seg of parts) {
    cur = path.join(cur, seg);
    let st;
    try {
      st = fs.lstatSync(cur);
    } catch (err) {
      if (err?.code === "ENOENT" && allowMissingTail) {
        return {
          missing: true,
          missingAt: cur,
          canonicalExisting: path.dirname(cur),
        };
      }
      if (err?.code === "ENOENT") {
        throw usageError("Refusing missing QUOTA_STATE ancestor directory");
      }
      throw usageError(
        `Refusing unreadable QUOTA_STATE ancestor directory (${err?.code || "error"})`
      );
    }

    if (st.isSymbolicLink()) {
      if (!isTrustedOsAncestorSymlink(st, parentSt)) {
        throw usageError("Refusing untrusted symlink in QUOTA_STATE path");
      }
      const linkTarget = fs.readlinkSync(cur);
      const resolvedLink = path.resolve(path.dirname(cur), linkTarget);
      const sub = verifyAncestorChain(resolvedLink, {
        allowMissingTail: false,
        depth: depth + 1,
      });
      cur = sub.canonicalAncestor;
      parentSt = fs.lstatSync(cur);
      verifyAncestorDirStat(parentSt, myUid);
      continue;
    }

    verifyAncestorDirStat(st, myUid);
    parentSt = st;
  }

  return { missing: false, canonicalAncestor: cur };
}

function createMissingDirComponents(resolvedDir) {
  const rootDir = path.parse(resolvedDir).root || "/";
  if (resolvedDir === rootDir) {
    throw usageError("Refusing root directory as QUOTA_STATE");
  }
  if (process.platform === "win32") {
    fs.mkdirSync(resolvedDir, { recursive: true, mode: 0o700 });
    return;
  }

  const myUid = currentUidOrNull();
  let parentSt;
  try {
    parentSt = fs.lstatSync(rootDir);
  } catch (err) {
    throw usageError(
      `Refusing unreadable QUOTA_STATE root directory (${err?.code || "error"})`
    );
  }
  if (parentSt.isSymbolicLink()) {
    throw usageError("Refusing symlinked root directory in QUOTA_STATE path");
  }
  verifyAncestorDirStat(parentSt, myUid);

  const rel = path.relative(rootDir, resolvedDir);
  const parts = rel ? rel.split(path.sep).filter(Boolean) : [];
  let cur = rootDir;

  for (let i = 0; i < parts.length; i++) {
    const isLeaf = i === parts.length - 1;
    cur = path.join(cur, parts[i]);
    let st = null;
    try {
      st = fs.lstatSync(cur);
    } catch (err) {
      if (err?.code !== "ENOENT") {
        throw usageError(
          `Refusing unreadable QUOTA_STATE path component (${err?.code || "error"})`
        );
      }
    }

    if (st === null) {
      try {
        fs.mkdirSync(cur, { mode: 0o700 });
      } catch (err) {
        if (err?.code !== "EEXIST") {
          throw err;
        }
      }
      st = fs.lstatSync(cur);
      if (st.isSymbolicLink()) {
        throw usageError(
          isLeaf
            ? "Refusing symlinked QUOTA_STATE directory"
            : "Refusing untrusted symlink in QUOTA_STATE path"
        );
      }
      if (isLeaf) {
        verifyLeafDirStat(st, myUid);
      } else {
        verifyAncestorDirStat(st, myUid);
      }
      parentSt = st;
      continue;
    }

    if (st.isSymbolicLink()) {
      if (isLeaf) {
        throw usageError("Refusing symlinked QUOTA_STATE directory");
      }
      if (!isTrustedOsAncestorSymlink(st, parentSt)) {
        throw usageError("Refusing untrusted symlink in QUOTA_STATE path");
      }
      const linkTarget = fs.readlinkSync(cur);
      const resolvedLink = path.resolve(path.dirname(cur), linkTarget);
      const sub = verifyAncestorChain(resolvedLink, { allowMissingTail: false });
      cur = sub.canonicalAncestor;
      parentSt = fs.lstatSync(cur);
      verifyAncestorDirStat(parentSt, myUid);
      continue;
    }

    if (isLeaf) {
      verifyLeafDirStat(st, myUid);
    } else {
      verifyAncestorDirStat(st, myUid);
    }
    parentSt = st;
  }
}

function resolveDirAnchor(dirFd, dirSt, fallbackDir) {
  if (process.platform === "linux") {
    const procDir = `/proc/self/fd/${dirFd}`;
    let procSt;
    try {
      procSt = fs.statSync(procDir);
    } catch (err) {
      if (err?.code === "ENOENT" && !fs.existsSync("/proc/self/fd")) {
        return fallbackDir;
      }
      throw usageError(
        "Refusing QUOTA_STATE directory: /proc/self/fd anchor verification failed"
      );
    }
    if (
      !procSt.isDirectory() ||
      procSt.dev !== dirSt.dev ||
      procSt.ino !== dirSt.ino
    ) {
      throw usageError(
        "Refusing QUOTA_STATE directory: /proc/self/fd anchor verification failed"
      );
    }
    return procDir;
  }
  return fallbackDir;
}

function openVerifiedStateDir(
  stateDir,
  { allowMissing = false, createIfMissing = false, tightenMode = false } = {}
) {
  const resolvedDir = path.resolve(stateDir);
  const rootDir = path.parse(resolvedDir).root || "/";
  if (resolvedDir === rootDir) {
    throw usageError("Refusing root directory as QUOTA_STATE");
  }

  if (createIfMissing) {
    createMissingDirComponents(resolvedDir);
  }

  const anc = verifyAncestorChain(path.dirname(resolvedDir), {
    allowMissingTail: allowMissing,
  });
  if (anc.missing) {
    return null;
  }

  const leafPath = path.join(anc.canonicalAncestor, path.basename(resolvedDir));
  const dirOpenFlags =
    fs.constants.O_RDONLY |
    (fs.constants.O_DIRECTORY ?? 0) |
    (fs.constants.O_NOFOLLOW ?? 0);

  let dirFd;
  try {
    dirFd = fs.openSync(leafPath, dirOpenFlags);
  } catch (err) {
    if (err?.code === "ENOENT" && allowMissing) {
      return null;
    }
    if (err?.code === "ELOOP" || err?.code === "EMLINK") {
      throw usageError("Refusing symlinked QUOTA_STATE directory");
    }
    if (err?.code === "ENOTDIR") {
      try {
        if (fs.lstatSync(leafPath).isSymbolicLink()) {
          throw usageError("Refusing symlinked QUOTA_STATE directory");
        }
      } catch (lstatErr) {
        if (lstatErr?.isUsageError) throw lstatErr;
      }
      throw usageError("Refusing unsafe QUOTA_STATE directory: not a directory");
    }
    throw usageError(
      `Refusing unsafe or unreadable QUOTA_STATE directory (${err?.code || "error"})`
    );
  }

  try {
    const dirSt = fs.fstatSync(dirFd);
    verifyLeafDirStat(dirSt, currentUidOrNull());
    if (
      tightenMode &&
      process.platform !== "win32" &&
      (dirSt.mode & 0o077) !== 0
    ) {
      fs.fchmodSync(dirFd, 0o700);
    }
    const anchorDir = resolveDirAnchor(dirFd, dirSt, leafPath);
    return { dirFd, dirSt, resolvedDir, leafPath, anchorDir };
  } catch (err) {
    try {
      fs.closeSync(dirFd);
    } catch {
      // Ignore close error on cleanup path.
    }
    throw err;
  }
}

/**
 * Verify ancestor chain + leaf state directory safely (no symlinked/group-or-world-writable
 * state dir, tightening safe 0755 -> 0700 via dirFd) before opening SQLite or config files.
 */
export function ensureVerifiedStateDir(stateDir, { tightenMode = true } = {}) {
  const dirHandle = openVerifiedStateDir(stateDir, {
    createIfMissing: true,
    tightenMode,
  });
  try {
    return dirHandle.resolvedDir;
  } finally {
    try {
      fs.closeSync(dirHandle.dirFd);
    } catch {
      // Ignore close error on cleanup path.
    }
  }
}

/**
 * Strictly read and validate ${stateDir}/http.env using dirFd-anchored, zero-TOCTOU checks.
 * Strictly read-only on disk; returns { exists: false, path, values: {} } on ENOENT.
 */
export function loadHttpEnvFileWithMeta(stateDir) {
  const resolvedDir = path.resolve(stateDir);
  const filePath = path.join(resolvedDir, HTTP_ENV_FILENAME);

  const dirHandle = openVerifiedStateDir(resolvedDir, { allowMissing: true });
  if (!dirHandle) {
    return { exists: false, path: filePath, values: {} };
  }

  try {
    const anchoredPath = `${dirHandle.anchorDir}/${HTTP_ENV_FILENAME}`;
    const openFlags =
      fs.constants.O_RDONLY |
      (fs.constants.O_NOFOLLOW ?? 0) |
      (fs.constants.O_NONBLOCK ?? 0);

    let fd;
    try {
      fd = fs.openSync(anchoredPath, openFlags);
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
          throw usageError(
            `Refusing http.env exceeding ${MAX_HTTP_ENV_BYTES} bytes`
          );
        }
        const n = fs.readSync(fd, buf, 0, Math.min(buf.length, remaining), null);
        if (n <= 0) break;
        totalBytes += n;
        if (totalBytes > MAX_HTTP_ENV_BYTES) {
          throw usageError(
            `Refusing http.env exceeding ${MAX_HTTP_ENV_BYTES} bytes`
          );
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
  } finally {
    try {
      fs.closeSync(dirHandle.dirFd);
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
 * Serialize allowlisted HTTP auth/host settings and enforce the 16 KiB size cap
 * before touching disk or recording reload state.
 */
export function serializeValidatedHttpEnv(values) {
  const content = formatHttpEnvText(values);
  if (Buffer.byteLength(content, "utf8") > MAX_HTTP_ENV_BYTES) {
    throw usageError(
      `Refusing to persist http.env exceeding ${MAX_HTTP_ENV_BYTES} bytes`
    );
  }
  return content;
}

/**
 * Validate serialized size <= 16 KiB and atomically persist ${stateDir}/http.env
 * anchored to the verified state directory descriptor with strict 0600 permissions.
 */
export function persistHttpEnvFile(stateDir, values) {
  const content = serializeValidatedHttpEnv(values);

  const dirHandle = openVerifiedStateDir(stateDir, {
    createIfMissing: true,
    tightenMode: true,
  });

  try {
    const anchoredTarget = `${dirHandle.anchorDir}/${HTTP_ENV_FILENAME}`;
    try {
      const targetSt = fs.lstatSync(anchoredTarget);
      if (targetSt.isSymbolicLink() || !targetSt.isFile()) {
        throw usageError("Refusing unsafe or symlinked http.env");
      }
    } catch (err) {
      if (err?.code !== "ENOENT") {
        throw err;
      }
    }

    const tmpName = `.${HTTP_ENV_FILENAME}.tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}`;
    const anchoredTmp = `${dirHandle.anchorDir}/${tmpName}`;
    const flags =
      fs.constants.O_WRONLY |
      fs.constants.O_CREAT |
      fs.constants.O_EXCL |
      (fs.constants.O_NOFOLLOW ?? 0);

    let fd = null;
    try {
      fd = fs.openSync(anchoredTmp, flags, 0o600);
      fs.writeFileSync(fd, content, "utf8");
      fs.fchmodSync(fd, 0o600);
      fs.closeSync(fd);
      fd = null;
      fs.renameSync(anchoredTmp, anchoredTarget);
    } catch (err) {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // Ignore close error on cleanup path.
        }
      }
      try {
        fs.unlinkSync(anchoredTmp);
      } catch {
        // Ignore temp file cleanup error.
      }
      throw err;
    }

    return path.join(dirHandle.resolvedDir, HTTP_ENV_FILENAME);
  } finally {
    try {
      fs.closeSync(dirHandle.dirFd);
    } catch {
      // Ignore close error on cleanup path.
    }
  }
}

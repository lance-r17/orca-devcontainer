// Zero-TOCTOU $KB_STATE/http.env (0600) loader, strict pure-JS dotenv parser,
// vault-containment fence, write-ahead reload marker, and atomic persistence helpers.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const HTTP_ENV_FILENAME = "http.env";
export const RELOAD_PENDING_FILENAME = ".http-env-reload-pending";
export const MAX_HTTP_ENV_BYTES = 16 * 1024; // 16 KiB
export const ALLOWED_KB_HTTP_ENV_KEYS = Object.freeze(["KB_MCP_TOKEN"]);

const ALLOWED_KB_HTTP_ENV_KEY_SET = new Set(ALLOWED_KB_HTTP_ENV_KEYS);
const MAX_ANCESTOR_SYMLINK_DEPTH = 8;

function usageError(message) {
  const err = new Error(message);
  err.isUsageError = true;
  return err;
}

function currentUidOrNull() {
  return typeof process.getuid === "function" ? process.getuid() : null;
}

/**
 * Resolve default KB state directory:
 * ${KB_STATE:-${XDG_CONFIG_HOME:-$HOME/.config}/kb}
 */
export function defaultKbStateDir(env = process.env, homeDir = null) {
  if (typeof env?.KB_STATE === "string" && env.KB_STATE.trim() !== "") {
    return path.resolve(env.KB_STATE);
  }
  const home = path.resolve(homeDir || env?.HOME || os.homedir());
  const xdg =
    typeof env?.XDG_CONFIG_HOME === "string" && env.XDG_CONFIG_HOME.trim() !== ""
      ? path.resolve(env.XDG_CONFIG_HOME)
      : path.join(home, ".config");
  return path.join(xdg, "kb");
}

/**
 * Canonicalize an existing or non-existent path using nearest existing ancestor realpath.
 */
export function canonicalPathForContainment(targetPath) {
  const abs = path.resolve(targetPath);
  const unresolvedParts = [];
  let cur = abs;
  while (true) {
    try {
      const realBase = fs.realpathSync(cur);
      return unresolvedParts.length === 0
        ? realBase
        : path.join(realBase, ...unresolvedParts.reverse());
    } catch (err) {
      if (err?.code !== "ENOENT") {
        return abs;
      }
      const parent = path.dirname(cur);
      if (parent === cur) {
        return abs;
      }
      unresolvedParts.push(path.basename(cur));
      cur = parent;
    }
  }
}

/**
 * Enforce that KB_STATE never lives inside the KB_ROOT git repository.
 */
export function assertStateDirOutsideVault(stateDir, kbRoot) {
  const resolvedState = path.resolve(stateDir);
  const resolvedVault = path.resolve(kbRoot);
  const rootDir = path.parse(resolvedState).root || "/";
  if (resolvedState === rootDir) {
    throw usageError("Refusing root directory as KB_STATE");
  }

  const canonState = canonicalPathForContainment(resolvedState);
  const canonVault = canonicalPathForContainment(resolvedVault);

  for (const [s, v] of [
    [resolvedState, resolvedVault],
    [canonState, canonVault],
  ]) {
    if (s === v || s.startsWith(v + path.sep)) {
      throw usageError("Refusing KB_STATE inside KB_ROOT git repository");
    }
  }
}

/**
 * Validate KB_MCP_TOKEN without echoing token characters in any thrown error.
 */
export function validateKbToken(rawToken) {
  if (typeof rawToken !== "string") {
    throw usageError("KB_MCP_TOKEN must be a string");
  }
  // oxlint-disable-next-line no-control-regex -- intentional ASCII control-char rejection
  if (/[\x00-\x1f\x7f]/.test(rawToken)) {
    throw usageError("KB_MCP_TOKEN must not contain control characters");
  }
  const trimmed = rawToken.trim();
  if (!trimmed) {
    throw usageError("KB_MCP_TOKEN must be a non-empty string");
  }
  if (rawToken !== trimmed) {
    throw usageError("KB_MCP_TOKEN must not contain leading or trailing whitespace");
  }
  if (Buffer.byteLength(trimmed, "utf8") > MAX_HTTP_ENV_BYTES - 128) {
    throw usageError("KB_MCP_TOKEN exceeds maximum safe size");
  }
  return trimmed;
}

/**
 * Pure-JS strict dotenv parser for $KB_STATE/http.env.
 * Allowlists KB_MCP_TOKEN only; never echoes secret values or raw lines in errors.
 */
export function parseKbHttpEnvText(rawText) {
  if (typeof rawText !== "string") {
    throw usageError("Invalid http.env content");
  }
  const text = rawText.startsWith("\uFEFF") ? rawText.slice(1) : rawText;
  const lines = text.split(/\r?\n/);
  const values = {};

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const line = lines[i];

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
      !ALLOWED_KB_HTTP_ENV_KEY_SET.has(key)
    ) {
      throw usageError(
        `Invalid http.env line ${lineNo}: unsupported key (allowed: ${ALLOWED_KB_HTTP_ENV_KEYS.join(", ")})`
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
 * Format allowlisted KB HTTP auth config for 0600 $KB_STATE/http.env persistence.
 */
export function formatKbHttpEnvText({ KB_MCP_TOKEN = "" } = {}) {
  const lines = [
    "# Managed by `kb setup` (mode 0600); auto-loaded by `kb serve`.",
    '# Remove persisted auth token: rm -f "${KB_STATE:-${XDG_CONFIG_HOME:-$HOME/.config}/kb}/http.env" && proj web restart kb-mcp',
  ];
  if (typeof KB_MCP_TOKEN === "string" && KB_MCP_TOKEN !== "") {
    lines.push(`KB_MCP_TOKEN="${escapeDoubleQuotedValue(KB_MCP_TOKEN)}"`);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Validate serialized KB http.env size <= 16 KiB before writing or recording reload state.
 */
export function serializeValidatedKbHttpEnv(values) {
  const content = formatKbHttpEnvText(values);
  if (Buffer.byteLength(content, "utf8") > MAX_HTTP_ENV_BYTES) {
    throw usageError(
      `Refusing to persist http.env exceeding ${MAX_HTTP_ENV_BYTES} bytes`
    );
  }
  return content;
}

function verifyAncestorDirStat(st, myUid) {
  if (!st.isDirectory()) {
    throw usageError("Refusing KB_STATE with non-directory ancestor");
  }
  if (process.platform !== "win32") {
    if (myUid !== null && st.uid !== 0 && st.uid !== myUid) {
      throw usageError("Refusing KB_STATE with untrusted ancestor directory owner");
    }
    if ((st.mode & 0o022) !== 0 && (st.mode & 0o1000) === 0) {
      throw usageError(
        "Refusing KB_STATE with group/world-writable ancestor directory"
      );
    }
  }
}

function verifyLeafDirStat(st, myUid) {
  if (!st.isDirectory()) {
    throw usageError("Refusing unsafe KB_STATE directory: not a directory");
  }
  if (process.platform !== "win32") {
    if (myUid !== null && st.uid !== myUid) {
      throw usageError("Refusing KB_STATE directory not owned by current user");
    }
    if ((st.mode & 0o022) !== 0) {
      throw usageError(
        "Refusing KB_STATE directory with group/world-writable permissions"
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
      "Refusing KB_STATE path: too many symbolic links in ancestor path"
    );
  }
  const myUid = currentUidOrNull();
  const rootDir = path.parse(ancestorDir).root || "/";
  let parentSt;
  try {
    parentSt = fs.lstatSync(rootDir);
  } catch (err) {
    throw usageError(
      `Refusing unreadable KB_STATE root directory (${err?.code || "error"})`
    );
  }
  if (parentSt.isSymbolicLink()) {
    throw usageError("Refusing symlinked root directory in KB_STATE path");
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
        throw usageError("Refusing missing KB_STATE ancestor directory");
      }
      throw usageError(
        `Refusing unreadable KB_STATE ancestor directory (${err?.code || "error"})`
      );
    }

    if (st.isSymbolicLink()) {
      if (!isTrustedOsAncestorSymlink(st, parentSt)) {
        throw usageError("Refusing untrusted symlink in KB_STATE path");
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
    throw usageError("Refusing root directory as KB_STATE");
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
      `Refusing unreadable KB_STATE root directory (${err?.code || "error"})`
    );
  }
  if (parentSt.isSymbolicLink()) {
    throw usageError("Refusing symlinked root directory in KB_STATE path");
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
          `Refusing unreadable KB_STATE path component (${err?.code || "error"})`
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
            ? "Refusing symlinked KB_STATE directory"
            : "Refusing untrusted symlink in KB_STATE path"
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
        throw usageError("Refusing symlinked KB_STATE directory");
      }
      if (!isTrustedOsAncestorSymlink(st, parentSt)) {
        throw usageError("Refusing untrusted symlink in KB_STATE path");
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
        "Refusing KB_STATE directory: /proc/self/fd anchor verification failed"
      );
    }
    if (
      !procSt.isDirectory() ||
      procSt.dev !== dirSt.dev ||
      procSt.ino !== dirSt.ino
    ) {
      throw usageError(
        "Refusing KB_STATE directory: /proc/self/fd anchor verification failed"
      );
    }
    return procDir;
  }
  return fallbackDir;
}

export function openVerifiedKbStateDir(
  stateDir,
  { allowMissing = false, createIfMissing = false, tightenMode = false } = {}
) {
  const resolvedDir = path.resolve(stateDir);
  const rootDir = path.parse(resolvedDir).root || "/";
  if (resolvedDir === rootDir) {
    throw usageError("Refusing root directory as KB_STATE");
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
      throw usageError("Refusing symlinked KB_STATE directory");
    }
    if (err?.code === "ENOTDIR") {
      try {
        if (fs.lstatSync(leafPath).isSymbolicLink()) {
          throw usageError("Refusing symlinked KB_STATE directory");
        }
      } catch (lstatErr) {
        if (lstatErr?.isUsageError) throw lstatErr;
      }
      throw usageError("Refusing unsafe KB_STATE directory: not a directory");
    }
    throw usageError(
      `Refusing unsafe or unreadable KB_STATE directory (${err?.code || "error"})`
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
 * Verify ancestor chain + leaf KB_STATE directory safely (tightening to 0700).
 */
export function ensureVerifiedKbStateDir(stateDir, { tightenMode = true } = {}) {
  const dirHandle = openVerifiedKbStateDir(stateDir, {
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

function readVerifiedRegularFile(dirHandle, filename, label) {
  const anchoredPath = `${dirHandle.anchorDir}/${filename}`;
  const openFlags =
    fs.constants.O_RDONLY |
    (fs.constants.O_NOFOLLOW ?? 0) |
    (fs.constants.O_NONBLOCK ?? 0);

  let fd;
  try {
    fd = fs.openSync(anchoredPath, openFlags);
  } catch (err) {
    if (err?.code === "ENOENT") {
      return { exists: false, text: null };
    }
    if (err?.code === "ELOOP" || err?.code === "EMLINK") {
      throw usageError(`Refusing symlinked ${label}`);
    }
    if (err?.code === "ENXIO" || err?.code === "EISDIR") {
      throw usageError(`Refusing unsafe ${label}: must be a regular file`);
    }
    throw usageError(`Refusing unsafe or unreadable ${label} (${err?.code || "error"})`);
  }

  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      throw usageError(`Refusing unsafe ${label}: must be a regular file`);
    }
    if (st.size > MAX_HTTP_ENV_BYTES) {
      throw usageError(`Refusing ${label} exceeding ${MAX_HTTP_ENV_BYTES} bytes`);
    }
    if (process.platform !== "win32") {
      if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
        throw usageError(`Refusing ${label} not owned by current user`);
      }
      const perm = st.mode & 0o777;
      if (perm !== 0o600 && perm !== 0o400) {
        throw usageError(
          `Refusing ${label} with unsafe permissions; require exact mode 0600 or 0400`
        );
      }
    }

    const chunks = [];
    let totalBytes = 0;
    const buf = Buffer.allocUnsafe(4096);
    while (true) {
      const remaining = MAX_HTTP_ENV_BYTES + 1 - totalBytes;
      if (remaining <= 0) {
        throw usageError(`Refusing ${label} exceeding ${MAX_HTTP_ENV_BYTES} bytes`);
      }
      const n = fs.readSync(fd, buf, 0, Math.min(buf.length, remaining), null);
      if (n <= 0) break;
      totalBytes += n;
      if (totalBytes > MAX_HTTP_ENV_BYTES) {
        throw usageError(`Refusing ${label} exceeding ${MAX_HTTP_ENV_BYTES} bytes`);
      }
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return {
      exists: true,
      text: Buffer.concat(chunks, totalBytes).toString("utf8"),
    };
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // Ignore close error on cleanup path.
    }
  }
}

function fsyncDirBestEffort(dirFd) {
  try {
    fs.fsyncSync(dirFd);
  } catch (err) {
    if (
      err?.code !== "EINVAL" &&
      err?.code !== "EROFS" &&
      err?.code !== "EBADF" &&
      err?.code !== "EPERM"
    ) {
      throw err;
    }
  }
}

function writeAtomicAnchoredFile(dirHandle, filename, content, label) {
  const anchoredTarget = `${dirHandle.anchorDir}/${filename}`;
  try {
    const targetSt = fs.lstatSync(anchoredTarget);
    if (targetSt.isSymbolicLink() || !targetSt.isFile()) {
      throw usageError(`Refusing unsafe or symlinked ${label}`);
    }
  } catch (err) {
    if (err?.code !== "ENOENT") {
      throw err;
    }
  }

  const tmpName = `.${filename}.tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}`;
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
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(anchoredTmp, anchoredTarget);
    fsyncDirBestEffort(dirHandle.dirFd);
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
}

/**
 * Strictly read and validate ${stateDir}/http.env using dirFd-anchored, zero-TOCTOU checks.
 * Strictly read-only on disk; returns { exists: false, path, values: {} } on ENOENT.
 */
export function loadKbHttpEnvFileWithMeta(stateDir) {
  const resolvedDir = path.resolve(stateDir);
  const filePath = path.join(resolvedDir, HTTP_ENV_FILENAME);

  const dirHandle = openVerifiedKbStateDir(resolvedDir, { allowMissing: true });
  if (!dirHandle) {
    return { exists: false, path: filePath, values: {} };
  }

  try {
    const res = readVerifiedRegularFile(dirHandle, HTTP_ENV_FILENAME, "http.env");
    if (!res.exists) {
      return { exists: false, path: filePath, values: {} };
    }
    const values = parseKbHttpEnvText(res.text);
    return { exists: true, path: filePath, values };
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
export function loadKbHttpEnvFile(stateDir) {
  return loadKbHttpEnvFileWithMeta(stateDir).values;
}

/**
 * Validate serialized size <= 16 KiB and atomically persist ${stateDir}/http.env
 * anchored to the verified state directory descriptor with strict 0600 permissions.
 */
export function persistKbHttpEnvFile(stateDir, values) {
  const content = serializeValidatedKbHttpEnv(values);
  const dirHandle = openVerifiedKbStateDir(stateDir, {
    createIfMissing: true,
    tightenMode: true,
  });
  try {
    writeAtomicAnchoredFile(dirHandle, HTTP_ENV_FILENAME, content, "http.env");
    return path.join(dirHandle.resolvedDir, HTTP_ENV_FILENAME);
  } finally {
    try {
      fs.closeSync(dirHandle.dirFd);
    } catch {
      // Ignore close error on cleanup path.
    }
  }
}

/**
 * Atomically persist write-ahead reload pending marker in $KB_STATE BEFORE writing http.env.
 */
export function writeKbReloadPending(stateDir) {
  const dirHandle = openVerifiedKbStateDir(stateDir, {
    createIfMissing: true,
    tightenMode: true,
  });
  try {
    writeAtomicAnchoredFile(
      dirHandle,
      RELOAD_PENDING_FILENAME,
      "1\n",
      RELOAD_PENDING_FILENAME
    );
  } finally {
    try {
      fs.closeSync(dirHandle.dirFd);
    } catch {
      // Ignore close error on cleanup path.
    }
  }
}

/**
 * Check read-only whether write-ahead reload pending marker exists in $KB_STATE.
 */
export function hasKbReloadPending(stateDir) {
  const resolvedDir = path.resolve(stateDir);
  const dirHandle = openVerifiedKbStateDir(resolvedDir, { allowMissing: true });
  if (!dirHandle) {
    return false;
  }
  try {
    const res = readVerifiedRegularFile(
      dirHandle,
      RELOAD_PENDING_FILENAME,
      RELOAD_PENDING_FILENAME
    );
    return res.exists;
  } finally {
    try {
      fs.closeSync(dirHandle.dirFd);
    } catch {
      // Ignore close error on cleanup path.
    }
  }
}

/**
 * Remove write-ahead reload pending marker after verified live reload/readiness.
 */
export function clearKbReloadPending(stateDir) {
  const resolvedDir = path.resolve(stateDir);
  const dirHandle = openVerifiedKbStateDir(resolvedDir, { allowMissing: true });
  if (!dirHandle) {
    return false;
  }
  try {
    const anchoredTarget = `${dirHandle.anchorDir}/${RELOAD_PENDING_FILENAME}`;
    let targetSt;
    try {
      targetSt = fs.lstatSync(anchoredTarget);
    } catch (err) {
      if (err?.code === "ENOENT") {
        return false;
      }
      throw err;
    }
    if (targetSt.isSymbolicLink() || !targetSt.isFile()) {
      throw usageError(`Refusing unsafe or symlinked ${RELOAD_PENDING_FILENAME}`);
    }
    fs.unlinkSync(anchoredTarget);
    fsyncDirBestEffort(dirHandle.dirFd);
    return true;
  } finally {
    try {
      fs.closeSync(dirHandle.dirFd);
    } catch {
      // Ignore close error on cleanup path.
    }
  }
}

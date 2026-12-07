#!/usr/bin/env bash
# Atomic flock-throttled (>=15s), proxy-immune local-only Claude statusLine hook.
set -euo pipefail

PORT="${QUOTA_PORT:-6771}"
while [ $# -gt 0 ]; do
  case "$1" in
    --port)
      PORT="${2:-}"
      shift 2 || exit 0
      ;;
    --port=*)
      PORT="${1#--port=}"
      shift
      ;;
    *)
      shift
      ;;
  esac
done

case "$PORT" in
  ''|*[!0-9]*) exit 0 ;;
esac
if [ "$PORT" -lt 1 ] || [ "$PORT" -gt 65535 ]; then
  exit 0
fi

STATE_DIR="${QUOTA_STATE:-$HOME/.config/quota}"
if [ -L "$STATE_DIR" ]; then
  exit 0
fi
if [ ! -d "$STATE_DIR" ]; then
  mkdir -p "$STATE_DIR" 2>/dev/null || exit 0
  chmod 700 "$STATE_DIR" 2>/dev/null || true
fi
if [ -L "$STATE_DIR" ] || [ ! -d "$STATE_DIR" ]; then
  exit 0
fi

if ! command -v flock >/dev/null 2>&1 || ! command -v node >/dev/null 2>&1; then
  exit 0
fi

LOCK_FILE="$STATE_DIR/claude-statusline.lock"
STAMP_FILE="$STATE_DIR/claude-statusline.last_post"
if [ -L "$LOCK_FILE" ] || [ -L "$STAMP_FILE" ]; then
  exit 0
fi

(
  umask 077
  [ ! -L "$LOCK_FILE" ] || exit 0
  exec 9>>"$LOCK_FILE" 2>/dev/null || exit 0
  [ ! -L "$LOCK_FILE" ] && [ -f "$LOCK_FILE" ] || exit 0
  flock -n 9 || exit 0

  env -u http_proxy -u https_proxy -u all_proxy \
    -u HTTP_PROXY -u HTTPS_PROXY -u ALL_PROXY \
    -u NO_PROXY -u CURL_HOME \
    node -e '
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const crypto = require("node:crypto");

const port = Number(process.argv[1]);
const stateDir = process.argv[2];
if (!Number.isInteger(port) || port < 1 || port > 65535) process.exit(0);

const stampFile = path.join(stateDir, "claude-statusline.last_post");
try {
  const dirSt = fs.lstatSync(stateDir);
  if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) process.exit(0);
} catch {
  process.exit(0);
}

try {
  const st = fs.lstatSync(stampFile);
  if (st.isSymbolicLink() || !st.isFile()) process.exit(0);
  const rawPrev = Number(fs.readFileSync(stampFile, "utf8").trim());
  const prevMs = Number.isFinite(rawPrev) && rawPrev > 0 ? (rawPrev < 1e12 ? rawPrev * 1000 : rawPrev) : 0;
  const nowMs = Date.now();
  if (prevMs > 0 && nowMs >= prevMs && nowMs - prevMs < 15000) {
    process.exit(0);
  }
} catch (err) {
  if (err && err.code !== "ENOENT") process.exit(0);
}

let rawInput = "";
try {
  const chunks = [];
  let total = 0;
  const buf = Buffer.allocUnsafe(8192);
  while (total < 65536) {
    let n = 0;
    try {
      n = fs.readSync(0, buf, 0, Math.min(buf.length, 65536 - total), null);
    } catch (err) {
      if (err && err.code === "EAGAIN") continue;
      break;
    }
    if (n <= 0) break;
    chunks.push(Buffer.from(buf.subarray(0, n)));
    total += n;
  }
  rawInput = Buffer.concat(chunks).toString("utf8").trim();
} catch {
  process.exit(0);
}

if (!rawInput) process.exit(0);
let parsed;
try {
  parsed = JSON.parse(rawInput);
} catch {
  process.exit(0);
}
if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) process.exit(0);

let root = parsed;
if ("payload" in parsed) {
  if (typeof parsed.payload === "string") {
    try {
      const inner = JSON.parse(parsed.payload);
      if (inner && typeof inner === "object" && !Array.isArray(inner)) root = inner;
      else process.exit(0);
    } catch {
      process.exit(0);
    }
  } else if (parsed.payload && typeof parsed.payload === "object" && !Array.isArray(parsed.payload)) {
    root = parsed.payload;
  } else {
    process.exit(0);
  }
}

const cleanNum = (v) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const cleanTs = (v) => {
  if (typeof v === "number" && Number.isFinite(v) && v > 0) return v;
  if (typeof v === "string" && v.length > 0 && v.length <= 64 && !/[@\s\x00-\x1f\x7f]/.test(v)) return v;
  return undefined;
};
const cleanCurrency = (v) => (typeof v === "string" && /^[A-Za-z]{3}$/.test(v.trim()) ? v.trim().toUpperCase() : undefined);

const filterWindow = (w) => {
  if (!w || typeof w !== "object" || Array.isArray(w)) return undefined;
  const out = {};
  for (const k of ["rem_pct", "remaining_percentage", "used_percentage", "utilization", "used_pct", "window_mins"]) {
    const val = cleanNum(w[k]);
    if (val !== undefined) out[k] = val;
  }
  for (const k of ["resets_at", "reset_at", "reset_at_ms", "reset_time"]) {
    const val = cleanTs(w[k]);
    if (val !== undefined) out[k] = val;
  }
  if (w.inactive === 1 || w.inactive === true) out.inactive = w.inactive;
  return Object.keys(out).length > 0 ? out : undefined;
};

const filterMoney = (m) => {
  if (typeof m === "number" && Number.isFinite(m)) return m;
  if (!m || typeof m !== "object" || Array.isArray(m)) return undefined;
  const out = {};
  if (typeof m.amount_minor === "number" && Number.isFinite(m.amount_minor)) out.amount_minor = m.amount_minor;
  if (typeof m.exponent === "number" && Number.isFinite(m.exponent)) out.exponent = m.exponent;
  const cur = cleanCurrency(m.currency);
  if (cur) out.currency = cur;
  return Object.keys(out).length > 0 ? out : undefined;
};

const filterExtra = (ex) => {
  if (!ex || typeof ex !== "object" || Array.isArray(ex)) return undefined;
  const out = {};
  for (const k of ["enabled", "is_enabled"]) {
    if (typeof ex[k] === "boolean") out[k] = ex[k];
  }
  for (const k of ["percent", "rem_pct", "used_pct", "used_percentage", "utilization", "spent", "spend_limit", "balance", "monthly_limit", "used_credits", "decimal_places"]) {
    const val = cleanNum(ex[k]);
    if (val !== undefined) out[k] = val;
  }
  for (const k of ["used", "limit", "balance"]) {
    if (ex[k] !== undefined && out[k] === undefined) {
      const m = filterMoney(ex[k]);
      if (m !== undefined) out[k] = m;
    }
  }
  if (ex.cap && typeof ex.cap === "object" && !Array.isArray(ex.cap) && ex.cap.money) {
    const m = filterMoney(ex.cap.money);
    if (m !== undefined) out.cap = { money: m };
  }
  const cur = cleanCurrency(ex.currency);
  if (cur) out.currency = cur;
  for (const k of ["resets_at", "reset_at", "reset_at_ms"]) {
    const val = cleanTs(ex[k]);
    if (val !== undefined) out[k] = val;
  }
  return Object.keys(out).length > 0 ? out : undefined;
};

const filterRateBlock = (src) => {
  if (!src || typeof src !== "object" || Array.isArray(src)) return {};
  const out = {};
  for (const wk of ["five_hour", "5h", "seven_day", "7d", "fable_weekly", "fable_seven_day", "seven_day_fable"]) {
    const w = filterWindow(src[wk]);
    if (w) out[wk] = w;
  }
  if (src.extra_usage) {
    const ex = filterExtra(src.extra_usage);
    if (ex) out.extra_usage = ex;
  }
  if (src.spend) {
    const sp = filterExtra(src.spend);
    if (sp) out.spend = sp;
  }
  if (Array.isArray(src.limits)) {
    const cleanLimits = [];
    for (const item of src.limits.slice(0, 16)) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      if (item.kind !== "weekly_scoped" || typeof item.percent !== "number" || !Number.isFinite(item.percent)) continue;
      const dn = String(item.scope?.model?.display_name ?? "").trim();
      if (!/^[A-Za-z0-9._-]{1,32}$/.test(dn)) continue;
      const entry = { kind: "weekly_scoped", percent: item.percent, scope: { model: { display_name: dn } } };
      const rst = cleanTs(item.resets_at ?? item.reset_at ?? item.reset_at_ms);
      if (rst !== undefined) entry.resets_at = rst;
      cleanLimits.push(entry);
    }
    if (cleanLimits.length > 0) out.limits = cleanLimits;
  }
  return out;
};

const filtered = filterRateBlock(root);
if (root.windows && typeof root.windows === "object" && !Array.isArray(root.windows)) {
  const winBlock = filterRateBlock(root.windows);
  if (Object.keys(winBlock).length > 0) filtered.windows = winBlock;
}
if (root.rate_limits && typeof root.rate_limits === "object" && !Array.isArray(root.rate_limits)) {
  const rl = filterRateBlock(root.rate_limits);
  if (
    root.rate_limits.windows &&
    typeof root.rate_limits.windows === "object" &&
    !Array.isArray(root.rate_limits.windows)
  ) {
    const rlWin = filterRateBlock(root.rate_limits.windows);
    if (Object.keys(rlWin).length > 0) rl.windows = rlWin;
  }
  if (Object.keys(rl).length > 0) filtered.rate_limits = rl;
}
if (typeof root.plan_tier === "string" && /^[A-Za-z0-9._-]{1,32}$/.test(root.plan_tier.trim())) {
  filtered.plan_tier = root.plan_tier.trim();
}
const obs = cleanTs(root.observed_at_ms ?? parsed.observed_at_ms ?? root.timestamp ?? parsed.timestamp);
if (obs !== undefined) filtered.observed_at_ms = obs;

if (Object.keys(filtered).filter((k) => k !== "plan_tier" && k !== "observed_at_ms").length === 0) {
  process.exit(0);
}

// Atomically update 0600 millisecond stamp BEFORE posting; abort WITHOUT posting if stamp write fails.
const nowStampMs = Date.now();
const tmpStamp = path.join(stateDir, `.claude-statusline.last_post.tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}`);
let fd = null;
try {
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
  fd = fs.openSync(tmpStamp, flags, 0o600);
  fs.writeFileSync(fd, `${nowStampMs}\n`, "utf8");
  fs.fchmodSync(fd, 0o600);
  fs.closeSync(fd);
  fd = null;
  try {
    const existingSt = fs.lstatSync(stampFile);
    if (existingSt.isSymbolicLink() || !existingSt.isFile()) {
      try { fs.unlinkSync(tmpStamp); } catch {}
      process.exit(0);
    }
  } catch (err) {
    if (err && err.code !== "ENOENT") {
      try { fs.unlinkSync(tmpStamp); } catch {}
      process.exit(0);
    }
  }
  fs.renameSync(tmpStamp, stampFile);
} catch {
  if (fd !== null) { try { fs.closeSync(fd); } catch {} }
  try { fs.unlinkSync(tmpStamp); } catch {}
  process.exit(0);
}

const bodyBuf = Buffer.from(JSON.stringify(filtered), "utf8");
const headers = {
  Host: `127.0.0.1:${port}`,
  "Content-Type": "application/json",
  "Content-Length": bodyBuf.length,
};
const MAX_HTTP_ENV_BYTES = 16 * 1024;
const MAX_ANCESTOR_SYMLINK_DEPTH = 8;
const SQ = "\x27";
const ALLOWED_HTTP_ENV_KEYS = new Set(["QUOTA_HTTP_TOKEN", "QUOTA_ALLOWED_HOSTS"]);

const verifyAncestorDirStat = (st, myUid) => {
  if (!st.isDirectory()) return false;
  if (process.platform !== "win32") {
    if (myUid !== null && st.uid !== 0 && st.uid !== myUid) return false;
    if ((st.mode & 0o022) !== 0 && (st.mode & 0o1000) === 0) return false;
  }
  return true;
};

const verifyAncestorChain = (ancestorDir, depth = 0) => {
  if (process.platform === "win32") return ancestorDir;
  if (depth > MAX_ANCESTOR_SYMLINK_DEPTH) return null;
  const myUid = typeof process.getuid === "function" ? process.getuid() : null;
  const rootDir = path.parse(ancestorDir).root || "/";
  let parentSt;
  try {
    parentSt = fs.lstatSync(rootDir);
  } catch {
    return null;
  }
  if (parentSt.isSymbolicLink() || !verifyAncestorDirStat(parentSt, myUid)) return null;

  const rel = path.relative(rootDir, ancestorDir);
  const parts = rel ? rel.split(path.sep).filter(Boolean) : [];
  let cur = rootDir;
  for (const seg of parts) {
    cur = path.join(cur, seg);
    let st;
    try {
      st = fs.lstatSync(cur);
    } catch {
      return null;
    }
    if (st.isSymbolicLink()) {
      if (st.uid !== 0 || parentSt.uid !== 0 || (parentSt.mode & 0o022) !== 0) return null;
      const linkTarget = fs.readlinkSync(cur);
      const resolvedLink = path.resolve(path.dirname(cur), linkTarget);
      const canonical = verifyAncestorChain(resolvedLink, depth + 1);
      if (!canonical) return null;
      cur = canonical;
      parentSt = fs.lstatSync(cur);
      if (!verifyAncestorDirStat(parentSt, myUid)) return null;
      continue;
    }
    if (!verifyAncestorDirStat(st, myUid)) return null;
    parentSt = st;
  }
  return cur;
};

const readHttpEnvToken = (dir) => {
  try {
    const resolvedDir = path.resolve(dir);
    const rootDir = path.parse(resolvedDir).root || "/";
    if (resolvedDir === rootDir) return "";
    const canonicalAncestor = verifyAncestorChain(path.dirname(resolvedDir));
    if (!canonicalAncestor) return "";
    const leafPath = path.join(canonicalAncestor, path.basename(resolvedDir));
    const dirOpenFlags =
      fs.constants.O_RDONLY |
      (fs.constants.O_DIRECTORY ?? 0) |
      (fs.constants.O_NOFOLLOW ?? 0);
    const dirFd = fs.openSync(leafPath, dirOpenFlags);
    let rawText = "";
    try {
      const dirSt = fs.fstatSync(dirFd);
      if (!dirSt.isDirectory()) return "";
      if (process.platform !== "win32") {
        const myUid = typeof process.getuid === "function" ? process.getuid() : null;
        if (myUid !== null && dirSt.uid !== myUid) return "";
        if ((dirSt.mode & 0o022) !== 0) return "";
      }
      let anchorDir = leafPath;
      if (process.platform === "linux") {
        const procDir = `/proc/self/fd/${dirFd}`;
        let procSt = null;
        try {
          procSt = fs.statSync(procDir);
        } catch (err) {
          if (err && err.code === "ENOENT" && !fs.existsSync("/proc/self/fd")) {
            procSt = null;
          } else {
            return "";
          }
        }
        if (procSt !== null) {
          if (!procSt.isDirectory() || procSt.dev !== dirSt.dev || procSt.ino !== dirSt.ino) {
            return "";
          }
          anchorDir = procDir;
        }
      }
      const envPath = `${anchorDir}/http.env`;
      const openFlags =
        fs.constants.O_RDONLY |
        (fs.constants.O_NOFOLLOW ?? 0) |
        (fs.constants.O_NONBLOCK ?? 0);
      const envFd = fs.openSync(envPath, openFlags);
      try {
        const st = fs.fstatSync(envFd);
        if (!st.isFile() || st.size > MAX_HTTP_ENV_BYTES) return "";
        if (process.platform !== "win32") {
          if (typeof process.getuid === "function" && st.uid !== process.getuid()) return "";
          if ((st.mode & 0o077) !== 0) return "";
        }
        const chunks = [];
        let totalBytes = 0;
        const readBuf = Buffer.allocUnsafe(4096);
        while (true) {
          const rem = MAX_HTTP_ENV_BYTES + 1 - totalBytes;
          if (rem <= 0) return "";
          const n = fs.readSync(envFd, readBuf, 0, Math.min(readBuf.length, rem), null);
          if (n <= 0) break;
          totalBytes += n;
          if (totalBytes > MAX_HTTP_ENV_BYTES) return "";
          chunks.push(Buffer.from(readBuf.subarray(0, n)));
        }
        rawText = Buffer.concat(chunks, totalBytes).toString("utf8");
      } finally {
        try { fs.closeSync(envFd); } catch {}
      }
    } finally {
      try { fs.closeSync(dirFd); } catch {}
    }

    const text = rawText.startsWith("\uFEFF") ? rawText.slice(1) : rawText;
    const lines = text.split(/\r?\n/);
    const values = {};
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (/[\x00-\x08\x0b-\x1f\x7f]/.test(line)) return "";
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const assignment = trimmed.replace(/^export[ \t]+/, "");
      const eqIdx = assignment.indexOf("=");
      if (eqIdx <= 0) return "";
      const key = assignment.slice(0, eqIdx).trim();
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || !ALLOWED_HTTP_ENV_KEYS.has(key)) return "";
      const rawRest = assignment.slice(eqIdx + 1);
      const rhs = rawRest.trimStart();
      let val = "";
      if (rhs.startsWith(SQ)) {
        const closeIdx = rhs.indexOf(SQ, 1);
        if (closeIdx === -1) return "";
        val = rhs.slice(1, closeIdx);
        const trailing = rhs.slice(closeIdx + 1);
        if (!/^(?:[ \t]+#.*|[ \t]*)$/.test(trailing)) return "";
        if (/[\x00-\x1f\x7f]/.test(val)) return "";
      } else if (rhs.startsWith("\"")) {
        let acc = "";
        let closed = false;
        let closeIdx = -1;
        for (let j = 1; j < rhs.length; j++) {
          const ch = rhs[j];
          if (ch === "\"") {
            closed = true;
            closeIdx = j;
            break;
          }
          if (ch === "\\") {
            if (j + 1 >= rhs.length) return "";
            const next = rhs[j + 1];
            if (next === "\\" || next === "\"" || next === "$") {
              acc += next;
              j++;
              continue;
            }
            return "";
          }
          acc += ch;
        }
        if (!closed) return "";
        const trailing = rhs.slice(closeIdx + 1);
        if (!/^(?:[ \t]+#.*|[ \t]*)$/.test(trailing)) return "";
        if (/[\x00-\x1f\x7f]/.test(acc)) return "";
        val = acc;
      } else {
        val = rawRest.replace(/[ \t]+#.*$/, "").trim();
        if (/[\x00-\x1f\x7f]/.test(val)) return "";
      }
      values[key] = val;
    }
    const tok = typeof values.QUOTA_HTTP_TOKEN === "string" ? values.QUOTA_HTTP_TOKEN : "";
    if (tok.length < 16 || /[\s\x00-\x1f\x7f]/.test(tok)) return "";
    return tok;
  } catch {
    return "";
  }
};

const envHttpToken =
  typeof process.env.QUOTA_HTTP_TOKEN === "string"
    ? process.env.QUOTA_HTTP_TOKEN
    : "";
const rawHttpToken = envHttpToken !== "" ? envHttpToken : readHttpEnvToken(stateDir);
if (rawHttpToken && !/[\s\x00-\x1f\x7f]/.test(rawHttpToken)) {
  headers.Authorization = `Bearer ${rawHttpToken}`;
}
const killTimer = setTimeout(() => process.exit(0), 1800);
killTimer.unref();

const req = http.request(
  {
    host: "127.0.0.1",
    port,
    family: 4,
    method: "POST",
    path: "/statusline/claude",
    headers,
    timeout: 1500,
  },
  (res) => {
    res.resume();
    res.on("end", () => {
      clearTimeout(killTimer);
      process.exit(0);
    });
  }
);
req.on("timeout", () => {
  try { req.destroy(); } catch {}
  clearTimeout(killTimer);
  process.exit(0);
});
req.on("error", () => {
  clearTimeout(killTimer);
  process.exit(0);
});
req.end(bodyBuf);
' "$PORT" "$STATE_DIR"
) >/dev/null 2>&1 || true

exit 0

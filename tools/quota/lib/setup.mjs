// Idempotent environment bootstrap for `quota`:
// ledger init, PATH symlinks, quota-broker skill + proj manifest, and MCP client registration.

import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { classifyHttpLiveness, validateAuthTokenConfig } from "./http.mjs";
import {
  ensureVerifiedStateDir,
  loadHttpEnvFileWithMeta,
  normalizeAllowedHosts,
  persistHttpEnvFile,
  serializeValidatedHttpEnv,
  validateAllowedHostsConfig,
} from "./http-env.mjs";
import {
  assertSafeRegularPath,
  defaultQuotaStateDir,
  getQuotaMeta,
  openQuotaStore,
  setQuotaMeta,
} from "./store.mjs";

const QUOTA_TOOL_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  ".."
);
const MAX_MCP_CONFIG_BYTES = 1024 * 1024;
const HTTP_ENV_RELOAD_PENDING_META_KEY = "http_env_reload_pending";
const FLOCK_BIN = "/usr/bin/flock";
const SETUP_LOCK_FILENAME = "setup.lock";

function withSetupLock(stateDir, fn, { env = process.env, timeoutSec = 30 } = {}) {
  const realStateDir = fs.realpathSync(stateDir);
  const lockPath = path.join(realStateDir, SETUP_LOCK_FILENAME);
  assertSafeRegularPath(lockPath, "setup lock");

  const openFlags =
    fs.constants.O_RDWR |
    fs.constants.O_CREAT |
    (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(lockPath, openFlags, 0o600);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      throw new Error(`Refusing non-regular setup lock: ${lockPath}`);
    }
    execFileSync(FLOCK_BIN, ["-x", "-w", String(timeoutSec), "3"], {
      env,
      stdio: ["ignore", "ignore", "pipe", fd],
    });
    return fn();
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // Ignore close error on cleanup path.
    }
  }
}

function assertNoSymlinkDirs(dirs) {
  for (const dir of dirs) {
    try {
      const st = fs.lstatSync(dir);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error(`Refusing symlinked or non-directory path: ${dir}`);
      }
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
    }
  }
}

function usageError(message) {
  const err = new Error(message);
  err.isUsageError = true;
  return err;
}

function commandExists(cmd, env) {
  try {
    execFileSync("which", [cmd], { env, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function symlinkForce(target, linkPath, { allowSudo = false, env = process.env } = {}) {
  try {
    fs.mkdirSync(path.dirname(linkPath), { recursive: true });
    execFileSync("ln", ["-sf", target, linkPath], { env, stdio: "pipe" });
    return true;
  } catch {
    if (!allowSudo || !commandExists("sudo", env)) return false;
    try {
      execFileSync("sudo", ["-n", "ln", "-sf", target, linkPath], {
        env,
        stdio: "pipe",
      });
      return true;
    } catch {
      return false;
    }
  }
}

function atomicWriteTextFile(
  filePath,
  content,
  { defaultMode = 0o600, preserveMode = true } = {}
) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const exists = assertSafeRegularPath(filePath, path.basename(filePath));
  const targetMode =
    exists && preserveMode ? fs.statSync(filePath).mode & 0o777 : defaultMode;

  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}`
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
    fs.fchmodSync(fd, targetMode);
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
}

function inspectOptionalFileMode(filePath, defaultMode = 0o600) {
  try {
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`Refusing unsafe or symlinked config file: ${filePath}`);
    }
    return st.mode & 0o777;
  } catch (err) {
    if (err?.code === "ENOENT") {
      return defaultMode;
    }
    throw err;
  }
}

function enforceRegularFileMode(filePath, mode) {
  try {
    const st = fs.lstatSync(filePath);
    if (!st.isSymbolicLink() && st.isFile()) {
      fs.chmodSync(filePath, mode);
    }
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
}

function installQuotaBrokerSkill(homeDir, toolDir, childEnv) {
  const skillSrcDir = path.join(toolDir, "skills", "quota-broker");
  if (!fs.existsSync(path.join(skillSrcDir, "SKILL.md"))) {
    throw new Error(`Missing skill source directory: ${skillSrcDir}`);
  }

  const destRoot = path.join(homeDir, ".agents", "skills");
  assertNoSymlinkDirs([path.join(homeDir, ".agents"), destRoot]);

  const destDir = path.join(destRoot, "quota-broker");
  try {
    if (fs.lstatSync(destDir).isSymbolicLink()) {
      throw new Error(`Refusing symlinked skill destination: ${destDir}`);
    }
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
  fs.mkdirSync(destRoot, { recursive: true });
  fs.rmSync(destDir, { recursive: true, force: true });
  fs.cpSync(skillSrcDir, destDir, { recursive: true });

  // Compute source SHA matching tools/proj/lib.sh skill_install_dir semantics.
  const repoRoot = path.resolve(toolDir, "..", "..");
  let sha = "";
  try {
    const rel = path.relative(repoRoot, skillSrcDir);
    sha = execFileSync(
      "git",
      ["-C", repoRoot, "log", "-1", "--format=%H", "--", rel],
      { env: childEnv, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }
    ).trim();
  } catch {
    sha = "";
  }

  const projState = childEnv.PROJ_STATE || path.join(homeDir, ".config", "proj");
  assertNoSymlinkDirs([projState]);
  const manifestPath = path.join(projState, "installed.tsv");
  fs.mkdirSync(projState, { recursive: true });
  assertSafeRegularPath(manifestPath, "installed.tsv");

  const existingLines = fs.existsSync(manifestPath)
    ? fs.readFileSync(manifestPath, "utf8").split("\n").filter(Boolean)
    : [];
  const kept = existingLines.filter((line) => {
    const cols = line.split("\t");
    return !(cols[0] === "quota-broker" && cols[2] === "user");
  });
  kept.push(`quota-broker\tself\tuser\t${destDir}\t${sha}`);
  atomicWriteTextFile(manifestPath, kept.join("\n") + "\n", {
    defaultMode: 0o644,
    preserveMode: true,
  });

  return { destDir, sha, manifestPath };
}

function configureAntigravityMcp(homeDir, quotaCmd) {
  const cfgDir = path.join(homeDir, ".gemini", "config");
  assertNoSymlinkDirs([path.join(homeDir, ".gemini"), cfgDir]);
  const cfgPath = path.join(cfgDir, "mcp_config.json");
  fs.mkdirSync(cfgDir, { recursive: true });
  assertSafeRegularPath(cfgPath, "Antigravity mcp_config.json");

  let cfg = {};
  if (fs.existsSync(cfgPath)) {
    const st = fs.statSync(cfgPath);
    if (st.size > MAX_MCP_CONFIG_BYTES) {
      throw new Error(`Antigravity mcp_config.json exceeds ${MAX_MCP_CONFIG_BYTES} bytes`);
    }
    const raw = fs.readFileSync(cfgPath, "utf8").trim();
    if (raw) {
      try {
        cfg = JSON.parse(raw);
      } catch {
        throw new Error("Invalid Antigravity mcp_config.json: malformed JSON");
      }
    }
  }
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) {
    cfg = {};
  }
  if (!cfg.mcpServers || typeof cfg.mcpServers !== "object" || Array.isArray(cfg.mcpServers)) {
    cfg.mcpServers = {};
  }

  cfg.mcpServers.quota = {
    command: quotaCmd,
    args: ["mcp"],
  };

  atomicWriteTextFile(cfgPath, JSON.stringify(cfg, null, 2) + "\n", {
    defaultMode: 0o600,
    preserveMode: true,
  });
  return cfgPath;
}

function formatHostMcpError(toolName, err) {
  if (typeof err?.status === "number") {
    return `error (${toolName} mcp add exited with status ${err.status})`;
  }
  const code = typeof err?.code === "string" ? err.code : null;
  return code
    ? `error (${toolName} mcp configuration failed: ${code})`
    : `error (${toolName} mcp configuration failed)`;
}

function configureCodexMcp(quotaCmd, childEnv) {
  if (!commandExists("codex", childEnv)) {
    return { status: "skipped (codex not found)" };
  }
  try {
    const codexHome = childEnv.CODEX_HOME || path.join(childEnv.HOME, ".codex");
    assertNoSymlinkDirs([path.dirname(codexHome), codexHome]);
    fs.mkdirSync(codexHome, { recursive: true, mode: 0o700 });

    const codexCfgPath = path.join(codexHome, "config.toml");
    const targetMode = inspectOptionalFileMode(codexCfgPath, 0o600);

    let existing = null;
    try {
      const raw = execFileSync("codex", ["mcp", "get", "quota", "--json"], {
        env: childEnv,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
      existing = JSON.parse(raw);
    } catch {
      existing = null;
    }

    const sameCmd =
      existing?.transport?.command === quotaCmd &&
      Array.isArray(existing?.transport?.args) &&
      existing.transport.args.length === 1 &&
      existing.transport.args[0] === "mcp";
    if (sameCmd) {
      enforceRegularFileMode(codexCfgPath, targetMode);
      return { status: "already configured" };
    }

    if (existing) {
      try {
        execFileSync("codex", ["mcp", "remove", "quota"], {
          env: childEnv,
          stdio: "ignore",
        });
      } catch {
        // Ignore removal error and let add surface any real issue.
      }
    }

    execFileSync("codex", ["mcp", "add", "quota", "--", quotaCmd, "mcp"], {
      env: childEnv,
      stdio: "ignore",
    });
    enforceRegularFileMode(codexCfgPath, targetMode);
    return { status: "configured" };
  } catch (err) {
    return { status: formatHostMcpError("codex", err) };
  }
}

function configurePiMcp(quotaCmd, childEnv) {
  if (!commandExists("pi", childEnv)) {
    return { status: "skipped (pi not found)" };
  }
  try {
    const piAgentDir =
      childEnv.PI_CODING_AGENT_DIR || path.join(childEnv.HOME, ".pi", "agent");
    assertNoSymlinkDirs([path.dirname(piAgentDir), piAgentDir]);
    fs.mkdirSync(piAgentDir, { recursive: true, mode: 0o700 });

    const piMcpPath = path.join(piAgentDir, "mcp.json");
    const targetMode = inspectOptionalFileMode(piMcpPath, 0o600);

    execFileSync(
      "pi",
      [
        "mcp",
        "add",
        "quota",
        "--exposure",
        "deferred",
        "--description",
        "Inspect multi-provider LLM quota pools, calibrate S/M/L/XL burn, and route tasks safely",
        "--",
        quotaCmd,
        "mcp",
      ],
      { env: childEnv, stdio: "ignore" }
    );
    enforceRegularFileMode(piMcpPath, targetMode);
    return { status: "configured" };
  } catch (err) {
    return { status: formatHostMcpError("pi", err) };
  }
}

function shellSingleQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function shellSafeArg(value) {
  const str = String(value);
  return /^[A-Za-z0-9._\/:=@-]+$/.test(str) ? str : shellSingleQuote(str);
}

function canonicalPath(targetPath) {
  const abs = path.resolve(targetPath);
  try {
    return fs.realpathSync(abs);
  } catch {
    const parent = path.dirname(abs);
    if (parent !== abs) {
      try {
        return path.join(fs.realpathSync(parent), path.basename(abs));
      } catch {
        return abs;
      }
    }
    return abs;
  }
}

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Strictly match only our canonical quota-managed Claude statusLine hook command.
 */
export function isQuotaManagedStatusLine(existing, hookScript) {
  if (
    !existing ||
    typeof existing !== "object" ||
    Array.isArray(existing) ||
    existing.type !== "command" ||
    typeof existing.command !== "string"
  ) {
    return false;
  }
  const cmd = existing.command.trim();
  if (!cmd || /[;&|`$<>()\r\n]/.test(cmd)) {
    return false;
  }

  const candidates = new Set([shellSingleQuote(hookScript)]);
  try {
    candidates.add(shellSingleQuote(fs.realpathSync(hookScript)));
  } catch {
    // Ignore if hookScript does not exist yet.
  }

  for (const quoted of candidates) {
    const pattern = new RegExp(`^${escapeRegExp(quoted)} --port ([1-9][0-9]{0,4})$`);
    const match = cmd.match(pattern);
    if (!match) continue;
    const portNum = Number(match[1]);
    if (Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535) {
      return true;
    }
  }
  return false;
}

function resolveStatePath(childEnv, envKey, defaultRel, projState) {
  const cur = childEnv[envKey];
  if (!cur) return path.join(projState, defaultRel);
  const absState = path.resolve(projState);
  const absCur = path.resolve(cur);
  if (absCur === absState || absCur.startsWith(absState + path.sep)) {
    return cur;
  }
  return path.join(projState, defaultRel);
}

export function probeHttpLivenessSync(port, pathname = "/health") {
  let statusCode = null;
  let body = null;
  try {
    const out = execFileSync(
      process.execPath,
      [
        "-e",
        `const http=require("node:http");const req=http.get({host:"127.0.0.1",port:${Number(port)},path:${JSON.stringify(String(pathname || "/health"))}},res=>{let b="";res.on("data",d=>b+=d);res.on("end",()=>{let parsed=null;try{parsed=JSON.parse(b)}catch{}process.stdout.write(JSON.stringify({statusCode:res.statusCode,body:parsed}));process.exit(0)})});req.on("error",()=>process.exit(1));req.setTimeout(1000,()=>{req.destroy();process.exit(1)});`,
      ],
      { timeout: 2000, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
    ).trim();
    if (out) {
      const parsed = JSON.parse(out);
      statusCode = parsed.statusCode ?? null;
      body = parsed.body ?? null;
    }
  } catch {
    statusCode = null;
    body = null;
  }
  const classification = classifyHttpLiveness({
    statusCode,
    pathname,
    body,
  });
  return { ...classification, statusCode, body };
}

function readProcStatBasic(pid) {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, "utf8").trim();
    const rparen = raw.lastIndexOf(")");
    if (rparen === -1) return null;
    const fields = raw.slice(rparen + 2).trim().split(/\s+/);
    if (fields.length <= 1) return null;
    const state = fields[0];
    if (state === "Z" || state === "X" || state === "x") return null;
    const ppid = Number(fields[1]);
    if (!Number.isInteger(ppid) || ppid < 0) return null;
    return { state, ppid };
  } catch {
    return null;
  }
}

export function verifyProcessOwnsLoopbackListener(supPid, childPid, port) {
  if (
    !Number.isInteger(supPid) ||
    supPid <= 1 ||
    !Number.isInteger(childPid) ||
    childPid <= 1 ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  ) {
    return false;
  }
  if (typeof process.getuid !== "function") {
    return false;
  }
  const myUid = process.getuid();

  const loopbackHex = os.endianness() === "BE" ? "7F000001" : "0100007F";
  const targetAddr = `${loopbackHex}:${port.toString(16).toUpperCase().padStart(4, "0")}`;
  const listeningInodes = new Set();
  try {
    const lines = fs.readFileSync("/proc/net/tcp", "utf8").split("\n").slice(1);
    for (const line of lines) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 10) continue;
      if (cols[3] !== "0A") continue;
      if (cols[1].toUpperCase() !== targetAddr) continue;
      if (Number(cols[7]) !== myUid) continue;
      if (/^\d+$/.test(cols[9]) && Number(cols[9]) > 0) {
        listeningInodes.add(cols[9]);
      }
    }
  } catch {
    return false;
  }
  if (listeningInodes.size === 0) {
    return false;
  }

  try {
    if (fs.statSync(`/proc/${supPid}`).uid !== myUid) return false;
    if (fs.statSync(`/proc/${childPid}`).uid !== myUid) return false;
  } catch {
    return false;
  }
  const supStat = readProcStatBasic(supPid);
  const childStat = readProcStatBasic(childPid);
  if (!supStat || !childStat || childStat.ppid !== supPid) {
    return false;
  }

  const ownedPids = new Set([childPid]);
  try {
    const ppidMap = new Map();
    const candidates = [];
    for (const entry of fs.readdirSync("/proc")) {
      if (!/^\d+$/.test(entry)) continue;
      const p = Number(entry);
      if (p <= 1 || p === supPid || p === childPid) continue;
      try {
        if (fs.statSync(`/proc/${p}`).uid !== myUid) continue;
      } catch {
        continue;
      }
      const st = readProcStatBasic(p);
      if (!st) continue;
      ppidMap.set(p, st.ppid);
      candidates.push(p);
    }
    for (const p of candidates) {
      let cur = p;
      for (let depth = 0; depth < 32; depth += 1) {
        const parent = ppidMap.get(cur);
        if (parent === childPid) {
          ownedPids.add(p);
          break;
        }
        if (parent === undefined || parent <= 1 || !ppidMap.has(parent)) {
          break;
        }
        cur = parent;
      }
    }
  } catch {
    // Fallback to checking childPid directly below if /proc enumeration fails mid-scan.
  }

  for (const p of ownedPids) {
    try {
      const fds = fs.readdirSync(`/proc/${p}/fd`);
      for (const fdName of fds) {
        try {
          const target = fs.readlinkSync(`/proc/${p}/fd/${fdName}`);
          if (target.startsWith("socket:[") && target.endsWith("]")) {
            const inode = target.slice(8, -1);
            if (listeningInodes.has(inode)) {
              return true;
            }
          }
        } catch {
          // Ignore closed fd races during scan.
        }
      }
    } catch {
      // Ignore short-lived descendant exits.
    }
  }
  return false;
}

function isFreshSupervisedInstance(st, prevStatus) {
  if (!prevStatus) return true;
  const supChanged =
    String(st.pid || "") !== String(prevStatus.pid || "") ||
    (Boolean(st.starttime) && st.starttime !== prevStatus.starttime);
  if (!supChanged) return false;
  if (prevStatus.child_pid) {
    const childChanged =
      String(st.child_pid || "") !== String(prevStatus.child_pid || "") ||
      (Boolean(st.child_starttime) && st.child_starttime !== prevStatus.child_starttime);
    if (!childChanged) return false;
  }
  return true;
}

export function verifyWebServiceReady(
  projBin,
  port,
  projEnv,
  {
    timeoutMs = 5000,
    expectedSupPid = null,
    prevStatus = null,
    requireFreshInstance = false,
  } = {}
) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const raw = execFileSync(projBin, ["web", "status", "quota-mcp", "--json"], {
      env: projEnv,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    const st = raw ? JSON.parse(raw) : null;
    if (
      !st ||
      st.status === "stopped" ||
      st.status === "port-conflict" ||
      st.status === "unverifiable" ||
      st.status === "legacy" ||
      st.status === "unsupervised"
    ) {
      throw new Error(
        `quota-mcp failed to stay running on port ${port} (status: ${st?.status || "unknown"})`
      );
    }
    const supPid = Number(st.pid);
    const childPid = Number(st.child_pid);
    const matchesExpectedSup =
      !expectedSupPid || String(st.pid || "") === String(expectedSupPid);
    const readyState =
      st.status === "running" &&
      st.supervised === true &&
      st.supervisor_state === "running" &&
      Number.isInteger(supPid) &&
      supPid > 1 &&
      Number.isInteger(childPid) &&
      childPid > 1 &&
      matchesExpectedSup &&
      (!requireFreshInstance || isFreshSupervisedInstance(st, prevStatus));

    if (readyState && verifyProcessOwnsLoopbackListener(supPid, childPid, Number(port))) {
      const liveness = probeHttpLivenessSync(port, "/health");
      if (liveness.http_live) {
        return { pid: st.pid, child_pid: st.child_pid, ready: true, liveness };
      }
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `quota-mcp did not become ready as verified listener on 127.0.0.1:${port} within ${timeoutMs}ms (status: ${st.status}, supervisor_state: ${st.supervisor_state || "unknown"})`
      );
    }
    sleepMs(100);
  }
}

function configureClaudeStatusLine(resolvedHome, resolvedPort, toolDir, childEnv) {
  const claudeDir = path.resolve(
    childEnv.CLAUDE_CONFIG_DIR || path.join(resolvedHome, ".claude")
  );
  assertNoSymlinkDirs([path.dirname(claudeDir), claudeDir]);

  const claudeDirExists = fs.existsSync(claudeDir);
  const hasClaudeCli = commandExists("claude", childEnv);
  if (!claudeDirExists && !hasClaudeCli) {
    return { status: "skipped (claude not found)", settingsPath: null, port: resolvedPort };
  }

  const hookScript = path.join(toolDir, "bin", "claude-statusline-hook.sh");
  if (!fs.existsSync(hookScript)) {
    return { status: "skipped (hook script missing)", settingsPath: null, port: resolvedPort };
  }
  if ((fs.statSync(hookScript).mode & 0o777) !== 0o755) {
    fs.chmodSync(hookScript, 0o755);
  }

  fs.mkdirSync(claudeDir, { recursive: true, mode: 0o700 });
  const settingsPath = path.join(claudeDir, "settings.json");
  assertSafeRegularPath(settingsPath, "Claude settings.json");
  const targetMode = inspectOptionalFileMode(settingsPath, 0o600);

  let cfg = {};
  if (fs.existsSync(settingsPath)) {
    const st = fs.statSync(settingsPath);
    if (st.size > MAX_MCP_CONFIG_BYTES) {
      throw new Error(`Claude settings.json exceeds ${MAX_MCP_CONFIG_BYTES} bytes`);
    }
    const raw = fs.readFileSync(settingsPath, "utf8").trim();
    if (raw) {
      try {
        cfg = JSON.parse(raw);
      } catch {
        throw new Error("Invalid Claude settings.json: malformed JSON");
      }
    }
  }
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) {
    cfg = {};
  }

  const desiredCmd = `${shellSingleQuote(hookScript)} --port ${resolvedPort}`;
  const existing = cfg.statusLine;

  if (
    existing &&
    typeof existing === "object" &&
    !Array.isArray(existing) &&
    existing.type === "command" &&
    existing.command === desiredCmd
  ) {
    enforceRegularFileMode(settingsPath, targetMode);
    return {
      status: "already configured",
      settingsPath,
      port: resolvedPort,
    };
  }

  const isQuotaOwned = isQuotaManagedStatusLine(existing, hookScript);

  if (existing !== undefined && existing !== null && !isQuotaOwned) {
    return {
      status: "skipped (custom statusLine preserved)",
      settingsPath,
      port: resolvedPort,
    };
  }

  cfg.statusLine = {
    type: "command",
    command: desiredCmd,
  };

  atomicWriteTextFile(settingsPath, JSON.stringify(cfg, null, 2) + "\n", {
    defaultMode: 0o600,
    preserveMode: true,
  });

  return {
    status: isQuotaOwned ? "updated" : "configured",
    settingsPath,
    port: resolvedPort,
  };
}

function prepareHttpEnvUpdate(resolvedStateDir, env) {
  ensureVerifiedStateDir(resolvedStateDir, { tightenMode: true });
  const existing = loadHttpEnvFileWithMeta(resolvedStateDir);
  const hasEnvToken =
    typeof env?.QUOTA_HTTP_TOKEN === "string" && env.QUOTA_HTTP_TOKEN !== "";
  const hasEnvHosts =
    typeof env?.QUOTA_ALLOWED_HOSTS === "string" &&
    env.QUOTA_ALLOWED_HOSTS !== "";

  const prevToken =
    typeof existing.values.QUOTA_HTTP_TOKEN === "string"
      ? existing.values.QUOTA_HTTP_TOKEN
      : "";
  const prevHostsRaw =
    typeof existing.values.QUOTA_ALLOWED_HOSTS === "string"
      ? existing.values.QUOTA_ALLOWED_HOSTS
      : "";

  if (!hasEnvToken && !hasEnvHosts) {
    return {
      willWriteOrUpdate: false,
      httpEnv: {
        status: existing.exists ? "unchanged" : "absent",
        path: existing.path,
        authConfigured: Boolean(prevToken),
        allowedHostsCount: normalizeAllowedHosts(prevHostsRaw).length,
      },
      nextValues: null,
    };
  }

  const validatedEnvToken = hasEnvToken
    ? validateAuthTokenConfig("127.0.0.1", env.QUOTA_HTTP_TOKEN)
    : null;
  const validatedEnvHosts = hasEnvHosts
    ? validateAllowedHostsConfig(env.QUOTA_ALLOWED_HOSTS)
    : null;

  const nextToken = hasEnvToken ? validatedEnvToken : prevToken;
  if (!hasEnvToken && nextToken !== "") {
    validateAuthTokenConfig("127.0.0.1", nextToken);
  }

  const nextHosts = hasEnvHosts
    ? validatedEnvHosts.canonical
    : prevHostsRaw !== ""
      ? validateAllowedHostsConfig(prevHostsRaw).canonical
      : "";

  let prevHostsNormalized = "";
  if (prevHostsRaw !== "") {
    try {
      prevHostsNormalized = validateAllowedHostsConfig(prevHostsRaw).canonical;
    } catch {
      prevHostsNormalized = null;
    }
  }

  const unchanged =
    existing.exists &&
    nextToken === prevToken &&
    prevHostsNormalized !== null &&
    nextHosts === prevHostsNormalized;

  if (unchanged) {
    return {
      willWriteOrUpdate: false,
      httpEnv: {
        status: "unchanged",
        path: existing.path,
        authConfigured: Boolean(nextToken),
        allowedHostsCount: normalizeAllowedHosts(nextHosts).length,
      },
      nextValues: null,
    };
  }

  const nextValues = {
    QUOTA_HTTP_TOKEN: nextToken,
    QUOTA_ALLOWED_HOSTS: nextHosts,
  };
  // Enforce <= 16 KiB cap BEFORE opening the ledger or modifying disk state.
  serializeValidatedHttpEnv(nextValues);

  return {
    willWriteOrUpdate: true,
    httpEnv: {
      status: existing.exists ? "updated" : "written",
      path: existing.path,
      authConfigured: Boolean(nextToken),
      allowedHostsCount: normalizeAllowedHosts(nextHosts).length,
    },
    nextValues,
  };
}

function configureProjWeb(
  resolvedHome,
  quotaCmd,
  port,
  toolDir,
  childEnv,
  { httpEnvNeedsReload = false, stateDir = null } = {}
) {
  const repoProj = path.resolve(toolDir, "..", "proj", "proj");
  const projBin = fs.existsSync(repoProj)
    ? repoProj
    : commandExists("proj", childEnv)
      ? "proj"
      : null;
  if (!projBin) {
    return { status: "skipped (proj not found)", port };
  }

  const projState = childEnv.PROJ_STATE || path.join(resolvedHome, ".config", "proj");
  const projCache = childEnv.PROJ_CACHE || path.join(resolvedHome, ".cache", "proj");
  const projEnv = {
    ...childEnv,
    HOME: resolvedHome,
    PROJ_STATE: projState,
    PROJ_CACHE: projCache,
    PROJ_SOURCES_FILE: resolveStatePath(childEnv, "PROJ_SOURCES_FILE", "sources.tsv", projState),
    PROJ_MANIFEST: resolveStatePath(childEnv, "PROJ_MANIFEST", "installed.tsv", projState),
    PROJ_WEB_REGISTRY: resolveStatePath(childEnv, "PROJ_WEB_REGISTRY", "web.tsv", projState),
    PROJ_WEB_LOGS: resolveStatePath(childEnv, "PROJ_WEB_LOGS", "web-logs", projState),
    PROJ_WEB_RUN: resolveStatePath(childEnv, "PROJ_WEB_RUN", "web-run", projState),
    PROJ_WEB_LOCK: resolveStatePath(childEnv, "PROJ_WEB_LOCK", "web.lock", projState),
    PROJ_WEB_START_WAIT_MS: childEnv.PROJ_WEB_START_WAIT_MS || "5000",
  };
  delete projEnv.QUOTA_HTTP_TOKEN;
  delete projEnv.QUOTA_ALLOWED_HOSTS;

  let prevStatus = null;
  try {
    const prevRaw = execFileSync(projBin, ["web", "status", "quota-mcp", "--json"], {
      env: projEnv,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    prevStatus = prevRaw ? JSON.parse(prevRaw) : null;
  } catch {
    prevStatus = null;
  }

  const canonicalDefaultStateDir = canonicalPath(
    defaultQuotaStateDir({ HOME: resolvedHome })
  );
  const canonicalResolvedStateDir = stateDir ? canonicalPath(stateDir) : canonicalDefaultStateDir;
  const stateDirArgs =
    canonicalResolvedStateDir !== canonicalDefaultStateDir
      ? ["--state-dir", shellSafeArg(canonicalResolvedStateDir)]
      : [];

  const ensureArgs = [
    "web",
    "ensure",
    "quota-mcp",
    String(port),
    "--respect-stopped",
    "--json",
    ...(httpEnvNeedsReload ? ["--reload"] : []),
    "--",
    quotaCmd,
    "serve",
    "--port",
    String(port),
    "--host",
    "127.0.0.1",
    ...stateDirArgs,
  ];

  let outRaw;
  try {
    outRaw = execFileSync(projBin, ensureArgs, {
      env: projEnv,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (err) {
    const stderrText = String(err?.stderr || "");
    if (err?.status === 2 || /already in use|port-conflict/i.test(stderrText)) {
      throw new Error(
        `Cannot start quota-mcp on port ${port}: port-conflict with unmanaged listener`
      );
    }
    throw err;
  }

  const ensured = outRaw ? JSON.parse(outRaw) : null;
  const action = ensured?.action || ensured?.status || "unknown";
  if (action === "stopped" || ensured?.status === "stopped") {
    return { status: "stopped", port, ready: false };
  }
  if (!ensured || ensured.status !== "running") {
    throw new Error(
      `quota-mcp failed to become ready on port ${port} (status: ${ensured?.status || "unknown"})`
    );
  }

  const requireFreshInstance =
    httpEnvNeedsReload &&
    Boolean(
      prevStatus &&
        prevStatus.status !== "stopped" &&
        prevStatus.status !== "port-conflict" &&
        Number(prevStatus.pid) > 1
    );

  verifyWebServiceReady(projBin, port, projEnv, {
    expectedSupPid: ensured.pid || null,
    prevStatus,
    requireFreshInstance,
  });
  return { status: action, port, ready: true };
}

/**
 * Idempotently bootstrap the Quota ledger, PATH symlinks, quota-broker skill,
 * agent MCP registrations (agy, codex, pi), Claude statusLine hook, and proj web daemon.
 */
export function runSetup({
  stateDir = null,
  skipWeb = false,
  port = null,
  homeDir = null,
  sysBin = null,
  toolDir = QUOTA_TOOL_DIR,
  env = process.env,
} = {}) {
  const resolvedHome = path.resolve(homeDir || env.HOME || os.homedir());
  const resolvedStateDir = path.resolve(
    stateDir || defaultQuotaStateDir({ ...env, HOME: resolvedHome })
  );

  const rawPort = port ?? env.QUOTA_PORT ?? 6771;
  let resolvedPort = NaN;
  if (typeof rawPort === "number") {
    resolvedPort = rawPort;
  } else if (typeof rawPort === "string" && /^\d+$/.test(rawPort.trim())) {
    resolvedPort = Number(rawPort.trim());
  }
  if (
    !Number.isInteger(resolvedPort) ||
    resolvedPort < 1 ||
    resolvedPort > 65535
  ) {
    throw usageError(`Invalid port '${rawPort}': expected integer 1..65535`);
  }

  // Phase 1: Validate state dir, existing/incoming http.env values, and <= 16 KiB size
  // completely BEFORE opening/mutating the ledger, acquiring setup.lock, or replacing http.env.
  prepareHttpEnvUpdate(resolvedStateDir, env);

  return withSetupLock(
    resolvedStateDir,
    () => {
      const httpEnvPlan = prepareHttpEnvUpdate(resolvedStateDir, env);

      // Phase 2: Open Quota ledger and durably record reload intent BEFORE replacing http.env.
      const db = openQuotaStore(resolvedStateDir);
      let httpEnvReloadPending = false;
      try {
        if (httpEnvPlan.willWriteOrUpdate) {
          setQuotaMeta(db, HTTP_ENV_RELOAD_PENDING_META_KEY, "1");
          httpEnvReloadPending = true;
        } else {
          httpEnvReloadPending =
            getQuotaMeta(db, HTTP_ENV_RELOAD_PENDING_META_KEY) === "1";
        }
      } finally {
        db.close();
      }

      // Phase 3: Atomically replace http.env ONLY after durable reload intent is recorded.
      let httpEnv = httpEnvPlan.httpEnv;
      if (httpEnvPlan.willWriteOrUpdate) {
        const writtenPath = persistHttpEnvFile(
          resolvedStateDir,
          httpEnvPlan.nextValues
        );
        httpEnv = { ...httpEnv, path: writtenPath };
      }

      const childEnv = {
        ...env,
        HOME: resolvedHome,
        CODEX_HOME: env.CODEX_HOME || path.join(resolvedHome, ".codex"),
        PI_CODING_AGENT_DIR:
          env.PI_CODING_AGENT_DIR || path.join(resolvedHome, ".pi", "agent"),
        PROJ_STATE: env.PROJ_STATE || path.join(resolvedHome, ".config", "proj"),
        QUOTA_STATE: resolvedStateDir,
      };

      const selfBin = fs.realpathSync(path.join(toolDir, "quota"));
      if ((fs.statSync(selfBin).mode & 0o777) !== 0o755) {
        fs.chmodSync(selfBin, 0o755);
      }

      const targetSysBin = sysBin || env.QUOTA_SYS_BIN || "/usr/local/bin/quota";
      const allowSudo = targetSysBin === "/usr/local/bin/quota";
      const sysLinked = symlinkForce(selfBin, targetSysBin, {
        allowSudo,
        env: childEnv,
      });
      const localBin = path.join(resolvedHome, ".local", "bin", "quota");
      const localLinked = symlinkForce(selfBin, localBin, {
        allowSudo: false,
        env: childEnv,
      });

      const quotaCmd = fs.existsSync(targetSysBin) ? targetSysBin : selfBin;
      const skill = installQuotaBrokerSkill(resolvedHome, toolDir, childEnv);
      const antigravity = configureAntigravityMcp(resolvedHome, quotaCmd);
      const codex = configureCodexMcp(quotaCmd, childEnv);
      const pi = configurePiMcp(quotaCmd, childEnv);
      const claudeStatusLine = configureClaudeStatusLine(
        resolvedHome,
        resolvedPort,
        toolDir,
        childEnv
      );

      const web = skipWeb
        ? { status: "skipped (--skip-web)", port: resolvedPort }
        : configureProjWeb(resolvedHome, quotaCmd, resolvedPort, toolDir, childEnv, {
            httpEnvNeedsReload: httpEnvReloadPending,
            stateDir: resolvedStateDir,
          });

      if (
        !skipWeb &&
        httpEnvReloadPending &&
        web.ready === true &&
        (web.status === "started" || web.status === "restarted")
      ) {
        const clearDb = openQuotaStore(resolvedStateDir);
        try {
          setQuotaMeta(clearDb, HTTP_ENV_RELOAD_PENDING_META_KEY, "0");
        } finally {
          clearDb.close();
        }
      }

      return {
        stateDir: resolvedStateDir,
        quotaBin: quotaCmd,
        sysLinked,
        localLinked,
        skill,
        mcp: {
          antigravity,
          codex: codex.status,
          pi: pi.status,
        },
        claudeStatusLine,
        httpEnv,
        web,
      };
    },
    { env }
  );
}

// Idempotent environment bootstrap for `kb`:
// vault init, PATH symlinks, researcher skill + proj manifest, MCP clients, and proj web service.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  assertStateDirOutsideVault,
  clearKbReloadPending,
  defaultKbStateDir,
  ensureVerifiedKbStateDir,
  hasKbReloadPending,
  loadKbHttpEnvFileWithMeta,
  openVerifiedKbStateDir,
  persistKbHttpEnvFile,
  serializeValidatedKbHttpEnv,
  validateKbToken,
  writeKbReloadPending,
} from "./http-env.mjs";
import { defaultKbRoot, initVault, reindexVault } from "./store.mjs";

const KB_TOOL_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  ".."
);
const FLOCK_BIN = "/usr/bin/flock";
const SETUP_LOCK_FILENAME = "setup.lock";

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

function withKbSetupLock(stateDir, fn, { env = process.env, timeoutSec = 30 } = {}) {
  const dirHandle = openVerifiedKbStateDir(stateDir, {
    createIfMissing: true,
    tightenMode: true,
  });
  let lockFd = null;
  try {
    const anchoredLock = `${dirHandle.anchorDir}/${SETUP_LOCK_FILENAME}`;
    try {
      const existingSt = fs.lstatSync(anchoredLock);
      if (existingSt.isSymbolicLink() || !existingSt.isFile()) {
        throw new Error(`Refusing non-regular setup lock: ${SETUP_LOCK_FILENAME}`);
      }
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
    }

    const openFlags =
      fs.constants.O_RDWR |
      fs.constants.O_CREAT |
      (fs.constants.O_NOFOLLOW ?? 0);
    lockFd = fs.openSync(anchoredLock, openFlags, 0o600);
    const st = fs.fstatSync(lockFd);
    if (!st.isFile()) {
      throw new Error(`Refusing non-regular setup lock: ${SETUP_LOCK_FILENAME}`);
    }
    if (
      process.platform !== "win32" &&
      typeof process.getuid === "function" &&
      st.uid !== process.getuid()
    ) {
      throw new Error("Refusing foreign setup lock owner");
    }
    if (process.platform !== "win32") {
      fs.fchmodSync(lockFd, 0o600);
    }
    execFileSync(FLOCK_BIN, ["-x", "-w", String(timeoutSec), "3"], {
      env,
      stdio: ["ignore", "ignore", "pipe", lockFd],
    });
    return fn();
  } finally {
    if (lockFd !== null) {
      try {
        fs.closeSync(lockFd);
      } catch {
        // Ignore close error on cleanup path.
      }
    }
    try {
      fs.closeSync(dirHandle.dirFd);
    } catch {
      // Ignore close error on cleanup path.
    }
  }
}

function prepareKbHttpEnvUpdate(resolvedStateDir, kbRoot, env) {
  assertStateDirOutsideVault(resolvedStateDir, kbRoot);
  ensureVerifiedKbStateDir(resolvedStateDir, { tightenMode: true });
  const existing = loadKbHttpEnvFileWithMeta(resolvedStateDir);
  const rawToken = env?.KB_MCP_TOKEN;
  const hasEnvToken = typeof rawToken === "string" && rawToken !== "";
  const prevToken =
    typeof existing.values.KB_MCP_TOKEN === "string"
      ? existing.values.KB_MCP_TOKEN
      : "";

  if (!hasEnvToken) {
    return {
      willWriteOrUpdate: false,
      httpEnv: {
        status: existing.exists ? "unchanged" : "absent",
        path: existing.path,
        authConfigured: Boolean(prevToken),
      },
      nextValues: null,
    };
  }

  const nextToken = validateKbToken(rawToken);
  const unchanged = existing.exists && nextToken === prevToken;
  if (unchanged) {
    return {
      willWriteOrUpdate: false,
      httpEnv: {
        status: "unchanged",
        path: existing.path,
        authConfigured: Boolean(nextToken),
      },
      nextValues: null,
    };
  }

  const nextValues = { KB_MCP_TOKEN: nextToken };
  serializeValidatedKbHttpEnv(nextValues);
  return {
    willWriteOrUpdate: true,
    httpEnv: {
      status: existing.exists ? "updated" : "created",
      path: existing.path,
      authConfigured: true,
    },
    nextValues,
  };
}

function commandExists(cmd, env = process.env) {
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
  } catch (err) {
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

function installResearcherSkill(homeDir, toolDir = KB_TOOL_DIR, env = process.env) {
  const skillSrcDir = path.join(toolDir, "skills", "researcher");
  if (!fs.existsSync(path.join(skillSrcDir, "SKILL.md"))) {
    throw new Error(`Missing skill source directory: ${skillSrcDir}`);
  }

  const destRoot = path.join(homeDir, ".agents", "skills");
  const destDir = path.join(destRoot, "researcher");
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
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }
    ).trim();
  } catch {
    sha = "";
  }

  const projState = env.PROJ_STATE || path.join(homeDir, ".config", "proj");
  const manifestPath = path.join(projState, "installed.tsv");
  fs.mkdirSync(projState, { recursive: true });

  const existingLines = fs.existsSync(manifestPath)
    ? fs.readFileSync(manifestPath, "utf8").split("\n").filter(Boolean)
    : [];
  const kept = existingLines.filter((line) => {
    const cols = line.split("\t");
    return !(cols[0] === "researcher" && cols[2] === "user");
  });
  kept.push(`researcher\tself\tuser\t${destDir}\t${sha}`);
  fs.writeFileSync(manifestPath, kept.join("\n") + "\n", "utf8");

  return { destDir, sha };
}

function configureAntigravityMcp(homeDir, kbCmd) {
  const cfgPath = path.join(homeDir, ".gemini", "config", "mcp_config.json");
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });

  let cfg = {};
  if (fs.existsSync(cfgPath)) {
    const raw = fs.readFileSync(cfgPath, "utf8").trim();
    if (raw) {
      cfg = JSON.parse(raw);
    }
  }
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) {
    cfg = {};
  }
  if (!cfg.mcpServers || typeof cfg.mcpServers !== "object") {
    cfg.mcpServers = {};
  }
  cfg.mcpServers.kb = {
    command: kbCmd,
    args: ["mcp"],
  };
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + "\n", "utf8");
  return cfgPath;
}

function configureCodexMcp(kbCmd, env = process.env) {
  if (!commandExists("codex", env)) return { status: "skipped (codex not found)" };
  let existing = null;
  try {
    const raw = execFileSync("codex", ["mcp", "get", "kb", "--json"], {
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    existing = JSON.parse(raw);
  } catch {
    existing = null;
  }

  const sameCmd =
    existing?.transport?.command === kbCmd &&
    Array.isArray(existing?.transport?.args) &&
    existing.transport.args.length === 1 &&
    existing.transport.args[0] === "mcp";
  if (sameCmd) {
    return { status: "already configured" };
  }

  if (existing) {
    try {
      execFileSync("codex", ["mcp", "remove", "kb"], { env, stdio: "ignore" });
    } catch {
      // Ignore removal error and let add surface any real problem.
    }
  }

  execFileSync("codex", ["mcp", "add", "kb", "--", kbCmd, "mcp"], {
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return { status: "configured" };
}

function configurePiMcp(kbCmd, env = process.env) {
  if (!commandExists("pi", env)) return { status: "skipped (pi not found)" };
  execFileSync(
    "pi",
    [
      "mcp",
      "add",
      "kb",
      "--exposure",
      "deferred",
      "--description",
      "Search and record verified research notes in the environment Knowledge Base",
      "--",
      kbCmd,
      "mcp",
    ],
    { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
  );
  return { status: "configured" };
}

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function resolveStatePath(envKey, defaultRel, projState, env = process.env) {
  const cur = env[envKey];
  if (!cur) return path.join(projState, defaultRel);
  const absState = path.resolve(projState);
  const absCur = path.resolve(cur);
  if (absCur === absState || absCur.startsWith(absState + path.sep)) {
    return cur;
  }
  return path.join(projState, defaultRel);
}

function checkKbHealthSync(port) {
  try {
    execFileSync(
      process.execPath,
      [
        "-e",
        `const http=require("node:http");const req=http.get({host:"127.0.0.1",port:${Number(port)},path:"/health"},res=>{let b="";res.on("data",d=>b+=d);res.on("end",()=>{try{const j=JSON.parse(b);process.exit(res.statusCode===200&&j&&j.ok===true?0:1)}catch{process.exit(1)}})});req.on("error",()=>process.exit(1));req.setTimeout(1000,()=>{req.destroy();process.exit(1)});`,
      ],
      { timeout: 2000, stdio: ["ignore", "pipe", "pipe"] }
    );
    return true;
  } catch {
    return false;
  }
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

export function verifyProcessOwnsListener(supPid, childPid, port) {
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

  const portHex = port.toString(16).toUpperCase().padStart(4, "0");
  const listeningInodes = new Set();
  for (const procNet of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    try {
      const lines = fs.readFileSync(procNet, "utf8").split("\n").slice(1);
      for (const line of lines) {
        const cols = line.trim().split(/\s+/);
        if (cols.length < 10) continue;
        if (cols[3] !== "0A") continue;
        if (!cols[1] || !cols[1].includes(":")) continue;
        const lport = cols[1].slice(cols[1].lastIndexOf(":") + 1).toUpperCase();
        if (lport !== portHex) continue;
        if (Number(cols[7]) !== myUid) continue;
        if (/^\d+$/.test(cols[9]) && Number(cols[9]) > 0) {
          listeningInodes.add(cols[9]);
        }
      }
    } catch {
      // Ignore absent tcp6 or unreadable proc file; require non-empty inodes below.
    }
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

function verifyWebServiceReady(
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
    const raw = execFileSync(projBin, ["web", "status", "kb-mcp", "--json"], {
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
        `kb-mcp failed to stay running on port ${port} (status: ${st?.status || "unknown"})`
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

    if (readyState && verifyProcessOwnsListener(supPid, childPid, Number(port))) {
      if (checkKbHealthSync(port)) {
        return { pid: st.pid, child_pid: st.child_pid, ready: true };
      }
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `kb-mcp did not become ready on port ${port} within ${timeoutMs}ms (status: ${st.status}, supervisor_state: ${st.supervisor_state || "unknown"})`
      );
    }
    sleepMs(100);
  }
}

function configureProjWeb(
  homeDir,
  kbCmd,
  port,
  toolDir = KB_TOOL_DIR,
  kbRoot = defaultKbRoot(),
  { reload = false, stateDir = null, env = process.env } = {}
) {
  const repoProj = path.resolve(toolDir, "..", "proj", "proj");
  const projBin = fs.existsSync(repoProj)
    ? repoProj
    : commandExists("proj")
      ? "proj"
      : null;
  if (!projBin) return { status: "skipped (proj not found)" };

  const projState = env.PROJ_STATE || path.join(homeDir, ".config", "proj");
  const projCache = env.PROJ_CACHE || path.join(homeDir, ".cache", "proj");
  const projEnv = {
    ...env,
    HOME: homeDir,
    KB_ROOT: kbRoot,
    PROJ_STATE: projState,
    PROJ_CACHE: projCache,
    PROJ_SOURCES_FILE: resolveStatePath("PROJ_SOURCES_FILE", "sources.tsv", projState, env),
    PROJ_MANIFEST: resolveStatePath("PROJ_MANIFEST", "installed.tsv", projState, env),
    PROJ_WEB_REGISTRY: resolveStatePath("PROJ_WEB_REGISTRY", "web.tsv", projState, env),
    PROJ_WEB_LOGS: resolveStatePath("PROJ_WEB_LOGS", "web-logs", projState, env),
    PROJ_WEB_RUN: resolveStatePath("PROJ_WEB_RUN", "web-run", projState, env),
    PROJ_WEB_LOCK: resolveStatePath("PROJ_WEB_LOCK", "web.lock", projState, env),
    PROJ_WEB_START_WAIT_MS: env.PROJ_WEB_START_WAIT_MS || "5000",
  };
  delete projEnv.KB_MCP_TOKEN;

  let prevStatus = null;
  try {
    const prevRaw = execFileSync(projBin, ["web", "status", "kb-mcp", "--json"], {
      env: projEnv,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    prevStatus = prevRaw ? JSON.parse(prevRaw) : null;
  } catch {
    prevStatus = null;
  }

  const canonicalDefaultVault = canonicalPath("/workspaces/projects/personal/knowledge");
  const canonicalResolvedVault = canonicalPath(kbRoot);
  const rootArgs =
    canonicalResolvedVault !== canonicalDefaultVault
      ? ["--root", shellSafeArg(canonicalResolvedVault)]
      : [];

  const canonicalDefaultStateDir = canonicalPath(path.join(homeDir, ".config", "kb"));
  const canonicalResolvedStateDir = stateDir
    ? canonicalPath(stateDir)
    : canonicalDefaultStateDir;
  const stateDirArgs =
    canonicalResolvedStateDir !== canonicalDefaultStateDir
      ? ["--state-dir", shellSafeArg(canonicalResolvedStateDir)]
      : [];

  const serveArgs = [
    kbCmd,
    "serve",
    "--port",
    String(port),
    ...rootArgs,
    ...stateDirArgs,
  ];
  const desiredCmd = serveArgs.join(" ");
  const specChanged = Boolean(
    prevStatus &&
      (String(prevStatus.port) !== String(port) || prevStatus.command !== desiredCmd)
  );

  const ensureArgs = [
    "web",
    "ensure",
    "kb-mcp",
    String(port),
    "--respect-stopped",
    "--json",
    ...(reload ? ["--reload"] : []),
    "--",
    ...serveArgs,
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
        `Cannot start kb-mcp on port ${port}: port-conflict with unmanaged listener`
      );
    }
    if (/did not become ready|failed to stay running/i.test(stderrText)) {
      throw new Error(
        `kb-mcp did not become ready on port ${port}: ${stderrText.trim()}`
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
      `kb-mcp failed to become ready on port ${port} (status: ${ensured?.status || "unknown"})`
    );
  }

  const requireFreshInstance =
    (reload || specChanged) &&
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

function isGitHubShorthand(remote) {
  return (
    /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9_.-]+(?:\.git)?$/.test(remote) &&
    !fs.existsSync(remote)
  );
}

function isGitHubRemote(remote) {
  return (
    isGitHubShorthand(remote) ||
    /^git@github\.com:[^/\s]+\/[^/\s]+(?:\.git)?\/?$/i.test(remote) ||
    /^(?:https?:\/\/|ssh:\/\/git@)github\.com\/[^/\s]+\/[^/\s]+(?:\.git)?\/?$/i.test(
      remote
    )
  );
}

function isGhAuthenticated(env) {
  if (!commandExists("gh")) return false;
  try {
    execFileSync("gh", ["auth", "status"], { env, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/**
 * Clone KB_REMOTE into an absent or empty target directory before initVault
 * so existing vault history and files are preserved without an orphan commit.
 */
function cloneVaultIfNeeded(kbRoot, kbRemote, env = process.env) {
  const remote = String(kbRemote || "").trim();
  if (!remote) return false;

  const root = path.resolve(kbRoot);
  if (fs.existsSync(path.join(root, ".git"))) {
    return false;
  }

  const existed = fs.existsSync(root);
  if (existed) {
    if (!fs.statSync(root).isDirectory()) {
      throw new Error(`Cannot clone KB_REMOTE (${remote}): ${root} is not a directory`);
    }
    if (fs.readdirSync(root).length > 0) {
      throw new Error(
        `Cannot clone KB_REMOTE (${remote}) into non-empty directory without .git: ${root}`
      );
    }
  } else {
    fs.mkdirSync(path.dirname(root), { recursive: true });
  }

  const cloneEnv = {
    ...env,
    GIT_TERMINAL_PROMPT: "0",
    GH_PROMPT_DISABLED: "1",
  };

  try {
    if (isGitHubRemote(remote) && isGhAuthenticated(cloneEnv)) {
      execFileSync("gh", ["repo", "clone", remote, root], {
        env: cloneEnv,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      return true;
    }

    const gitTarget = isGitHubShorthand(remote)
      ? `https://github.com/${remote}`
      : remote;
    execFileSync("git", ["clone", "--", gitTarget, root], {
      env: cloneEnv,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return true;
  } catch (err) {
    if (!existed && fs.existsSync(root)) {
      fs.rmSync(root, { recursive: true, force: true });
    }
    const detail = err.stderr?.toString().trim() || err.message;
    throw new Error(`Failed to clone KB_REMOTE (${remote}) into ${root}: ${detail}`);
  }
}

/**
 * Idempotently bootstrap the Knowledge Base, symlinks, researcher skill,
 * agent MCP registrations (agy, codex, pi), and proj web daemon.
 */
export function runSetup({
  kbRoot = defaultKbRoot(),
  skipWeb = false,
  reload = false,
  port = null,
  kbRemote = null,
  homeDir = null,
  sysBin = "/usr/local/bin/kb",
  toolDir = KB_TOOL_DIR,
  stateDir = null,
  env = process.env,
} = {}) {
  const resolvedHome = path.resolve(homeDir || env.HOME || os.homedir());
  const resolvedStateDir = path.resolve(stateDir || defaultKbStateDir(env, resolvedHome));
  const resolvedPort = Number(port ?? env.KB_PORT ?? 6770);
  const resolvedKbRemote = kbRemote ?? env.KB_REMOTE ?? "";

  // Phase 1: Validate containment, existing/incoming http.env, and token BEFORE mutating disk.
  prepareKbHttpEnvUpdate(resolvedStateDir, kbRoot, env);

  const cloned = cloneVaultIfNeeded(kbRoot, resolvedKbRemote, env);
  const vault = initVault(kbRoot);
  if (cloned) {
    reindexVault(vault);
  }

  return withKbSetupLock(
    resolvedStateDir,
    () => {
      const httpEnvPlan = prepareKbHttpEnvUpdate(resolvedStateDir, vault, env);

      // Phase 2: Durably record write-ahead reload intent BEFORE replacing http.env.
      let httpEnvReloadPending = false;
      if (httpEnvPlan.willWriteOrUpdate) {
        writeKbReloadPending(resolvedStateDir);
        httpEnvReloadPending = true;
      } else {
        httpEnvReloadPending = hasKbReloadPending(resolvedStateDir);
      }

      // Phase 3: Atomically persist 0600 http.env ONLY after reload marker is durable.
      let httpEnv = httpEnvPlan.httpEnv;
      if (httpEnvPlan.willWriteOrUpdate) {
        const writtenPath = persistKbHttpEnvFile(resolvedStateDir, httpEnvPlan.nextValues);
        httpEnv = { ...httpEnv, path: writtenPath };
      }

      const selfBin = fs.realpathSync(path.join(toolDir, "kb"));
      if ((fs.statSync(selfBin).mode & 0o777) !== 0o755) {
        fs.chmodSync(selfBin, 0o755);
      }

      const sysLinked = symlinkForce(selfBin, sysBin, {
        allowSudo: true,
        env,
      });
      const localBin = path.join(resolvedHome, ".local", "bin", "kb");
      symlinkForce(selfBin, localBin, { env });

      const kbCmd = fs.existsSync(sysBin) ? sysBin : selfBin;
      const skill = installResearcherSkill(resolvedHome, toolDir, env);
      const antigravity = configureAntigravityMcp(resolvedHome, kbCmd);
      const codex = configureCodexMcp(kbCmd, env);
      const pi = configurePiMcp(kbCmd, env);
      const web = skipWeb
        ? { status: "skipped (--skip-web)" }
        : configureProjWeb(resolvedHome, kbCmd, resolvedPort, toolDir, vault, {
            reload: reload || httpEnvReloadPending,
            stateDir: resolvedStateDir,
            env,
          });

      if (
        !skipWeb &&
        web &&
        web.status !== "stopped" &&
        web.ready === true &&
        httpEnvReloadPending
      ) {
        clearKbReloadPending(resolvedStateDir);
      }

      return {
        vault,
        state_dir: resolvedStateDir,
        http_env: {
          status: httpEnv.status,
          path: httpEnv.path,
          auth_configured: httpEnv.authConfigured,
        },
        kbBin: kbCmd,
        sysLinked,
        skill,
        mcp: {
          antigravity,
          codex: codex.status,
          pi: pi.status,
        },
        web,
      };
    },
    { env }
  );
}

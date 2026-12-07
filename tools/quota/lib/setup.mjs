// Idempotent environment bootstrap for `quota`:
// ledger init, PATH symlinks, quota-broker skill + proj manifest, and MCP client registration.

import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validateAuthTokenConfig } from "./http.mjs";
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

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isLoopbackPortOccupiedSync(port) {
  try {
    execFileSync(
      process.execPath,
      [
        "-e",
        `const net=require("node:net");const p=${Number(port)};const probe=(h)=>new Promise((r)=>{const s=net.createConnection({host:h,port:p});let done=false;const fin=(v)=>{if(done)return;done=true;try{s.destroy()}catch{}r(v)};s.setTimeout(250,()=>fin(false));s.on("connect",()=>fin(true));s.on("error",()=>fin(false))});Promise.all([probe("127.0.0.1"),probe("::1")]).then((rs)=>process.exit(rs.some(Boolean)?0:1));`,
      ],
      { timeout: 1500, stdio: ["ignore", "ignore", "ignore"] }
    );
    return true;
  } catch {
    return false;
  }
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

function checkQuotaHealthSync(port) {
  try {
    execFileSync(
      process.execPath,
      [
        "-e",
        `const http=require("node:http");const req=http.get({host:"127.0.0.1",port:${Number(port)},path:"/health"},res=>{let b="";res.on("data",d=>b+=d);res.on("end",()=>{try{const j=JSON.parse(b);process.exit(res.statusCode===200&&j&&j.ok===true&&j.service==="quota-mcp"?0:1)}catch{process.exit(1)}})});req.on("error",()=>process.exit(1));req.setTimeout(1000,()=>{req.destroy();process.exit(1)});`,
      ],
      { timeout: 2000, stdio: ["ignore", "pipe", "pipe"] }
    );
    return true;
  } catch {
    return false;
  }
}

function verifyWebServiceReady(projBin, port, projEnv, { timeoutMs = 3000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const raw = execFileSync(projBin, ["web", "status", "quota-mcp", "--json"], {
      env: projEnv,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    const st = raw ? JSON.parse(raw) : null;
    if (!st || st.status !== "running") {
      throw new Error(
        `quota-mcp failed to stay running on port ${port} (status: ${st?.status || "unknown"})`
      );
    }
    if (checkQuotaHealthSync(port)) {
      return { pid: st.pid, ready: true };
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `quota-mcp did not become ready on port ${port} within ${timeoutMs}ms`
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
  { httpEnvNeedsReload = false } = {}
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
  };
  delete projEnv.QUOTA_HTTP_TOKEN;
  delete projEnv.QUOTA_ALLOWED_HOSTS;

  const readAllRegistered = () => {
    const regRaw = execFileSync(projBin, ["web", "registered", "--json"], {
      env: projEnv,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    return regRaw ? JSON.parse(regRaw) : [];
  };

  const readActiveListeners = () => {
    try {
      const listRaw = execFileSync(projBin, ["web", "list", "--json"], {
        env: projEnv,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
      return listRaw ? JSON.parse(listRaw) : [];
    } catch {
      return [];
    }
  };

  const registeredEntries = readAllRegistered();
  let existing = registeredEntries.find((e) => e.name === "quota-mcp");
  const desiredCmd = `${quotaCmd} serve --port ${port} --host 127.0.0.1`;

  // Pre-check target port occupancy BEFORE touching or removing any healthy existing service.
  const otherRegistered = registeredEntries.find(
    (e) => e.name !== "quota-mcp" && String(e.port) === String(port)
  );
  if (otherRegistered) {
    throw new Error(
      `Cannot start quota-mcp on port ${port}: port-conflict with registered service '${otherRegistered.name}'`
    );
  }

  const targetNeedsBind =
    !existing ||
    String(existing.port) !== String(port) ||
    existing.status !== "running";

  if (targetNeedsBind) {
    if (
      existing &&
      existing.status === "port-conflict" &&
      String(existing.port) === String(port)
    ) {
      throw new Error(
        `Cannot start quota-mcp on port ${port}: port-conflict with unmanaged listener`
      );
    }
    const activeListeners = readActiveListeners();
    const listedConflict = activeListeners.some(
      (entry) => String(entry.port) === String(port)
    );
    if (listedConflict || isLoopbackPortOccupiedSync(port)) {
      throw new Error(
        `Cannot start quota-mcp on port ${port}: port-conflict with unmanaged listener`
      );
    }
  }

  if (existing && (existing.command !== desiredCmd || String(existing.port) !== String(port))) {
    execFileSync(projBin, ["web", "rm", "quota-mcp", "--yes"], {
      env: projEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    existing = null;
  }

  if (!existing) {
    try {
      execFileSync(
        projBin,
        [
          "web",
          "start",
          "quota-mcp",
          String(port),
          "--",
          quotaCmd,
          "serve",
          "--port",
          String(port),
          "--host",
          "127.0.0.1",
        ],
        { env: projEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
      );
    } catch (err) {
      const stderrText = String(err?.stderr || "");
      if (/already in use|port-conflict/i.test(stderrText)) {
        throw new Error(
          `Cannot start quota-mcp on port ${port}: port-conflict with unmanaged listener`
        );
      }
      throw err;
    }
    verifyWebServiceReady(projBin, port, projEnv);
    return { status: "started", port };
  }

  if (existing.status === "port-conflict") {
    throw new Error(
      `Cannot start quota-mcp on port ${port}: port-conflict with unmanaged listener`
    );
  }

  if (existing.status === "running" && !httpEnvNeedsReload) {
    verifyWebServiceReady(projBin, port, projEnv);
    return { status: "running", port };
  }

  try {
    execFileSync(projBin, ["web", "restart", "quota-mcp"], {
      env: projEnv,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    const stderrText = String(err?.stderr || "");
    if (/already in use|port-conflict/i.test(stderrText)) {
      throw new Error(
        `Cannot start quota-mcp on port ${port}: port-conflict with unmanaged listener`
      );
    }
    throw err;
  }
  verifyWebServiceReady(projBin, port, projEnv);
  return { status: "restarted", port };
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
  // completely BEFORE opening/mutating the ledger or replacing http.env.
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
      });

  if (
    !skipWeb &&
    httpEnvReloadPending &&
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
}

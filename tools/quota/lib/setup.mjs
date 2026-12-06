// Idempotent environment bootstrap for `quota`:
// ledger init, PATH symlinks, quota-broker skill + proj manifest, and MCP client registration.

import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertSafeRegularPath,
  defaultQuotaStateDir,
  openQuotaStore,
} from "./store.mjs";

const QUOTA_TOOL_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  ".."
);
const MAX_MCP_CONFIG_BYTES = 1024 * 1024;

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

/**
 * Idempotently bootstrap the Quota ledger, PATH symlinks, quota-broker skill,
 * and agent MCP registrations (agy, codex, pi) without starting Phase 3 web daemons.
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

  // Ensure Quota ledger is initialized and migrated cleanly.
  const db = openQuotaStore(resolvedStateDir);
  db.close();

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

  // Phase 3 web dashboard (:6771) does not exist yet (#28); succeed safely without
  // attempting to start a missing web server or touching live daemons.
  const web = skipWeb
    ? { status: "skipped (--skip-web)", port: resolvedPort }
    : {
        status: "skipped (Phase 3 web dashboard not yet implemented)",
        port: resolvedPort,
      };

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
    web,
  };
}

// Idempotent environment bootstrap for `kb`:
// vault init, PATH symlinks, researcher skill + proj manifest, MCP clients, and proj web service.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { defaultKbRoot, initVault, reindexVault } from "./store.mjs";

const KB_TOOL_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  ".."
);

function commandExists(cmd) {
  try {
    execFileSync("which", [cmd], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function symlinkForce(target, linkPath, { allowSudo = false } = {}) {
  try {
    fs.mkdirSync(path.dirname(linkPath), { recursive: true });
    execFileSync("ln", ["-sf", target, linkPath], { stdio: "pipe" });
    return true;
  } catch (err) {
    if (!allowSudo || !commandExists("sudo")) return false;
    try {
      execFileSync("sudo", ["-n", "ln", "-sf", target, linkPath], {
        stdio: "pipe",
      });
      return true;
    } catch {
      return false;
    }
  }
}

function installResearcherSkill(homeDir) {
  const skillSrcDir = path.join(KB_TOOL_DIR, "skills", "researcher");
  if (!fs.existsSync(path.join(skillSrcDir, "SKILL.md"))) {
    throw new Error(`Missing skill source directory: ${skillSrcDir}`);
  }

  const destRoot = path.join(homeDir, ".agents", "skills");
  const destDir = path.join(destRoot, "researcher");
  fs.mkdirSync(destRoot, { recursive: true });
  fs.rmSync(destDir, { recursive: true, force: true });
  fs.cpSync(skillSrcDir, destDir, { recursive: true });

  // Compute source SHA matching tools/proj/lib.sh skill_install_dir semantics.
  const repoRoot = path.resolve(KB_TOOL_DIR, "..", "..");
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

  const projState = process.env.PROJ_STATE || path.join(homeDir, ".config", "proj");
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

function configureCodexMcp(kbCmd) {
  if (!commandExists("codex")) return { status: "skipped (codex not found)" };
  let existing = null;
  try {
    const raw = execFileSync("codex", ["mcp", "get", "kb", "--json"], {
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
      execFileSync("codex", ["mcp", "remove", "kb"], { stdio: "ignore" });
    } catch {
      // Ignore removal error and let add surface any real problem.
    }
  }

  execFileSync("codex", ["mcp", "add", "kb", "--", kbCmd, "mcp"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return { status: "configured" };
}

function configurePiMcp(kbCmd) {
  if (!commandExists("pi")) return { status: "skipped (pi not found)" };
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
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
  );
  return { status: "configured" };
}

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function spawnDetachedWebService(homeDir, kbCmd, port, checkFn) {
  const projState = process.env.PROJ_STATE || path.join(homeDir, ".config", "proj");
  const logDir = path.join(projState, "web-logs");
  fs.mkdirSync(logDir, { recursive: true });
  const logPath = path.join(logDir, "kb-mcp.log");
  const logFd = fs.openSync(logPath, "a");
  try {
    const child = spawn(kbCmd, ["serve", "--port", String(port)], {
      detached: true,
      stdio: ["ignore", logFd, logFd],
    });
    child.unref();
  } finally {
    fs.closeSync(logFd);
  }
  for (let i = 0; i < 20; i++) {
    sleepMs(100);
    if (checkFn()?.status === "running") return true;
  }
  return false;
}

function configureProjWeb(homeDir, kbCmd, port) {
  const repoProj = path.resolve(KB_TOOL_DIR, "..", "proj", "proj");
  const projBin = fs.existsSync(repoProj)
    ? repoProj
    : commandExists("proj")
      ? "proj"
      : null;
  if (!projBin) return { status: "skipped (proj not found)" };

  const readRegistered = () => {
    const regRaw = execFileSync(projBin, ["web", "registered", "--json"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    const entries = regRaw ? JSON.parse(regRaw) : [];
    return entries.find((e) => e.name === "kb-mcp");
  };

  let existing = readRegistered();
  const desiredCmd = `${kbCmd} serve --port ${port}`;

  if (existing && (existing.command !== desiredCmd || String(existing.port) !== String(port))) {
    execFileSync(projBin, ["web", "rm", "kb-mcp", "--yes"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    existing = null;
  }

  if (!existing) {
    // Register in proj's web.tsv via `proj web start`, then ensure it runs in a
    // detached session (`setsid`) so it survives parent PTY/process-group exit.
    execFileSync(
      projBin,
      ["web", "start", "kb-mcp", String(port), "--", kbCmd, "serve", "--port", String(port)],
      { stdio: ["ignore", "pipe", "pipe"] }
    );
    execFileSync(projBin, ["web", "stop", "kb-mcp"], {
      stdio: ["ignore", "ignore", "ignore"],
    });
    spawnDetachedWebService(homeDir, kbCmd, port, readRegistered);
    return { status: "started", port };
  }

  if (existing.status === "running") {
    return { status: "running", port };
  }

  spawnDetachedWebService(homeDir, kbCmd, port, readRegistered);
  return { status: "restarted", port };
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
function cloneVaultIfNeeded(kbRoot, kbRemote) {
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
    ...process.env,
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
  port = Number(process.env.KB_PORT || 6770),
  kbRemote = process.env.KB_REMOTE || "",
  homeDir = os.homedir(),
  sysBin = "/usr/local/bin/kb",
} = {}) {
  const cloned = cloneVaultIfNeeded(kbRoot, kbRemote);
  const vault = initVault(kbRoot);
  if (cloned) {
    reindexVault(vault);
  }

  const selfBin = fs.realpathSync(path.join(KB_TOOL_DIR, "kb"));
  fs.chmodSync(selfBin, 0o755);

  const sysLinked = symlinkForce(selfBin, sysBin, {
    allowSudo: true,
  });
  const localBin = path.join(homeDir, ".local", "bin", "kb");
  symlinkForce(selfBin, localBin);

  const kbCmd = fs.existsSync(sysBin) ? sysBin : selfBin;
  const skill = installResearcherSkill(homeDir);
  const antigravity = configureAntigravityMcp(homeDir, kbCmd);
  const codex = configureCodexMcp(kbCmd);
  const pi = configurePiMcp(kbCmd);
  const web = skipWeb ? { status: "skipped (--skip-web)" } : configureProjWeb(homeDir, kbCmd, port);

  return {
    vault,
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
}

#!/usr/bin/env -S node --no-warnings
// 100% offline hermetic fixture unit & CLI suite for tools/quota.

import assert from "node:assert/strict";
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { DatabaseSync } from "node:sqlite";
import { formatStatusTable, parseQuotaArgs } from "./bin/quota.mjs";
import { collectAntigravity } from "./lib/adapters/antigravity.mjs";
import {
  collectApiBalanceProvider,
  projectMonthlyCapWindow,
} from "./lib/adapters/api-balance.mjs";
import {
  CLAUDE_STATUSLINE_FILENAME,
  MAX_CLAUDE_STATUSLINE_AGE_MS,
  collectClaude,
  ingestClaudeStatusLine,
  readClaudeStatusLineCache,
  sanitizeClaudeStatusLinePayload,
} from "./lib/adapters/claude.mjs";
import {
  CODEX_RPC_MAX_STDOUT_BYTES,
  CodexUsageApiKeyAuthError,
  collectCodexRpc,
} from "./lib/adapters/codex-rpc.mjs";
import {
  COPILOT_GH_ARGS,
  collectCopilotGh,
  parseCopilotUserPayload,
  parseHttpIncludeOutput,
} from "./lib/adapters/copilot-gh.mjs";
import {
  KIMI_API_KEY_ARGS,
  KIMI_AUTH_CHECK_ARGS,
  KIMI_BEARER_TOKEN_ARGS,
  collectKimi,
  kimiWindowToMinutes,
  mapKimiUsagePayload,
} from "./lib/adapters/kimi.mjs";
import {
  classifyQuotaErrorText,
  discoverSessionFiles,
  extractLineSignals,
  syncSessionLogs,
} from "./lib/adapters/session-logs.mjs";
import {
  applyPoolLatches,
  collectQuota,
} from "./lib/cache.mjs";
import {
  MAX_HTTP_ENV_BYTES,
  formatHttpEnvText,
  loadHttpEnvFile,
  loadHttpEnvFileWithMeta,
  parseHttpEnvText,
  persistHttpEnvFile,
  validateAllowedHostsConfig,
} from "./lib/http-env.mjs";
import {
  AUTH_RATE_LIMIT_MAX_FAILURES,
  AUTH_RATE_LIMIT_WINDOW_MS,
  DEFAULT_QUOTA_HOST,
  MAX_AUTH_LOGIN_BODY_BYTES,
  MAX_MCP_HTTP_BODY_BYTES,
  MAX_STATUSLINE_BODY_BYTES,
  classifyHttpLiveness,
  createHttpServer,
  isAllowedHostHeader,
  isAllowedOrigin,
  logServeEvent,
  normalizeAllowlistedErrorCode,
  runHttpServer,
  sanitizeHttpMcpReply,
} from "./lib/http.mjs";
import {
  MAX_MCP_LINE_BYTES,
  MAX_MCP_PAUSE_BYTES,
  MAX_MCP_QUEUED_BYTES,
  QUOTA_VERSION,
  handleMcpMessage,
  runStdioServer,
} from "./lib/mcp.mjs";
import {
  COLD_START_PRIORS,
  SHRINKAGE_K,
  calibratePoolTaskDelta,
  computeP75,
  evaluateGate1,
  evaluateRecommendation,
  getQuotaHistory,
  recommendQuota,
  recordRunFinish,
  recordRunStart,
  validateTaskRole,
  validateTaskSize,
} from "./lib/router.mjs";
import {
  isQuotaManagedStatusLine,
  probeHttpLivenessSync,
  runSetup,
  verifyProcessOwnsLoopbackListener,
  verifyWebServiceReady,
} from "./lib/setup.mjs";
import {
  SCHEMA_VERSION,
  canonicalizeTelemetryModel,
  canonicalizeTelemetryPoolId,
  canonicalizeTelemetryProvider,
  clearPoolLatch,
  countTelemetryRows,
  getLogCursor,
  getPoolActivityMap,
  getQuotaConfigValue,
  getQuotaMeta,
  insertTelemetryRows,
  listActivePoolLatches,
  openQuotaStore,
  readQuotaConfig,
  recordCollectorResult,
  setQuotaConfigValue,
  upsertPoolLatch,
  upsertPoolSuccessActivity,
  withQuotaStore,
} from "./lib/store.mjs";
import { renderDashboardHtml, renderLoginHtml, serializeSafeJson } from "./lib/ui.mjs";

const execFileAsync = promisify(execFile);
const QUOTA_DIR = path.dirname(fileURLToPath(import.meta.url));
const QUOTA_BIN = path.join(QUOTA_DIR, "quota");

const EXCLUDED_PROVIDER_BINS = Object.freeze([
  "codex",
  "agy",
  "antigravity",
  "gh",
  "claude",
  "pi",
  "proj",
  "orca",
]);

const FIXTURE_SYS_UTILITIES = Object.freeze([
  "bash",
  "sh",
  "flock",
  "curl",
  "env",
  "which",
  "git",
  "ln",
  "chmod",
  "mkdir",
  "mkfifo",
  "rm",
  "mv",
  "cp",
  "cat",
  "head",
  "tail",
  "tr",
  "date",
  "mktemp",
  "grep",
  "sed",
  "awk",
  "jq",
  "ss",
  "lsof",
  "ps",
  "kill",
  "sleep",
  "setsid",
  "nohup",
  "cut",
  "sort",
  "uniq",
  "wc",
  "dirname",
  "basename",
  "readlink",
  "realpath",
  "touch",
  "stat",
  "uname",
  "id",
  "printf",
  "true",
  "false",
  "test",
  "[",
  "tee",
  "xargs",
  "find",
  "rsync",
  "python3",
  "timeout",
  "pgrep",
  "pkill",
  "stty",
  "tput",
]);

const HOST_SYS_SEARCH_DIRS = Object.freeze(["/usr/local/bin", "/usr/bin", "/bin"]);

let activeFixtureSysBin = null;

function createFixtureSysBin() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "quota-sysbin-"));
  fs.symlinkSync(process.execPath, path.join(dir, "node"));
  for (const cmd of FIXTURE_SYS_UTILITIES) {
    if (EXCLUDED_PROVIDER_BINS.includes(cmd)) continue;
    for (const searchDir of HOST_SYS_SEARCH_DIRS) {
      const candidate = path.join(searchDir, cmd);
      if (fs.existsSync(candidate)) {
        fs.symlinkSync(candidate, path.join(dir, cmd));
        break;
      }
    }
  }
  return dir;
}

const DECOY_SECRETS = [
  "DECOY_CODEX_AUTH_SECRET_991",
  "DECOY_CLAUDE_CRED_SECRET_992",
  "DECOY_PI_AUTH_SECRET_993",
  "DECOY_ORCA_SECRET_994",
];

async function runTest(name, fn) {
  try {
    await fn();
    process.stdout.write(`ok - ${name}\n`);
  } catch (err) {
    process.stderr.write(`FAIL - ${name}\n`);
    throw err;
  }
}

async function withSandbox(fn) {
  if (!activeFixtureSysBin) {
    throw new Error("Fixture system bin directory not initialized");
  }
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "quota-test-"));
  const homeDir = path.join(sandbox, "home");
  const stateDir = path.join(sandbox, "quota-state");
  const binDir = path.join(sandbox, "bin");
  const projRoot = path.join(sandbox, "projects");
  const projState = path.join(sandbox, "proj-state");
  const projCache = path.join(sandbox, "proj-cache");
  const kbRoot = path.join(sandbox, "kb");
  const sysBin = path.join(sandbox, "sys-bin", "quota");

  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(path.join(homeDir, ".codex"), { recursive: true });
  fs.mkdirSync(path.join(homeDir, ".claude"), { recursive: true });
  fs.mkdirSync(path.join(homeDir, ".pi", "agent"), { recursive: true });
  fs.mkdirSync(path.join(homeDir, ".config", "gh"), { recursive: true });
  fs.mkdirSync(path.join(homeDir, ".config", "orca"), { recursive: true });

  // Decoy credential files that tools/quota must never read or leak.
  fs.writeFileSync(
    path.join(homeDir, ".codex", "auth.json"),
    JSON.stringify({ OPENAI_API_KEY: DECOY_SECRETS[0] }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(homeDir, ".claude", ".credentials.json"),
    JSON.stringify({ claudeAiOauth: { accessToken: DECOY_SECRETS[1] } }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(homeDir, ".pi", "agent", "auth.json"),
    JSON.stringify({ anthropic: { key: DECOY_SECRETS[2] } }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(homeDir, ".config", "orca", "secret.json"),
    JSON.stringify({ pairingSecret: DECOY_SECRETS[3] }),
    "utf8"
  );

  const env = {
    PATH: `${binDir}:${activeFixtureSysBin}`,
    HOME: homeDir,
    CODEX_HOME: path.join(homeDir, ".codex"),
    CLAUDE_CONFIG_DIR: path.join(homeDir, ".claude"),
    PI_CODING_AGENT_DIR: path.join(homeDir, ".pi", "agent"),
    GH_CONFIG_DIR: path.join(homeDir, ".config", "gh"),
    QUOTA_STATE: stateDir,
    QUOTA_SYS_BIN: sysBin,
    PROJ_ROOT: projRoot,
    PROJ_STATE: projState,
    PROJ_CACHE: projCache,
    KB_ROOT: kbRoot,
    GIT_TERMINAL_PROMPT: "0",
    TZ: "UTC",
  };

  const isolatedKeys = [
    "PATH",
    "HOME",
    "CODEX_HOME",
    "CLAUDE_CONFIG_DIR",
    "PI_CODING_AGENT_DIR",
    "GH_CONFIG_DIR",
    "QUOTA_STATE",
    "QUOTA_SYS_BIN",
    "QUOTA_NODE_BIN",
    "PROJ_ROOT",
    "PROJ_STATE",
    "PROJ_CACHE",
    "KB_ROOT",
    "GIT_TERMINAL_PROMPT",
    "DEEPSEEK_API_KEY",
    "OPENROUTER_API_KEY",
    "KIMI_CODE_API_KEY",
    "KIMI_CODE_BASE_URL",
    "CLAUDE_OAUTH_ACCESS_TOKEN",
    "QUOTA_PORT",
    "QUOTA_HOST",
    "QUOTA_HTTP_TOKEN",
    "QUOTA_ALLOWED_HOSTS",
    "GH_HOST",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "CURL_HOME",
  ];
  const prevProcessEnv = Object.fromEntries(
    isolatedKeys.map((k) => [k, process.env[k]])
  );
  for (const k of isolatedKeys) {
    if (env[k] === undefined) delete process.env[k];
    else process.env[k] = env[k];
  }

  try {
    return await fn({
      sandbox,
      homeDir,
      stateDir,
      binDir,
      projState,
      sysBin,
      env,
    });
  } finally {
    for (const k of isolatedKeys) {
      if (prevProcessEnv[k] === undefined) delete process.env[k];
      else process.env[k] = prevProcessEnv[k];
    }
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
}

function writeExecutable(filePath, content) {
  fs.writeFileSync(filePath, content, { encoding: "utf8", mode: 0o755 });
}

function assertDbFreeOfStrings(stateDir, forbiddenStrings) {
  const dbPath = path.join(stateDir, "quota.sqlite");
  const db = openQuotaStore(stateDir);
  try {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally {
    db.close();
  }
  for (const suffix of ["", "-wal", "-shm"]) {
    const target = `${dbPath}${suffix}`;
    if (!fs.existsSync(target)) continue;
    const raw = fs.readFileSync(target);
    for (const needle of forbiddenStrings) {
      assert.equal(
        raw.includes(Buffer.from(needle, "utf8")),
        false,
        `Forbidden string '${needle}' found in ${path.basename(target)}`
      );
    }
  }
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== "ESRCH";
  }
}

async function run() {
  activeFixtureSysBin = createFixtureSysBin();
  try {
    // 0. Hermetic PATH exclusion: isolated test PATH must never resolve real provider CLIs
    await runTest("harness: isolated fixture PATH excludes real host provider binaries", async () => {
      await withSandbox(async ({ env }) => {
        for (const cmd of EXCLUDED_PROVIDER_BINS) {
          assert.throws(
            () => execFileSync("which", [cmd], { env, stdio: "ignore" }),
            `Excluded host provider binary '${cmd}' must not resolve on sandbox PATH`
          );
        }
      });
    });

    // 1. Antigravity adapter
  await runTest("antigravity: dual-pool parsing, 1970 idle sentinel, version guard, and no --disable-slash-commands", async () => {
    await withSandbox(async ({ binDir, env }) => {
      const seenCalls = [];
      const mockRunner = async (cmd, args, opts) => {
        seenCalls.push({ cmd, args, env: opts.env });
        assert.equal(
          args.includes("--disable-slash-commands"),
          false,
          "Must never pass --disable-slash-commands"
        );
        assert.equal(opts.env.AGY_CLI_DISABLE_AUTO_UPDATE, "true");
        if (args[0] === "--version") {
          return {
            code: 0,
            signal: null,
            stdout: "1.5.22\n",
            stderr: "",
            timedOut: false,
            stdoutOverflow: false,
            spawnError: null,
          };
        }
        return {
          code: 0,
          signal: null,
          stdout: JSON.stringify({
            conversation_id: "",
            status: "SUCCESS",
            num_turns: 0,
            command: {
              name: "usage",
              data: {
                groups: [
                  {
                    name: "Gemini Models",
                    buckets: [
                      {
                        id: "gemini-weekly",
                        window: "weekly",
                        remaining_fraction: 0.635,
                        reset_time: "2026-12-09T16:39:42Z",
                      },
                      {
                        id: "gemini-5h",
                        window: "5h",
                        remaining_fraction: 0.972,
                        reset_time: "2026-12-05T19:18:11Z",
                      },
                    ],
                  },
                  {
                    name: "Claude and GPT models",
                    buckets: [
                      {
                        id: "3p-weekly",
                        window: "weekly",
                        remaining_fraction: 1,
                        reset_time: "2026-12-08T17:54:47Z",
                      },
                      {
                        id: "3p-5h",
                        window: "5h",
                        remaining_fraction: 1,
                        reset_time: "1970-01-01T00:00:00Z",
                      },
                    ],
                  },
                ],
              },
            },
          }),
          stderr: "",
          timedOut: false,
          stdoutOverflow: false,
          spawnError: null,
        };
      };

      const res = await collectAntigravity({ env, runCommand: mockRunner });
      assert.equal(res.status, "ok");
      assert.equal(res.snapshots.length, 2);
      assert.equal(seenCalls.length, 2);

      const gemini = res.snapshots.find((s) => s.pool_id === "antigravity:gemini");
      assert.ok(gemini);
      assert.equal(gemini.precision, "exact");
      assert.equal(gemini.w5.rem_pct, 97.2);
      assert.equal(gemini.w5.inactive, 0);
      assert.equal(gemini.win_5h_inactive, 0);
      assert.equal(gemini.w7.rem_pct, 63.5);

      const thirdParty = res.snapshots.find((s) => s.pool_id === "antigravity:claude_gpt");
      assert.ok(thirdParty);
      assert.equal(thirdParty.win_5h_inactive, 1);
      assert.equal(thirdParty.w5.inactive, 1);
      assert.equal(thirdParty.w5.rem_pct, 100);
      assert.equal(thirdParty.w5.reset_at_ms, null);
      assert.equal(thirdParty.w7.rem_pct, 100);

      // Version < 1.1.11 skips usage invocation completely.
      let usageCalled = false;
      const oldVerRes = await collectAntigravity({
        env,
        runCommand: async (_cmd, args) => {
          if (args[0] === "--version") {
            return {
              code: 0,
              signal: null,
              stdout: "1.1.10\n",
              stderr: "",
              timedOut: false,
              stdoutOverflow: false,
              spawnError: null,
            };
          }
          usageCalled = true;
          throw new Error("should not run usage on agy < 1.1.11");
        },
      });
      assert.equal(usageCalled, false);
      assert.equal(oldVerRes.status, "unavailable");
      assert.match(oldVerRes.error, /1\.1\.11/);

      // Real subprocess test: stdout cap (> 512 KiB) & timeout kill cleanly.
      const overflowAgy = path.join(binDir, "agy");
      writeExecutable(
        overflowAgy,
        `#!/usr/bin/env node
if (process.argv[2] === "--version") { console.log("1.5.22"); process.exit(0); }
process.stdout.write("x".repeat(700 * 1024));
setTimeout(() => {}, 5000);
`
      );
      const overflowRes = await collectAntigravity({
        env,
        command: overflowAgy,
        maxStdoutBytes: 512 * 1024,
        timeoutMs: 2000,
      });
      assert.equal(overflowRes.status, "error");
      assert.match(overflowRes.error, /524288 byte cap/);

      // Billed model turn envelope guard
      const turnRes = await collectAntigravity({
        env,
        runCommand: async (_cmd, args) => {
          if (args[0] === "--version") {
            return {
              code: 0,
              stdout: "1.5.22",
              stderr: "",
              timedOut: false,
              stdoutOverflow: false,
              spawnError: null,
            };
          }
          return {
            code: 0,
            stdout: JSON.stringify({
              status: "SUCCESS",
              num_turns: 1,
              conversation_id: "conv-accidental",
              response: "oops",
            }),
            stderr: "",
            timedOut: false,
            stdoutOverflow: false,
            spawnError: null,
          };
        },
      });
      assert.equal(turnRes.status, "error");
      assert.match(turnRes.error, /billed model turn/i);
    });
  });

  // 2. Codex RPC adapter
  await runTest("codex-rpc: JSON-RPC handshake, clean SIGTERM teardown, and CodexUsageApiKeyAuthError downgrade", async () => {
    await withSandbox(async ({ binDir, env, stateDir }) => {
      const pidFile = path.join(stateDir, "codex-shim.pid");
      const codexOk = path.join(binDir, "codex");
      writeExecutable(
        codexOk,
        `#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), "utf8");
const seen = [];
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  seen.push(msg.method);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "codex-test" } }) + "\\n");
  } else if (msg.method === "account/rateLimits/read") {
    if (!seen.includes("initialized")) process.exit(9);
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        rateLimits: {
          planType: "pro",
          primary: { usedPercent: 18, windowDurationMins: 300, resetsAt: 1796500000 },
          secondary: { usedPercent: 42, windowDurationMins: 10080, resetsAt: 1796900000 },
          credits: { hasCredits: true, unlimited: false, balance: "14.50" }
        },
        rateLimitResetCredits: {
          availableCount: 2,
          totalEarnedCount: 3,
          nextExpiresAt: 1796950000
        }
      }
    }) + "\\n");
  }
});
`
      );

      const res = await collectCodexRpc({ env, command: codexOk });
      assert.equal(res.status, "ok");
      assert.equal(res.snapshots.length, 1);
      const snap = res.snapshots[0];
      assert.equal(snap.precision, "exact");
      assert.equal(snap.account_label, "pro");
      assert.equal(snap.w5.rem_pct, 82);
      assert.equal(snap.w7.rem_pct, 58);
      assert.equal(snap.balance_amount, 14.5);
      assert.equal(snap.extra.rate_limit_reset_credits.available_count, 2);

      const shimPid = Number(fs.readFileSync(pidFile, "utf8"));
      assert.equal(isPidAlive(shimPid), false, "codex app-server child must be terminated");

      // API-key auth failure downgrades cleanly to telemetry_only without crashing.
      const codexApiKey = path.join(binDir, "codex-apikey");
      writeExecutable(
        codexApiKey,
        `#!/usr/bin/env node
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
  } else if (msg.method === "account/rateLimits/read") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      error: { code: -32000, message: "CodexUsageApiKeyAuthError: API key authentication requires a ChatGPT account" }
    }) + "\\n");
  }
});
`
      );
      const fixedNow = 1_700_000_000_000;
      const downgradeRes = await collectCodexRpc({
        env,
        command: codexApiKey,
        now: () => fixedNow,
      });
      assert.equal(downgradeRes.status, "unavailable");
      assert.equal(downgradeRes.snapshots[0].precision, "telemetry_only");
      assert.equal(downgradeRes.snapshots[0].source_tier, "tier2_telemetry");
      assert.ok(downgradeRes.retryAtMs > fixedNow);
      assert.ok(new CodexUsageApiKeyAuthError() instanceof Error);

      // Hung child timeout + SIGKILL fallback
      const hungPidFile = path.join(stateDir, "codex-hung.pid");
      const codexHung = path.join(binDir, "codex-hung");
      writeExecutable(
        codexHung,
        `#!/usr/bin/env node
import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(hungPidFile)}, String(process.pid), "utf8");
process.on("SIGTERM", () => {}); // test SIGKILL fallback
setInterval(() => {}, 1000);
`
      );
      const timeoutRes = await collectCodexRpc({
        env,
        command: codexHung,
        initTimeoutMs: 120,
        killGraceMs: 60,
      });
      assert.equal(timeoutRes.status, "error");
      assert.match(timeoutRes.error, /timed out/i);
      const hungPid = Number(fs.readFileSync(hungPidFile, "utf8"));
      assert.equal(isPidAlive(hungPid), false, "Hung child must be killed by SIGKILL fallback");

      // Unterminated stdout overflow (> 512 KiB without newlines) settles cleanly and reaps PID
      assert.equal(CODEX_RPC_MAX_STDOUT_BYTES, 512 * 1024);
      const overflowPidFile = path.join(stateDir, "codex-overflow.pid");
      const codexOverflow = path.join(binDir, "codex-overflow");
      writeExecutable(
        codexOverflow,
        `#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";
fs.writeFileSync(${JSON.stringify(overflowPidFile)}, String(process.pid), "utf8");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", () => {
  const chunk = Buffer.alloc(16 * 1024, "a");
  for (let i = 0; i < 40; i++) {
    process.stdout.write(chunk);
  }
});
setInterval(() => {}, 1000);
`
      );
      const overflowRes = await collectCodexRpc({
        env,
        command: codexOverflow,
        initTimeoutMs: 2000,
        rpcTimeoutMs: 2000,
        killGraceMs: 60,
      });
      assert.equal(overflowRes.status, "error");
      assert.match(overflowRes.error, /524288 byte cap/);
      const overflowPid = Number(fs.readFileSync(overflowPidFile, "utf8"));
      assert.equal(isPidAlive(overflowPid), false, "Overflowing child PID must be reaped");

      // Repeated initialize replies must NOT re-arm rpcTimeoutMs or resend rateLimits/read
      const dupPidFile = path.join(stateDir, "codex-dup.pid");
      const dupReadCountFile = path.join(stateDir, "codex-dup-reads.txt");
      const codexDupInit = path.join(binDir, "codex-dup-init");
      writeExecutable(
        codexDupInit,
        `#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";
fs.writeFileSync(${JSON.stringify(dupPidFile)}, String(process.pid), "utf8");
const rl = readline.createInterface({ input: process.stdin });
let spamStarted = false;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize" && !spamStarted) {
    spamStarted = true;
    const reply = JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n";
    process.stdout.write(reply);
    setInterval(() => {
      try { process.stdout.write(reply); } catch {}
    }, 35);
  } else if (msg.method === "account/rateLimits/read") {
    fs.appendFileSync(${JSON.stringify(dupReadCountFile)}, "read\\n", "utf8");
  }
});
setInterval(() => {}, 1000);
`
      );
      const dupStart = Date.now();
      const dupRes = await collectCodexRpc({
        env,
        command: codexDupInit,
        initTimeoutMs: 1000,
        rpcTimeoutMs: 220,
        killGraceMs: 60,
      });
      const dupElapsed = Date.now() - dupStart;
      assert.equal(dupRes.status, "error");
      assert.match(dupRes.error, /rateLimits\/read timed out/i);
      assert.ok(dupElapsed < 550, `rpcTimeoutMs was extended by duplicate init (${dupElapsed}ms)`);
      const reads = fs.readFileSync(dupReadCountFile, "utf8").trim().split("\n").filter(Boolean);
      assert.equal(reads.length, 1, "account/rateLimits/read must be sent exactly once");
      const dupPid = Number(fs.readFileSync(dupPidFile, "utf8"));
      assert.equal(isPidAlive(dupPid), false, "Duplicate-init child PID must be reaped");
    });
  });

  // 3. Copilot gh adapter
  await runTest("copilot-gh: uses --include & --hostname github.com, parses HTTP headers, and honors full Retry-After", async () => {
    await withSandbox(async ({ env, stateDir }) => {
      const dirtyEnv = { ...env, GH_HOST: "evil.enterprise.example" };
      let seenArgs = null;
      const nowMs = Date.parse("2026-12-05T16:00:00Z");

      assert.deepEqual([...COPILOT_GH_ARGS], [
        "api",
        "--include",
        "--hostname",
        "github.com",
        "/copilot_internal/user",
      ]);

      // Multi-header block (100 Continue + 200 OK with \r\n\r\n)
      const okRes = await collectCopilotGh({
        env: dirtyEnv,
        now: () => nowMs,
        runCommand: async (_cmd, args) => {
          seenArgs = args;
          return {
            code: 0,
            stdout: [
              "HTTP/1.1 100 Continue",
              "",
              "HTTP/2.0 200 OK",
              "Content-Type: application/json; charset=utf-8",
              "",
              JSON.stringify({
                login: "octodev",
                copilot_plan: "individual_pro",
                quota_reset_date_utc: "2026-12-31T00:00:00Z",
                quota_snapshots: {
                  premium_interactions: {
                    entitlement: 300,
                    remaining: 225,
                    percent_remaining: 75,
                  },
                },
              }),
            ].join("\r\n"),
            stderr: "",
            timedOut: false,
            stdoutOverflow: false,
            spawnError: null,
          };
        },
      });

      assert.deepEqual(seenArgs, [
        "api",
        "--include",
        "--hostname",
        "github.com",
        "/copilot_internal/user",
      ]);
      assert.equal(okRes.status, "ok");
      assert.equal(okRes.snapshots[0].w30.rem_pct, 75);
      assert.equal(okRes.snapshots[0].w30.reset_at_ms, Date.parse("2026-12-31T00:00:00Z"));
      assert.equal(okRes.snapshots[0].account_label, "@octodev");

      // 403 unauthorized/no-subscription -> unavailable + exponential cooldown
      const fail403 = await collectCopilotGh({
        env: dirtyEnv,
        now: () => nowMs,
        previousFailures: 2,
        runCommand: async () => ({
          code: 1,
          stdout: "HTTP/2.0 403 Forbidden\r\nContent-Type: application/json\r\n\r\n{\"message\":\"Forbidden\"}",
          stderr: "gh: Forbidden (HTTP 403)",
          timedOut: false,
          stdoutOverflow: false,
          spawnError: null,
        }),
      });
      assert.equal(fail403.status, "unavailable");
      assert.equal(fail403.retryAtMs, nowMs + 240_000);

      // 429 with 48h RFC 9110 HTTP-date Retry-After containing comma (must NOT truncate at comma or 24h)
      const fortyEightHoursMs = 48 * 60 * 60 * 1000;
      const httpDate48h = "Mon, 07 Dec 2026 16:00:00 GMT";
      const parsedInc = parseHttpIncludeOutput(
        `HTTP/2.0 429 Too Many Requests\r\nRetry-After: ${httpDate48h}\r\n\r\n{"message":"API rate limit exceeded"}`
      );
      assert.equal(parsedInc.httpStatus, 429);
      assert.equal(parsedInc.headers.get("retry-after"), httpDate48h);

      const fail429Date = await collectCopilotGh({
        env: dirtyEnv,
        now: () => nowMs,
        previousFailures: 0,
        runCommand: async () => ({
          code: 1,
          stdout: `HTTP/2.0 429 Too Many Requests\r\nRetry-After: ${httpDate48h}\r\n\r\n{"message":"API rate limit exceeded"}`,
          stderr: "gh: HTTP 429",
          timedOut: false,
          stdoutOverflow: false,
          spawnError: null,
        }),
      });
      assert.equal(fail429Date.status, "rate_limited");
      assert.equal(fail429Date.retryAtMs, nowMs + fortyEightHoursMs);

      // 429 with 48h delta-seconds (172800s) -> full 48h deadline honored even under --fresh
      const fail429Secs = await collectCopilotGh({
        env: dirtyEnv,
        now: () => nowMs,
        previousFailures: 0,
        runCommand: async () => ({
          code: 1,
          stdout: "HTTP/2.0 429 Too Many Requests\nRetry-After: 172800\n\n{\"message\":\"rate limited\"}",
          stderr: "",
          timedOut: false,
          stdoutOverflow: false,
          spawnError: null,
        }),
      });
      assert.equal(fail429Secs.status, "rate_limited");
      assert.equal(fail429Secs.retryAtMs, nowMs + fortyEightHoursMs);

      // Verify collectQuota --fresh enforces full 48h deadline (at +36h still frozen)
      let clock = nowMs;
      let copilotCalls = 0;
      const adapters = {
        antigravity: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        codex: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        copilot: async () => {
          copilotCalls++;
          return fail429Secs;
        },
        deepseek: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        kimi: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        openrouter: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
      };
      await collectQuota({ stateDir, env, now: () => clock, adapters });
      assert.equal(copilotCalls, 1);

      clock = nowMs + 36 * 60 * 60 * 1000;
      const frozenAt36h = await collectQuota({
        stateDir,
        env,
        fresh: true,
        now: () => clock,
        adapters,
      });
      assert.equal(copilotCalls, 1, "--fresh must honor full 48h Retry-After past 24h");
      const copPool = frozenAt36h.pools.find((p) => p.provider === "copilot");
      assert.equal(copPool.cooldown_active, true);
      assert.equal(copPool.retry_at_ms, nowMs + fortyEightHoursMs);

      clock = nowMs + fortyEightHoursMs + 1000;
      await collectQuota({
        stateDir,
        env,
        fresh: true,
        now: () => clock,
        adapters,
      });
      assert.equal(copilotCalls, 2);
    });
  });

  // 4. API balance adapter
  await runTest("api-balance: opt-in skip with zero HTTP, monthly cap projection, and key redaction", async () => {
    await withSandbox(async ({ env, stateDir }) => {
      let fetchCount = 0;
      const noKeyRes = await collectApiBalanceProvider("deepseek", {
        env,
        fetchFn: async () => {
          fetchCount++;
          throw new Error("should not fetch when key unset");
        },
      });
      assert.equal(noKeyRes.skipped, true);
      assert.equal(fetchCount, 0);

      // Seed config.json + current-month telemetry spend
      const nowMs = Date.UTC(2026, 11, 5, 12, 0, 0);
      fs.writeFileSync(
        path.join(stateDir, "config.json"),
        JSON.stringify({
          monthly_budget_usd: 30,
          providers: { openrouter: { monthly_budget_usd: 50 } },
        }),
        "utf8"
      );

      await withQuotaStore(stateDir, (db) => {
        insertTelemetryRows(db, [
          {
            source: "pi",
            file_hash: "h1",
            line_offset: 0,
            timestamp_ms: nowMs - 3600_000,
            provider: "deepseek",
            model: "deepseek-chat",
            pool_id: "deepseek:api",
            turns: 1,
            input_tokens: 1000,
            output_tokens: 500,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            estimated_usd: 6.0,
          },
        ]);

        // Test budget cap math directly
        const proj = projectMonthlyCapWindow({
          balanceAmount: 50,
          balanceCurrency: "USD",
          monthlyCapUsd: 30,
          monthlySpendUsd: 6,
          nowMs,
        });
        assert.equal(proj.rem_pct, 80); // (30 - 6) / 30 = 80%
      });

      const dsSecret = "sk-deepseek-secret-canary-777";
      const orSecret = "sk-or-secret-canary-888";

      await withQuotaStore(stateDir, async (db) => {
        const dsRes = await collectApiBalanceProvider("deepseek", {
          env: { ...env, DEEPSEEK_API_KEY: dsSecret },
          config: { monthly_budget_usd: 30, providers: {} },
          db,
          now: () => nowMs,
          fetchFn: async (_url, init) => {
            assert.equal(init.headers.Authorization, `Bearer ${dsSecret}`);
            return new Response(
              JSON.stringify({
                is_available: true,
                balance_infos: [
                  {
                    currency: "USD",
                    total_balance: "12.00",
                    granted_balance: "0.00",
                    topped_up_balance: "12.00",
                  },
                ],
              }),
              { status: 200 }
            );
          },
        });
        assert.equal(dsRes.status, "ok");
        assert.equal(dsRes.snapshots[0].precision, "estimated");
        assert.equal(dsRes.snapshots[0].balance_amount, 12);
        assert.equal(dsRes.snapshots[0].w30.rem_pct, 40); // min(12, 24) / 30 = 40%

        const orRes = await collectApiBalanceProvider("openrouter", {
          env: { ...env, OPENROUTER_API_KEY: orSecret },
          config: {
            monthly_budget_usd: 30,
            providers: { openrouter: { monthly_budget_usd: 50 } },
          },
          db,
          now: () => nowMs,
          fetchFn: async () =>
            new Response(
              JSON.stringify({ data: { total_credits: 40, total_usage: 15 } }),
              { status: 200 }
            ),
        });
        assert.equal(orRes.status, "ok");
        assert.equal(orRes.snapshots[0].balance_amount, 25);
        assert.equal(orRes.snapshots[0].w30.rem_pct, 50); // 25 / 50 = 50%

        // Ensure raw error messages never echo the API key
        const errRes = await collectApiBalanceProvider("deepseek", {
          env: { ...env, DEEPSEEK_API_KEY: dsSecret },
          db,
          now: () => nowMs,
          fetchFn: async () => {
            throw new Error(`request failed with token ${dsSecret}`);
          },
        });
        assert.equal(errRes.status, "error");
        assert.equal(errRes.error.includes(dsSecret), false);
      });

      assertDbFreeOfStrings(stateDir, [dsSecret, orSecret, ...DECOY_SECRETS]);
    });
  });

  // 5. Session logs incremental cursor & zero prompt retention
  await runTest("session-logs: incremental byte offsets, UTF-8, truncation reset, and zero prompt retention", async () => {
    await withSandbox(async ({ homeDir, stateDir, env }) => {
      const canaries = [
        "CANARY_USER_PROMPT_XYZ",
        "CANARY_TOOL_CALL_PAYLOAD",
        "CANARY_FILE_CONTENT_SECRET",
        "CANARY_SYSTEM_PROMPT_ABC",
      ];

      const piDir = path.join(homeDir, ".pi", "agent", "sessions", "--proj--");
      const codexDir = path.join(homeDir, ".codex", "sessions", "2026", "12", "05");
      const claudeDir = path.join(homeDir, ".claude", "projects", "demo");
      fs.mkdirSync(piDir, { recursive: true });
      fs.mkdirSync(codexDir, { recursive: true });
      fs.mkdirSync(claudeDir, { recursive: true });

      const piFile = path.join(piDir, "pi.jsonl");
      const codexFile = path.join(codexDir, "rollout.jsonl");
      const claudeFile = path.join(claudeDir, "claude.jsonl");

      // Symlinked session file must be skipped safely.
      const outsideTarget = path.join(homeDir, "outside.jsonl");
      fs.writeFileSync(
        outsideTarget,
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-12-05T10:00:00Z",
          message: {
            role: "assistant",
            model: "claude-sonnet",
            usage: { input_tokens: 99999, output_tokens: 99999 },
          },
        }) + "\n",
        "utf8"
      );
      fs.symlinkSync(outsideTarget, path.join(claudeDir, "symlink.jsonl"));

      fs.writeFileSync(
        piFile,
        [
          JSON.stringify({
            type: "message",
            timestamp: "2026-12-05T10:00:00Z",
            message: {
              role: "user",
              content: `${canaries[0]} — multi-byte Ω≈ç√`,
            },
          }),
          JSON.stringify({
            type: "message",
            timestamp: "2026-12-05T10:01:00Z",
            message: {
              role: "assistant",
              provider: "anthropic",
              model: "claude-opus-5",
              content: [{ type: "text", text: canaries[2] }],
              tool_calls: [{ name: "read", arguments: canaries[1] }],
              usage: {
                input: 1000,
                output: 200,
                cacheRead: 500,
                cacheWrite: 100,
                cost: { total: 0.05 },
              },
            },
          }),
        ].join("\n") + "\n",
        "utf8"
      );

      fs.writeFileSync(
        codexFile,
        [
          JSON.stringify({
            type: "session_meta",
            timestamp: "2026-12-05T10:00:00Z",
            payload: { instructions: canaries[3] },
          }),
          JSON.stringify({
            type: "turn_context",
            timestamp: "2026-12-05T10:00:05Z",
            payload: { model: "gpt-6-codex" },
          }),
          JSON.stringify({
            type: "event_msg",
            timestamp: "2026-12-05T10:01:05Z",
            payload: {
              type: "token_count",
              info: {
                total_token_usage: {
                  input_tokens: 500,
                  cached_input_tokens: 100,
                  output_tokens: 50,
                  total_tokens: 550,
                },
              },
            },
          }),
        ].join("\n") + "\n",
        "utf8"
      );

      fs.writeFileSync(
        claudeFile,
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-12-05T10:02:00Z",
          message: {
            role: "assistant",
            model: "claude-sonnet-5",
            content: [{ type: "text", text: canaries[0] }],
            usage: {
              input_tokens: 800,
              output_tokens: 150,
              cache_read_input_tokens: 200,
              cache_creation_input_tokens: 50,
            },
          },
        }) + "\n",
        "utf8"
      );

      await withQuotaStore(stateDir, (db) => {
        const r1 = syncSessionLogs({ db, env });
        assert.equal(r1.scanned_files, 3);
        assert.equal(r1.updated_files, 3);
        assert.equal(r1.rows_added, 3);
        assert.equal(r1.total_rows, 3);

        // Unchanged re-scan skips all files cleanly.
        const r2 = syncSessionLogs({ db, env });
        assert.equal(r2.scanned_files, 3);
        assert.equal(r2.skipped_files, 3);
        assert.equal(r2.rows_added, 0);

        // Append Codex cumulative total & Pi multi-byte UTF-8 line.
        fs.appendFileSync(
          codexFile,
          JSON.stringify({
            type: "event_msg",
            timestamp: "2026-12-05T10:03:00Z",
            payload: {
              type: "token_count",
              info: {
                total_token_usage: {
                  input_tokens: 900,
                  cached_input_tokens: 300,
                  output_tokens: 120,
                  total_tokens: 1020,
                },
              },
            },
          }) + "\n",
          "utf8"
        );
        fs.appendFileSync(
          piFile,
          JSON.stringify({
            type: "message",
            timestamp: "2026-12-05T10:04:00Z",
            message: {
              role: "assistant",
              provider: "openai-codex",
              model: "gpt-6-codex",
              content: `Reply with unicode Ω≈ç√日本語 and ${canaries[1]}`,
              usage: { input: 250, output: 75, cacheRead: 0, cacheWrite: 0 },
            },
          }) + "\n",
          "utf8"
        );

        const r3 = syncSessionLogs({ db, env });
        assert.equal(r3.updated_files, 2);
        assert.equal(r3.skipped_files, 1);
        assert.equal(r3.rows_added, 2);
        assert.equal(r3.total_rows, 5);

        // Verify delta calculation on Codex second token_count:
        // total input 900-500=400, cached 300-100=200 => non-cached input=200, output=70
        const codexRows = db
          .prepare(
            "SELECT input_tokens, output_tokens, cache_read_tokens FROM session_telemetry WHERE source='codex' ORDER BY id ASC"
          )
          .all();
        assert.equal(codexRows.length, 2);
        assert.equal(codexRows[1].input_tokens, 200);
        assert.equal(codexRows[1].cache_read_tokens, 200);
        assert.equal(codexRows[1].output_tokens, 70);

        // Truncate/rotate claudeFile to smaller size with 1 fresh record.
        fs.writeFileSync(
          claudeFile,
          JSON.stringify({
            type: "assistant",
            timestamp: "2026-12-05T11:00:00Z",
            message: {
              role: "assistant",
              model: "claude-sonnet-5",
              usage: { input_tokens: 333, output_tokens: 44 },
            },
          }) + "\n",
          "utf8"
        );
        const r4 = syncSessionLogs({ db, env });
        assert.equal(r4.truncated_files, 1);
        assert.equal(r4.rows_added, 1);
        assert.equal(countTelemetryRows(db), 5);
      });

      assertDbFreeOfStrings(stateDir, [...canaries, ...DECOY_SECRETS]);
    });
  });

  // 6. Kernel-held flock(2) single-flight lock, 60s TTL, and --fresh retry_at_ms freeze
  await runTest("cache: flock single-flight coalescing, multi-process exclusion, SIGKILL release, 60s TTL, and --fresh freeze", async () => {
    await withSandbox(async ({ stateDir, env }) => {
      let currentNow = 1_750_000_000_000;
      let agyCalls = 0;
      let copilotCalls = 0;

      const makeAdapters = () => ({
        antigravity: async () => {
          agyCalls++;
          await new Promise((r) => setTimeout(r, 120));
          return {
            status: "ok",
            retryAtMs: 0,
            retryReason: null,
            snapshots: [
              {
                provider: "antigravity",
                pool_id: "antigravity:gemini",
                pool_label: "Gemini Models",
                source_tier: "tier1_native",
                precision: "exact",
                w5: { rem_pct: 90, reset_at_ms: currentNow + 3600_000, inactive: 0 },
                w7: { rem_pct: 80, reset_at_ms: currentNow + 86400_000, inactive: 0 },
                raw_status: "ok",
              },
            ],
          };
        },
        codex: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        copilot: async () => {
          copilotCalls++;
          return {
            status: "rate_limited",
            error: "HTTP 429 rate limited",
            retryAtMs: currentNow + 120_000,
            retryReason: "http_429",
            snapshots: [
              {
                provider: "copilot",
                pool_id: "copilot:premium",
                pool_label: "Copilot Premium",
                source_tier: "tier1_native",
                precision: "exact",
                raw_status: "rate_limited",
                error_message: "HTTP 429 rate limited",
              },
            ],
          };
        },
        deepseek: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        kimi: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        openrouter: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
      });

      // 4 concurrent in-process callers coalesce into 1 upstream collection.
      const batch = await Promise.all([
        collectQuota({ stateDir, env, now: () => currentNow, adapters: makeAdapters() }),
        collectQuota({ stateDir, env, now: () => currentNow, adapters: makeAdapters() }),
        collectQuota({ stateDir, env, now: () => currentNow, adapters: makeAdapters() }),
        collectQuota({ stateDir, env, now: () => currentNow, adapters: makeAdapters() }),
      ]);
      assert.equal(agyCalls, 1);
      assert.equal(copilotCalls, 1);
      assert.equal(
        batch.filter((r) => r.pools.some((p) => p.coalesced)).length,
        3
      );
      const lockPath = path.join(stateDir, "collect.lock");
      assert.equal(fs.lstatSync(lockPath).isFile(), true, "collect.lock stays as regular file");

      // Within 60s TTL (t + 30s), default status uses cache (0 new calls).
      currentNow += 30_000;
      const ttlHit = await collectQuota({
        stateDir,
        env,
        now: () => currentNow,
        adapters: makeAdapters(),
      });
      assert.equal(agyCalls, 1);
      assert.equal(copilotCalls, 1);
      assert.equal(ttlHit.pools.every((p) => p.from_cache), true);

      // --fresh at t + 30s refreshes antigravity, but copilot stays frozen inside retry_at_ms!
      const freshWithinCooldown = await collectQuota({
        stateDir,
        env,
        fresh: true,
        now: () => currentNow,
        adapters: makeAdapters(),
      });
      assert.equal(agyCalls, 2);
      assert.equal(copilotCalls, 1, "--fresh must respect active retry_at_ms cooldown");
      const copPool = freshWithinCooldown.pools.find((p) => p.provider === "copilot");
      assert.equal(copPool.cooldown_active, true);
      assert.equal(copPool.from_cache, true);

      // After retry_at_ms expires (t + 125s), --fresh retries copilot.
      currentNow += 95_000;
      await collectQuota({
        stateDir,
        env,
        fresh: true,
        now: () => currentNow,
        adapters: makeAdapters(),
      });
      assert.equal(agyCalls, 3);
      assert.equal(copilotCalls, 2);

      // Multi-process flock(2) test 1: concurrent stale-lock recovery (dead PID JSON in collect.lock)
      const cacheModuleUrl = pathToFileURL(path.join(QUOTA_DIR, "lib", "cache.mjs")).href;
      const lockInoBefore = fs.lstatSync(lockPath).ino;
      fs.writeFileSync(
        lockPath,
        JSON.stringify({ pid: 999_999, token: "dead-lock", createdAtMs: 1000 }),
        "utf8"
      );
      const criticalMarker = path.join(stateDir, "critical.marker");
      const childHoldScript = `
import fs from "node:fs";
import { acquireSingleFlightLock } from ${JSON.stringify(cacheModuleUrl)};
const [lockPath, markerPath, id, holdMs] = process.argv.slice(1);
const lock = await acquireSingleFlightLock(lockPath, { timeoutMs: 10_000 });
const enterNs = process.hrtime.bigint();
try {
  // Exclusive critical-section marker proves zero overlap across kernel processes
  const fd = fs.openSync(markerPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
  fs.writeSync(fd, id);
  fs.closeSync(fd);
  await new Promise((r) => setTimeout(r, Number(holdMs)));
  fs.unlinkSync(markerPath);
} finally {
  var exitNs = process.hrtime.bigint();
  lock.release();
}
process.stdout.write(JSON.stringify({ id, waited: lock.waited, enterNs: String(enterNs), exitNs: String(exitNs) }) + "\\n");
`;
      const children = await Promise.all(
        [0, 1, 2, 3].map((i) =>
          execFileAsync(
            process.execPath,
            ["--input-type=module", "-e", childHoldScript, lockPath, criticalMarker, String(i), "60"],
            { env }
          )
        )
      );
      const runs = children.map((r) => JSON.parse(r.stdout.trim()));
      assert.equal(runs.length, 4);
      assert.ok(runs.some((r) => r.waited), "At least one concurrent child must have waited on flock");
      runs.sort((a, b) => (BigInt(a.enterNs) < BigInt(b.enterNs) ? -1 : 1));
      for (let i = 1; i < runs.length; i++) {
        assert.ok(
          BigInt(runs[i].enterNs) >= BigInt(runs[i - 1].exitNs),
          "Concurrent child processes overlapped in critical section"
        );
      }
      assert.equal(fs.lstatSync(lockPath).ino, lockInoBefore, "collect.lock must never be unlinked");

      // Multi-process flock(2) test 2: delayed live owner is NEVER preempted even past a short threshold
      const liveOwnerScript = `
import { acquireSingleFlightLock } from ${JSON.stringify(cacheModuleUrl)};
const [lockPath] = process.argv.slice(1);
const lock = await acquireSingleFlightLock(lockPath, { timeoutMs: 10_000 });
const enterNs = process.hrtime.bigint();
process.stdout.write("READY\\n");
await new Promise((r) => setTimeout(r, 350));
const exitNs = process.hrtime.bigint();
lock.release();
process.stdout.write(JSON.stringify({ enterNs: String(enterNs), exitNs: String(exitNs) }) + "\\n");
`;
      const waiterScript = `
import { acquireSingleFlightLock } from ${JSON.stringify(cacheModuleUrl)};
const [lockPath] = process.argv.slice(1);
const lock = await acquireSingleFlightLock(lockPath, { timeoutMs: 10_000, staleLockMs: 50 });
const enterNs = process.hrtime.bigint();
const exitNs = process.hrtime.bigint();
lock.release();
process.stdout.write(JSON.stringify({ waited: lock.waited, enterNs: String(enterNs), exitNs: String(exitNs) }) + "\\n");
`;
      const ownerChild = spawn(
        process.execPath,
        ["--input-type=module", "-e", liveOwnerScript, lockPath],
        { env, stdio: ["ignore", "pipe", "pipe"] }
      );
      let ownerOut = "";
      await new Promise((resolve, reject) => {
        ownerChild.on("error", reject);
        ownerChild.stdout.on("data", (chunk) => {
          ownerOut += chunk.toString("utf8");
          if (ownerOut.includes("READY\n")) resolve();
        });
      });
      const waiterProm = execFileAsync(
        process.execPath,
        ["--input-type=module", "-e", waiterScript, lockPath],
        { env }
      );
      const ownerExitCode = await new Promise((resolve) =>
        ownerChild.once("close", (code) => resolve(code))
      );
      assert.equal(ownerExitCode, 0);
      const waiterRes = await waiterProm;
      const ownerLines = ownerOut.trim().split("\n");
      const ownerInfo = JSON.parse(ownerLines[ownerLines.length - 1]);
      const waiterInfo = JSON.parse(waiterRes.stdout.trim());
      assert.equal(waiterInfo.waited, true);
      assert.ok(
        BigInt(waiterInfo.enterNs) >= BigInt(ownerInfo.exitNs),
        "Waiter preempted live lock holder before release"
      );

      // Multi-process flock(2) test 3: crashed owner (SIGKILL) releases kernel flock promptly
      const crashOwnerScript = `
import { acquireSingleFlightLock } from ${JSON.stringify(cacheModuleUrl)};
const [lockPath] = process.argv.slice(1);
await acquireSingleFlightLock(lockPath, { timeoutMs: 10_000 });
process.stdout.write("LOCKED\\n");
setInterval(() => {}, 1000);
`;
      const crashWaiterScript = `
import { acquireSingleFlightLock } from ${JSON.stringify(cacheModuleUrl)};
const [lockPath] = process.argv.slice(1);
const lock = await acquireSingleFlightLock(lockPath, {
  timeoutMs: 10_000,
  staleLockMs: 50,
  onWaiting: () => process.stdout.write("WAITING\\n"),
});
const enterNs = process.hrtime.bigint();
const exitNs = process.hrtime.bigint();
lock.release();
process.stdout.write(JSON.stringify({ waited: lock.waited, enterNs: String(enterNs), exitNs: String(exitNs) }) + "\\n");
`;
      const crashChild = spawn(
        process.execPath,
        ["--input-type=module", "-e", crashOwnerScript, lockPath],
        { env, stdio: ["ignore", "pipe", "pipe"] }
      );
      let crashOut = "";
      await new Promise((resolve, reject) => {
        crashChild.on("error", reject);
        crashChild.stdout.on("data", (chunk) => {
          crashOut += chunk.toString("utf8");
          if (crashOut.includes("LOCKED\n")) resolve();
        });
      });
      const crashWaiterChild = spawn(
        process.execPath,
        ["--input-type=module", "-e", crashWaiterScript, lockPath],
        { env, stdio: ["ignore", "pipe", "pipe"] }
      );
      let crashWaiterOut = "";
      let crashWaiterErr = "";
      crashWaiterChild.stdout.on("data", (chunk) => {
        crashWaiterOut += chunk.toString("utf8");
      });
      crashWaiterChild.stderr.on("data", (chunk) => {
        crashWaiterErr += chunk.toString("utf8");
      });
      const crashWaiterExit = new Promise((resolve, reject) => {
        crashWaiterChild.on("error", reject);
        crashWaiterChild.once("close", (code) => {
          if (code === 0) resolve(crashWaiterOut);
          else reject(new Error(`Crash waiter exited ${code}: ${crashWaiterErr}`));
        });
      });
      await new Promise((resolve, reject) => {
        if (crashWaiterOut.includes("WAITING\n")) {
          resolve();
          return;
        }
        const cleanup = () => {
          crashWaiterChild.stdout.off("data", onData);
          crashWaiterChild.off("close", onClose);
          crashWaiterChild.off("error", onErr);
        };
        const onData = () => {
          if (crashWaiterOut.includes("WAITING\n")) {
            cleanup();
            resolve();
          }
        };
        const onClose = (code) => {
          cleanup();
          if (crashWaiterOut.includes("WAITING\n")) resolve();
          else reject(new Error(`Crash waiter exited (${code}) before WAITING handshake: ${crashWaiterErr}`));
        };
        const onErr = (err) => {
          cleanup();
          reject(err);
        };
        crashWaiterChild.stdout.on("data", onData);
        crashWaiterChild.once("close", onClose);
        crashWaiterChild.once("error", onErr);
      });
      crashChild.kill("SIGKILL");
      await new Promise((resolve) => crashChild.once("close", resolve));
      const crashWaiterLines = (await crashWaiterExit).trim().split("\n");
      const crashWaiterInfo = JSON.parse(crashWaiterLines[crashWaiterLines.length - 1]);
      assert.equal(crashWaiterInfo.waited, true);
      assert.equal(fs.lstatSync(lockPath).ino, lockInoBefore, "collect.lock must stay intact after SIGKILL recovery");

      // Symlinked collect.lock must fail closed.
      fs.unlinkSync(lockPath);
      const evilTarget = path.join(stateDir, "evil.target");
      fs.writeFileSync(evilTarget, "x", "utf8");
      fs.symlinkSync(evilTarget, lockPath);
      await assert.rejects(
        () => collectQuota({ stateDir, env, now: () => currentNow, adapters: makeAdapters() }),
        /symlinked/i
      );
      fs.unlinkSync(lockPath);
    });
  });

  // 7. End-to-end CLI & cross-process single-flight
  await runTest("cli: quota status / sync-logs JSON & ASCII table, multi-process single-flight, and clean exit codes", async () => {
    await withSandbox(async ({ binDir, stateDir, homeDir, env }) => {
      const agyCountFile = path.join(stateDir, "agy-calls.log");

      writeExecutable(
        path.join(binDir, "agy"),
        `#!/usr/bin/env bash
if [ "\${1:-}" = "--version" ]; then
  echo "1.5.22"
  exit 0
fi
if [ "\${1:-}" = "usage" ] && [ "\${2:-}" = "--json" ]; then
  echo "called" >> ${JSON.stringify(agyCountFile)}
  sleep 0.2
  cat <<'JSON'
{"status":"SUCCESS","num_turns":0,"conversation_id":"","command":{"name":"usage","data":{"groups":[{"name":"Gemini Models","buckets":[{"id":"gemini-weekly","window":"weekly","remaining_fraction":0.7,"reset_time":"2026-12-09T16:00:00Z"},{"id":"gemini-5h","window":"5h","remaining_fraction":0.88,"reset_time":"2026-12-05T19:00:00Z"}]},{"name":"Claude and GPT models","buckets":[{"id":"3p-weekly","window":"weekly","remaining_fraction":1,"reset_time":"2026-12-08T17:00:00Z"},{"id":"3p-5h","window":"5h","remaining_fraction":1,"reset_time":"1970-01-01T00:00:00Z"}]}]}}}
JSON
  exit 0
fi
exit 1
`
      );

      writeExecutable(
        path.join(binDir, "codex"),
        `#!/usr/bin/env node
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
  } else if (msg.method === "account/rateLimits/read") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        rateLimits: {
          planType: "plus",
          primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1796500000 },
          secondary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: 1796900000 }
        }
      }
    }) + "\\n");
  }
});
`
      );

      writeExecutable(
        path.join(binDir, "gh"),
        `#!/usr/bin/env bash
if [ "\${1:-}" = "api" ] && [ "\${2:-}" = "--include" ] && [ "\${3:-}" = "--hostname" ] && [ "\${4:-}" = "github.com" ] && [ "\${5:-}" = "/copilot_internal/user" ]; then
  printf 'HTTP/2.0 200 OK\r\nContent-Type: application/json\r\n\r\n{"login":"octo","copilot_plan":"individual_pro","quota_reset_date_utc":"2026-12-31T00:00:00Z","quota_snapshots":{"premium_interactions":{"entitlement":300,"remaining":270,"percent_remaining":90}}}\n'
  exit 0
fi
exit 1
`
      );

      // Two parallel CLI processes share the single-flight lock -> agy called only once!
      const [p1, p2] = await Promise.all([
        execFileAsync(QUOTA_BIN, ["status", "--json"], { env }),
        execFileAsync(QUOTA_BIN, ["status", "--json"], { env }),
      ]);
      const j1 = JSON.parse(p1.stdout);
      const j2 = JSON.parse(p2.stdout);
      assert.equal(j1.pools.length, 5);
      assert.equal(j2.pools.length, 5);
      assert.equal(j1.pools.filter((p) => p.raw_status === "ok").length, 4);
      const kimiUnavail = j1.pools.find((p) => p.pool_id === "kimi:default");
      assert.equal(kimiUnavail?.raw_status, "unavailable");
      const agyRuns = fs.readFileSync(agyCountFile, "utf8").trim().split("\n");
      assert.equal(agyRuns.length, 1, "Cross-process single-flight lock must coalesce");

      // ASCII status table has zero emojis and displays idle + percentages
      const tableRes = execFileSync(QUOTA_BIN, ["status"], {
        env,
        encoding: "utf8",
      });
      assert.match(tableRes, /\+[-+]+\+/);
      assert.match(tableRes, /100% \(idle\)/);
      assert.match(tableRes, /exact/);
      assert.equal(/\p{Extended_Pictographic}/u.test(tableRes), false);
      for (const secret of DECOY_SECRETS) {
        assert.equal(tableRes.includes(secret), false);
      }

      // --provider filter
      const filtered = JSON.parse(
        execFileSync(QUOTA_BIN, ["status", "--provider", "antigravity", "--json"], {
          env,
          encoding: "utf8",
        })
      );
      assert.equal(filtered.pools.length, 2);
      assert.equal(filtered.pools.every((p) => p.provider === "antigravity"), true);

      const kimiFiltered = JSON.parse(
        execFileSync(QUOTA_BIN, ["status", "--provider", "kimi", "--json"], {
          env,
          encoding: "utf8",
        })
      );
      assert.equal(kimiFiltered.pools.length, 1);
      assert.equal(kimiFiltered.pools[0].provider, "kimi");
      assert.equal(kimiFiltered.pools[0].raw_status, "unavailable");

      // sync-logs human + JSON
      fs.mkdirSync(path.join(homeDir, ".pi", "agent", "sessions", "s"), {
        recursive: true,
      });
      fs.writeFileSync(
        path.join(homeDir, ".pi", "agent", "sessions", "s", "t.jsonl"),
        JSON.stringify({
          type: "message",
          timestamp: "2026-12-05T12:00:00Z",
          message: {
            role: "assistant",
            provider: "anthropic",
            model: "claude-sonnet",
            content: "CLI_PROMPT_CANARY_999",
            usage: { input: 50, output: 25 },
          },
        }) + "\n",
        "utf8"
      );
      const syncJson = JSON.parse(
        execFileSync(QUOTA_BIN, ["sync-logs", "--json"], {
          env,
          encoding: "utf8",
        })
      );
      assert.equal(syncJson.scanned_files, 1);
      assert.equal(syncJson.rows_added, 1);

      const syncHuman = execFileSync(QUOTA_BIN, ["sync-logs"], {
        env,
        encoding: "utf8",
      });
      assert.match(syncHuman, /scanned=1/);

      // Help and non-zero error codes
      const helpOut = execFileSync(QUOTA_BIN, ["--help"], {
        env,
        encoding: "utf8",
      });
      assert.match(helpOut, /quota status/);
      assert.match(helpOut, /kimi/);
      assert.match(helpOut, /QUOTA_HTTP_TOKEN/);
      assert.match(helpOut, /QUOTA_ALLOWED_HOSTS/);

      assert.deepEqual(parseQuotaArgs(["serve"]), {
        command: "serve",
        flags: { port: null, host: null, authToken: null, stateDir: null },
      });
      assert.deepEqual(
        parseQuotaArgs(["serve", "--port=6771", "--host", "127.0.0.1", "--auth-token", "0123456789abcdef"]),
        {
          command: "serve",
          flags: { port: 6771, host: "127.0.0.1", authToken: "0123456789abcdef", stateDir: null },
        }
      );
      assert.throws(() => parseQuotaArgs(["serve", "--port", "0"]), /between 1 and 65535/);
      assert.throws(() => parseQuotaArgs(["serve", "--host", "bad host/path"]), /valid hostname/);
      await assert.rejects(
        () => execFileAsync(QUOTA_BIN, ["unknown-cmd"], { env }),
        (err) => err.code === 2
      );

      // Direct formatter unit check
      const formatted = formatStatusTable(j1, Date.parse("2026-12-05T15:00:00Z"));
      assert.match(formatted, /Gemini Models/);

      assertDbFreeOfStrings(stateDir, ["CLI_PROMPT_CANARY_999", ...DECOY_SECRETS]);
    });
  });

  // 8. Advancing-clock completion anchoring & HTTP 503 Retry-After enforcement
  await runTest("retry-after: anchors deadline to completion clock and honors HTTP 503 Retry-After under --fresh", async () => {
    // 8a. Copilot HTTP 429 advancing-clock test (+7s request duration + Retry-After: 120)
    await withSandbox(async ({ env, stateDir }) => {
      const T0 = Date.parse("2026-12-05T17:00:00Z");
      let clock = T0;
      let upstreamCalls = 0;

      const adapters = {
        copilot: (ctx) =>
          collectCopilotGh({
            env: ctx.env,
            now: ctx.now,
            previousFailures: ctx.previousFailures,
            runCommand: async () => {
              upstreamCalls++;
              clock += 7_000;
              return {
                code: 1,
                stdout:
                  'HTTP/2.0 429 Too Many Requests\r\nRetry-After: 120\r\n\r\n{"message":"rate limited"}',
                stderr: "",
                timedOut: false,
                stdoutOverflow: false,
                spawnError: null,
              };
            },
          }),
      };

      const first = await collectQuota({
        stateDir,
        env,
        fresh: true,
        provider: "copilot",
        now: () => clock,
        adapters,
      });
      assert.equal(upstreamCalls, 1);
      assert.equal(first.pools[0].raw_status, "rate_limited");
      assert.equal(first.pools[0].retry_at_ms, T0 + 127_000);

      clock = T0 + 121_000;
      const at121s = await collectQuota({
        stateDir,
        env,
        fresh: true,
        provider: "copilot",
        now: () => clock,
        adapters,
      });
      assert.equal(upstreamCalls, 1);
      assert.equal(at121s.pools[0].cooldown_active, true);

      clock = T0 + 126_999;
      const at126s = await collectQuota({
        stateDir,
        env,
        fresh: true,
        provider: "copilot",
        now: () => clock,
        adapters,
      });
      assert.equal(upstreamCalls, 1);
      assert.equal(at126s.pools[0].cooldown_active, true);

      clock = T0 + 127_000;
      await collectQuota({
        stateDir,
        env,
        fresh: true,
        provider: "copilot",
        now: () => clock,
        adapters,
      });
      assert.equal(upstreamCalls, 2);
    });

    // 8b. Copilot HTTP 503 advancing-clock test (+5s request duration + Retry-After: 120)
    await withSandbox(async ({ env, stateDir }) => {
      const T0 = Date.parse("2026-12-05T17:00:00Z");
      let clock = T0;
      let upstreamCalls = 0;

      const adapters = {
        copilot: (ctx) =>
          collectCopilotGh({
            env: ctx.env,
            now: ctx.now,
            previousFailures: ctx.previousFailures,
            runCommand: async () => {
              upstreamCalls++;
              clock += 5_000;
              return {
                code: 1,
                stdout:
                  'HTTP/2.0 503 Service Unavailable\r\nRetry-After: 120\r\n\r\n{"message":"Service Unavailable"}',
                stderr: "",
                timedOut: false,
                stdoutOverflow: false,
                spawnError: null,
              };
            },
          }),
      };

      const first = await collectQuota({
        stateDir,
        env,
        fresh: true,
        provider: "copilot",
        now: () => clock,
        adapters,
      });
      assert.equal(upstreamCalls, 1);
      assert.equal(first.pools[0].raw_status, "error");
      assert.equal(first.pools[0].retry_at_ms, T0 + 125_000);
      assert.equal(first.collectors.copilot.retry_reason, "http_503_retry_after");

      clock = T0 + 6_000;
      const at6s = await collectQuota({
        stateDir,
        env,
        fresh: true,
        provider: "copilot",
        now: () => clock,
        adapters,
      });
      assert.equal(upstreamCalls, 1);
      assert.equal(at6s.pools[0].cooldown_active, true);

      clock = T0 + 124_000;
      const at124s = await collectQuota({
        stateDir,
        env,
        fresh: true,
        provider: "copilot",
        now: () => clock,
        adapters,
      });
      assert.equal(upstreamCalls, 1);
      assert.equal(at124s.pools[0].cooldown_active, true);

      clock = T0 + 125_000;
      await collectQuota({
        stateDir,
        env,
        fresh: true,
        provider: "copilot",
        now: () => clock,
        adapters,
      });
      assert.equal(upstreamCalls, 2);
    });

    // 8c. API-balance HTTP 503 advancing-clock test (+4s fetch duration + Retry-After: 90)
    await withSandbox(async ({ env, stateDir }) => {
      const T0 = Date.parse("2026-12-05T17:00:00Z");
      let clock = T0;
      let fetchCalls = 0;
      const dsEnv = { ...env, DEEPSEEK_API_KEY: "sk-deepseek-503-test-key" };

      const adapters = {
        deepseek: (ctx) =>
          collectApiBalanceProvider("deepseek", {
            env: ctx.env,
            config: ctx.config,
            db: ctx.db,
            now: ctx.now,
            previousFailures: ctx.previousFailures,
            fetchFn: async () => {
              fetchCalls++;
              clock += 4_000;
              return new Response('{"error":"overloaded"}', {
                status: 503,
                headers: { "Retry-After": "90" },
              });
            },
          }),
      };

      const first = await collectQuota({
        stateDir,
        env: dsEnv,
        fresh: true,
        provider: "deepseek",
        now: () => clock,
        adapters,
      });
      assert.equal(fetchCalls, 1);
      assert.equal(first.pools[0].raw_status, "error");
      assert.equal(first.pools[0].retry_at_ms, T0 + 94_000);
      assert.equal(first.collectors.deepseek.retry_reason, "http_503_retry_after");

      clock = T0 + 5_000;
      const at5s = await collectQuota({
        stateDir,
        env: dsEnv,
        fresh: true,
        provider: "deepseek",
        now: () => clock,
        adapters,
      });
      assert.equal(fetchCalls, 1);
      assert.equal(at5s.pools[0].cooldown_active, true);

      clock = T0 + 93_999;
      const at93s = await collectQuota({
        stateDir,
        env: dsEnv,
        fresh: true,
        provider: "deepseek",
        now: () => clock,
        adapters,
      });
      assert.equal(fetchCalls, 1);
      assert.equal(at93s.pools[0].cooldown_active, true);

      clock = T0 + 94_000;
      await collectQuota({
        stateDir,
        env: dsEnv,
        fresh: true,
        provider: "deepseek",
        now: () => clock,
        adapters,
      });
      assert.equal(fetchCalls, 2);
    });
  });

  // 9. Phase 2 empirical P75 shrinkage, Phase 1 DB migration, & window_crossed=1 exclusion
  await runTest("calibration: P75 shrinkage, Phase 1 DB migration, and window_crossed exclusion", async () => {
    await withSandbox(async ({ stateDir, env }) => {
      // 9a. Phase 1 SQLite DB upgrades seamlessly to schema v2 without dropping rows
      const dbPath = path.join(stateDir, "quota.sqlite");
      const legacyDb = new DatabaseSync(dbPath);
      legacyDb.exec(`
        CREATE TABLE quota_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        INSERT INTO quota_meta (key, value) VALUES ('schema_version', '1');
        CREATE TABLE task_runs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          task_id TEXT UNIQUE,
          size_class TEXT,
          role TEXT,
          provider TEXT NOT NULL,
          pool_id TEXT NOT NULL,
          model TEXT,
          started_at_ms INTEGER NOT NULL,
          finished_at_ms INTEGER,
          pre_rem_5h_pct REAL,
          post_rem_5h_pct REAL,
          pre_rem_7d_pct REAL,
          post_rem_7d_pct REAL,
          delta_5h_pct REAL,
          delta_7d_pct REAL,
          outcome TEXT,
          estimated_usd REAL
        );
        INSERT INTO task_runs (
          task_id, size_class, role, provider, pool_id, model,
          started_at_ms, finished_at_ms, delta_5h_pct, delta_7d_pct, outcome
        ) VALUES ('legacy-run-1', 'S', 'coding', 'codex', 'codex:default', 'gpt-5.3-codex', 1764000000000, 1764000060000, 4.0, 1.0, 'success');
      `);
      legacyDb.close();

      const nowMs = 1764000060000 + 3600_000;
      await withQuotaStore(stateDir, (db) => {
        const ver = db.prepare("SELECT value FROM quota_meta WHERE key = 'schema_version'").get();
        assert.equal(ver.value, "3");
        const legacy = db.prepare("SELECT * FROM task_runs WHERE task_id = 'legacy-run-1'").get();
        assert.equal(legacy.window_crossed, 0);
        assert.equal(legacy.delta_5h_pct, 4.0);

        // Cold-start priors (n = 0)
        assert.deepEqual(COLD_START_PRIORS.S, { w5: 2.0, w7: 0.5, w30: 1.0 });
        assert.deepEqual(COLD_START_PRIORS.M, { w5: 8.0, w7: 2.0, w30: 3.5 });
        assert.deepEqual(COLD_START_PRIORS.L, { w5: 20.0, w7: 6.0, w30: 9.5 });
        assert.deepEqual(COLD_START_PRIORS.XL, { w5: 40.0, w7: 12.0, w30: 18.0 });

        const cold = calibratePoolTaskDelta(db, "antigravity:gemini", "M", nowMs);
        assert.equal(cold.samples_total, 0);
        assert.deepEqual(cold.est_delta, { w5: 8.0, w7: 2.0, w30: 3.5 });

        // P75 math check
        assert.equal(computeP75([1, 2, 3, 4, 5]), 4);
        assert.equal(computeP75([10]), 10);
        assert.equal(computeP75([]), null);

        // Insert 5 non-crossed samples + 2 extreme window_crossed=1 outliers + 1 stale >30d sample
        const insertStmt = db.prepare(`
          INSERT INTO task_runs (
            task_id, size_class, role, provider, pool_id, model,
            started_at_ms, finished_at_ms, delta_5h_pct, delta_7d_pct, delta_30d_pct,
            window_crossed, outcome
          ) VALUES (?, 'M', 'coding', 'antigravity', 'antigravity:gemini', 'gemini-2.5-pro', ?, ?, ?, ?, NULL, ?, 'success')
        `);
        const samples5h = [10, 12, 14, 16, 20]; // P75 = 16
        const samples7d = [2, 3, 4, 5, 6]; // P75 = 5
        for (let i = 0; i < 5; i++) {
          insertStmt.run(
            `calib-ok-${i}`,
            nowMs - (10 - i) * 60_000,
            nowMs - (9 - i) * 60_000,
            samples5h[i],
            samples7d[i],
            0
          );
        }
        // Crossed window outliers MUST never enter P75
        insertStmt.run("calib-crossed-1", nowMs - 30_000, nowMs - 20_000, 99.0, 99.0, 1);
        insertStmt.run("calib-crossed-2", nowMs - 20_000, nowMs - 10_000, 88.0, 88.0, 1);
        // Stale >30d run must not enter P75
        const staleTs = nowMs - 35 * 86_400_000;
        insertStmt.run("calib-stale", staleTs - 1000, staleTs, 95.0, 95.0, 0);

        const cal = calibratePoolTaskDelta(db, "antigravity:gemini", "M", nowMs);
        assert.equal(SHRINKAGE_K, 5);
        assert.equal(cal.samples_total, 5);
        assert.equal(cal.p75.w5, 16);
        assert.equal(cal.p75.w7, 5);
        // Shrinkage: (5 * 8 + 5 * 16) / 10 = 12; (5 * 2 + 5 * 5) / 10 = 3.5
        assert.equal(cal.est_delta.w5, 12);
        assert.equal(cal.est_delta.w7, 3.5);

        // Fix #6 regression: completed non-crossed usage_limited and failed runs ARE included in P75,
        // while unfinished runs (finished_at_ms IS NULL) and window_crossed=1 runs remain excluded.
        db.prepare(`
          INSERT INTO task_runs (
            task_id, size_class, role, provider, pool_id, model,
            started_at_ms, finished_at_ms, delta_5h_pct, delta_7d_pct, window_crossed, outcome
          ) VALUES
            ('calib-ul-1', 'L', 'coding', 'codex', 'codex:default', 'gpt-5.3-codex', ?, ?, 2.0, 0.5, 0, 'success'),
            ('calib-ul-2', 'L', 'coding', 'codex', 'codex:default', 'gpt-5.3-codex', ?, ?, 4.0, 1.0, 0, 'usage_limited'),
            ('calib-fail-1', 'L', 'coding', 'codex', 'codex:default', 'gpt-5.3-codex', ?, ?, 6.0, 1.5, 0, 'failed'),
            ('calib-unfin', 'L', 'coding', 'codex', 'codex:default', 'gpt-5.3-codex', ?, NULL, 99.0, 99.0, 0, NULL),
            ('calib-cross-ul', 'L', 'coding', 'codex', 'codex:default', 'gpt-5.3-codex', ?, ?, 99.0, 99.0, 1, 'usage_limited')
        `).run(
          nowMs - 5000, nowMs - 4000,
          nowMs - 4000, nowMs - 3000,
          nowMs - 3000, nowMs - 2000,
          nowMs - 2000,
          nowMs - 1500, nowMs - 1000
        );
        const calMixed = calibratePoolTaskDelta(db, "codex:default", "L", nowMs);
        assert.equal(calMixed.samples_total, 3);
        // [2, 4, 6] => P75 = 4 + 0.5*(6-4) = 5.0; shrinkage (5*20 + 3*5)/8 = 115/8 = 14.375
        assert.equal(calMixed.p75.w5, 5);
        assert.equal(calMixed.est_delta.w5, 14.375);

        // Round 2 Fix #1 regression: single <=30-run cohort per (pool_id, task_size);
        // 30 older 7d-only runs + 30 newer 5h-only runs => cohort has only the 30 newer 5h runs,
        // samples_total === 30, and 7d falls back cleanly to M cold-start prior (2.0%, NOT 26%).
        const cohortStmt = db.prepare(`
          INSERT INTO task_runs (
            task_id, size_class, role, provider, pool_id, model,
            started_at_ms, finished_at_ms, delta_5h_pct, delta_7d_pct, window_crossed, outcome
          ) VALUES (?, 'M', 'coding', 'antigravity', 'antigravity:claude_gpt', 'claude-sonnet-4-5', ?, ?, ?, ?, 0, 'success')
        `);
        for (let i = 0; i < 30; i++) {
          cohortStmt.run(
            `cohort-old-7d-${i}`,
            nowMs - (100 - i) * 60_000,
            nowMs - (99 - i) * 60_000,
            null,
            26.0
          );
        }
        for (let i = 0; i < 30; i++) {
          cohortStmt.run(
            `cohort-new-5h-${i}`,
            nowMs - (50 - i) * 60_000,
            nowMs - (49 - i) * 60_000,
            12.0,
            null
          );
        }
        const calCohort = calibratePoolTaskDelta(db, "antigravity:claude_gpt", "M", nowMs);
        assert.equal(calCohort.samples_total, 30);
        assert.equal(calCohort.sample_counts.w5, 30);
        assert.equal(calCohort.sample_counts.w7, 0);
        assert.equal(calCohort.p75.w5, 12);
        assert.equal(calCohort.p75.w7, null);
        assert.equal(calCohort.est_delta.w7, COLD_START_PRIORS.M.w7);
      });

      // 9b. recordRunStart / recordRunFinish window_crossed detection (after > before AND reset advance AND idle activation)
      let clock = 1764500000000;
      let snap5h = 80;
      let reset5h = clock + 3 * 3600_000;
      let snap7d = 70;
      let reset7d = clock + 5 * 86_400_000;
      let inactive5h = 0;

      const adapters = {
        antigravity: async () => ({
          status: "ok",
          retryAtMs: 0,
          retryReason: null,
          snapshots: [
            {
              provider: "antigravity",
              pool_id: "antigravity:gemini",
              pool_label: "Gemini Models",
              source_tier: "tier1_native",
              precision: "exact",
              w5: inactive5h
                ? { rem_pct: 100, reset_at_ms: null, inactive: 1 }
                : { rem_pct: snap5h, reset_at_ms: reset5h, inactive: 0 },
              w7: { rem_pct: snap7d, reset_at_ms: reset7d, inactive: 0 },
              raw_status: "ok",
            },
          ],
        }),
        codex: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        copilot: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        deepseek: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        kimi: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        openrouter: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
      };

      // Case 1: Normal run (after <= before, same reset timestamp) -> window_crossed = 0
      await recordRunStart({
        stateDir,
        env,
        now: () => clock,
        adapters,
        run_id: "run-normal",
        task_size: "S",
        task_role: "coding",
        pool_id: "antigravity:gemini",
        model_id: "gemini-2.5-pro",
      });
      clock += 60_000;
      snap5h = 77;
      snap7d = 69.5;
      const finNormal = await recordRunFinish({
        stateDir,
        env,
        now: () => clock,
        adapters,
        run_id: "run-normal",
        outcome: "success",
        total_tokens: 4500,
      });
      assert.equal(finNormal.window_crossed, 0);
      assert.equal(finNormal.run.delta_5h_pct, 3);
      assert.equal(finNormal.run.delta_7d_pct, 0.5);

      // Case 2: after > before -> window_crossed = 1 and delta nullified
      clock += 60_000;
      await recordRunStart({
        stateDir,
        env,
        now: () => clock,
        adapters,
        run_id: "run-crossed-up",
        task_size: "S",
        task_role: "coding",
        pool_id: "antigravity:gemini",
        model_id: "gemini-2.5-pro",
      });
      clock += 60_000;
      snap5h = 100;
      reset5h = clock + 5 * 3600_000;
      const finUp = await recordRunFinish({
        stateDir,
        env,
        now: () => clock,
        adapters,
        run_id: "run-crossed-up",
        outcome: "success",
      });
      assert.equal(finUp.window_crossed, 1);
      assert.equal(finUp.run.delta_5h_pct, null);

      // Case 3: reset timestamp advanced even while after <= before -> window_crossed = 1
      clock += 60_000;
      snap5h = 90;
      await recordRunStart({
        stateDir,
        env,
        now: () => clock,
        adapters,
        run_id: "run-crossed-reset",
        task_size: "S",
        task_role: "coding",
        pool_id: "antigravity:gemini",
        model_id: "gemini-2.5-pro",
      });
      clock += 60_000;
      snap5h = 85; // lower than pre, yet reset timestamp moved forward!
      reset5h += 5 * 3600_000;
      const finReset = await recordRunFinish({
        stateDir,
        env,
        now: () => clock,
        adapters,
        run_id: "run-crossed-reset",
        outcome: "success",
      });
      assert.equal(finReset.window_crossed, 1);
      assert.equal(finReset.run.delta_5h_pct, null);

      // Case 4: Idle 5h clock activation (pre reset null -> post reset active, after <= 100) -> window_crossed = 0
      clock += 60_000;
      inactive5h = 1;
      await recordRunStart({
        stateDir,
        env,
        now: () => clock,
        adapters,
        run_id: "run-idle-activate",
        task_size: "S",
        task_role: "coding",
        pool_id: "antigravity:gemini",
        model_id: "gemini-2.5-pro",
      });
      clock += 60_000;
      inactive5h = 0;
      snap5h = 96;
      reset5h = clock + 5 * 3600_000;
      const finActivate = await recordRunFinish({
        stateDir,
        env,
        now: () => clock,
        adapters,
        run_id: "run-idle-activate",
        outcome: "success",
      });
      assert.equal(finActivate.window_crossed, 0);
      assert.equal(finActivate.run.delta_5h_pct, 4);
    });
  });

  // 10. 5 Canonical routing replay scenarios, preferred-agent, and strict enum checks
  await runTest("router: 5 canonical routing scenarios, borderline_near_reset, preferred-agent, and enum validation", async () => {
    const nowMs = Date.parse("2026-12-05T18:00:00Z");
    const H = 3600_000;
    const D = 86_400_000;
    const MIN = 60_000;

    // Strict enum validation (exact canonical casing, no coercion, and pure evaluateRecommendation with omitted config)
    assert.throws(() => validateTaskSize("XS"), /Invalid task_size/);
    assert.throws(() => validateTaskSize("m"), /Invalid task_size/);
    assert.throws(() => validateTaskSize(123), /Invalid task_size/);
    assert.throws(() => validateTaskRole("planner"), /Invalid task_role/);
    assert.throws(() => validateTaskRole("CODING"), /Invalid task_role/);
    assert.throws(() => validateTaskRole(null), /Invalid task_role/);
    assert.equal(evaluateRecommendation({ pools: [], task_size: "S", task_role: "fast", nowMs }).action, "defer");

    // Scenario 1: All-full (win_5h_inactive == 1 preservation + frontier protection for S/fast)
    {
      const pools = [
        {
          provider: "antigravity",
          pool_id: "antigravity:claude_gpt",
          pool_label: "Claude and GPT models",
          precision: "exact",
          source_tier: "tier1_native",
          raw_status: "ok",
          win_5h_inactive: 1,
          w5: { rem_pct: 100, reset_at_ms: null, window_mins: 300, inactive: 1 },
          w7: { rem_pct: 100, reset_at_ms: nowMs + 7 * D, window_mins: 10080, inactive: 0 },
          w30: null,
        },
        {
          provider: "antigravity",
          pool_id: "antigravity:gemini",
          pool_label: "Gemini Models",
          precision: "exact",
          source_tier: "tier1_native",
          raw_status: "ok",
          win_5h_inactive: 0,
          w5: { rem_pct: 100, reset_at_ms: nowMs + 2 * H, window_mins: 300, inactive: 0 },
          w7: { rem_pct: 100, reset_at_ms: nowMs + 5 * D, window_mins: 10080, inactive: 0 },
          w30: null,
        },
        {
          provider: "codex",
          pool_id: "codex:default",
          pool_label: "Codex (pro)",
          precision: "exact",
          source_tier: "tier1_native",
          raw_status: "ok",
          win_5h_inactive: 1,
          w5: { rem_pct: 100, reset_at_ms: null, window_mins: 300, inactive: 1 },
          w7: { rem_pct: 100, reset_at_ms: nowMs + 7 * D, window_mins: 10080, inactive: 0 },
          w30: null,
        },
      ];
      const recFast = evaluateRecommendation({
        pools,
        task_size: "S",
        task_role: "fast",
        nowMs,
      });
      assert.equal(recFast.action, "proceed");
      assert.equal(recFast.selected.pool_id, "antigravity:gemini");
      const claudeEntry = recFast.candidates.find((c) => c.pool_id === "antigravity:claude_gpt");
      assert.equal(claudeEntry.pressure_5h, 0.15);
      assert.ok(claudeEntry.capability_fit < 0.35, "Frontier 7d pool penalized for trivial S/fast task");

      const recCoding = evaluateRecommendation({
        pools,
        task_size: "M",
        task_role: "coding",
        nowMs,
      });
      assert.equal(recCoding.action, "proceed");
      assert.equal(recCoding.selected.pool_id, "antigravity:gemini", "Unopened 5h rolling clock preserved");
    }

    // Scenario 2: Near-expiry 5h rush + borderline_near_reset exemption
    {
      const rushPools = [
        {
          provider: "antigravity",
          pool_id: "antigravity:gemini",
          pool_label: "Gemini Models",
          precision: "exact",
          source_tier: "tier1_native",
          raw_status: "ok",
          win_5h_inactive: 0,
          w5: { rem_pct: 40, reset_at_ms: nowMs + 20 * MIN, window_mins: 300, inactive: 0 },
          w7: { rem_pct: 80, reset_at_ms: nowMs + 5 * D, window_mins: 10080, inactive: 0 },
          w30: null,
        },
        {
          provider: "codex",
          pool_id: "codex:default",
          pool_label: "Codex (pro)",
          precision: "exact",
          source_tier: "tier1_native",
          raw_status: "ok",
          win_5h_inactive: 0,
          w5: { rem_pct: 95, reset_at_ms: nowMs + 4.5 * H, window_mins: 300, inactive: 0 },
          w7: { rem_pct: 95, reset_at_ms: nowMs + 6.5 * D, window_mins: 10080, inactive: 0 },
          w30: null,
        },
      ];
      const recRush = evaluateRecommendation({
        pools: rushPools,
        task_size: "M",
        task_role: "coding",
        nowMs,
      });
      assert.equal(recRush.action, "proceed");
      assert.equal(recRush.selected.pool_id, "antigravity:gemini");
      assert.ok(recRush.selected.waste_urgency > 0.6);

      // Borderline near-reset exemption: M requires 8*1.25=10%; pool has 8.5% with 10m to reset
      const borderlinePools = [
        {
          provider: "antigravity",
          pool_id: "antigravity:gemini",
          pool_label: "Gemini Models",
          precision: "exact",
          source_tier: "tier1_native",
          raw_status: "ok",
          win_5h_inactive: 0,
          w5: { rem_pct: 8.5, reset_at_ms: nowMs + 10 * MIN, window_mins: 300, inactive: 0 },
          w7: { rem_pct: 80, reset_at_ms: nowMs + 5 * D, window_mins: 10080, inactive: 0 },
          w30: null,
        },
        // 0% exhausted pool near reset must STILL fail Gate 1
        {
          provider: "codex",
          pool_id: "codex:default",
          pool_label: "Codex (pro)",
          precision: "exact",
          source_tier: "tier1_native",
          raw_status: "ok",
          win_5h_inactive: 0,
          w5: { rem_pct: 0, reset_at_ms: nowMs + 5 * MIN, window_mins: 300, inactive: 0 },
          w7: { rem_pct: 80, reset_at_ms: nowMs + 5 * D, window_mins: 10080, inactive: 0 },
          w30: null,
        },
      ];
      const recBorder = evaluateRecommendation({
        pools: borderlinePools,
        task_size: "M",
        task_role: "coding",
        nowMs,
      });
      assert.equal(recBorder.action, "proceed");
      assert.equal(recBorder.borderline_near_reset, true);
      assert.equal(recBorder.selected.pool_id, "antigravity:gemini");
      assert.equal(recBorder.selected.gate1_status, "borderline_near_reset");
      assert.equal(recBorder.rejected.some((r) => r.pool_id === "codex:default"), true);

      // Direct Gate 1 unit check when 7d fails -> exemption must NOT apply
      const fail7d = evaluateGate1(
        {
          provider: "antigravity",
          pool_id: "antigravity:gemini",
          raw_status: "ok",
          win_5h_inactive: 0,
          w5: { rem_pct: 8.5, reset_at_ms: nowMs + 10 * MIN, window_mins: 300, inactive: 0 },
          w7: { rem_pct: 1.0, reset_at_ms: nowMs + 5 * D, window_mins: 10080, inactive: 0 },
        },
        COLD_START_PRIORS.M,
        "M",
        nowMs
      );
      assert.equal(fail7d.passed, false);
      assert.equal(fail7d.borderline_near_reset, false);
    }

    // Scenario 3: Expiring 7d heavy dispatch
    {
      const pools = [
        {
          provider: "antigravity",
          pool_id: "antigravity:claude_gpt",
          pool_label: "Claude and GPT models",
          precision: "exact",
          source_tier: "tier1_native",
          raw_status: "ok",
          win_5h_inactive: 0,
          w5: { rem_pct: 85, reset_at_ms: nowMs + 3 * H, window_mins: 300, inactive: 0 },
          w7: { rem_pct: 55, reset_at_ms: nowMs + 6 * H, window_mins: 10080, inactive: 0 },
          w30: null,
        },
        {
          provider: "codex",
          pool_id: "codex:default",
          pool_label: "Codex (pro)",
          precision: "exact",
          source_tier: "tier1_native",
          raw_status: "ok",
          win_5h_inactive: 0,
          w5: { rem_pct: 95, reset_at_ms: nowMs + 4 * H, window_mins: 300, inactive: 0 },
          w7: { rem_pct: 95, reset_at_ms: nowMs + 6.5 * D, window_mins: 10080, inactive: 0 },
          w30: null,
        },
      ];
      const recHeavy = evaluateRecommendation({
        pools,
        task_size: "L",
        task_role: "reasoning",
        nowMs,
      });
      assert.equal(recHeavy.action, "proceed");
      assert.equal(recHeavy.selected.pool_id, "antigravity:claude_gpt");

      // --preferred-agent honors qualified pool (codex:default) without violating Gate 1
      const recPref = evaluateRecommendation({
        pools,
        task_size: "L",
        task_role: "reasoning",
        preferred_agent: "codex",
        nowMs,
      });
      assert.equal(recPref.action, "proceed");
      assert.equal(recPref.selected.pool_id, "codex:default");
      assert.equal(recPref.preferred_agent_honored, true);
    }

    // Scenario 4: Critical exhaustion -> downgrade, overflow_api opt-in & monthly budget cap enforcement
    {
      const borderlineLowSub = [
        {
          provider: "codex",
          pool_id: "codex:default",
          pool_label: "Codex (pro)",
          precision: "exact",
          source_tier: "tier1_native",
          raw_status: "ok",
          win_5h_inactive: 0,
          w5: { rem_pct: 16, reset_at_ms: nowMs + 2 * H, window_mins: 300, inactive: 0 },
          w7: { rem_pct: 20, reset_at_ms: nowMs + 4 * D, window_mins: 10080, inactive: 0 },
          w30: null,
        },
      ];
      // L normally requires 20 * 1.35 = 27% 5h -> fails Level 0, passes Level 1 downgrade (~45% reduction)
      const degraded = evaluateRecommendation({
        pools: borderlineLowSub,
        task_size: "L",
        task_role: "coding",
        allow_degrade: true,
        nowMs,
      });
      assert.equal(degraded.action, "downgrade");
      assert.equal(degraded.degrade_level, 1);
      assert.equal(degraded.selected.pool_id, "codex:default");
      assert.equal(degraded.selected.model, "gpt-5.1-codex-mini");
      assert.equal(degraded.selected.effort, "low");

      // Critical exhaustion (2% 5h) + DeepSeek API available
      const criticalAndApi = [
        {
          provider: "codex",
          pool_id: "codex:default",
          pool_label: "Codex (pro)",
          precision: "exact",
          source_tier: "tier1_native",
          raw_status: "ok",
          win_5h_inactive: 0,
          w5: { rem_pct: 2, reset_at_ms: nowMs + 2 * H, window_mins: 300, inactive: 0 },
          w7: { rem_pct: 30, reset_at_ms: nowMs + 4 * D, window_mins: 10080, inactive: 0 },
          w30: null,
        },
        {
          provider: "deepseek",
          pool_id: "deepseek:api",
          pool_label: "DeepSeek API",
          precision: "estimated",
          source_tier: "manual_budget",
          raw_status: "ok",
          balance_amount: 15.0,
          balance_currency: "USD",
          w5: null,
          w7: null,
          w30: { rem_pct: 50, reset_at_ms: nowMs + 20 * D, window_mins: 43200, inactive: 0 },
        },
      ];

      // Without opt-in, DeepSeek MUST NOT be selected -> defers cleanly
      const noOptIn = evaluateRecommendation({
        pools: criticalAndApi,
        task_size: "M",
        task_role: "coding",
        allow_degrade: true,
        config: {
          monthly_budget_usd: 30,
          overflow_api: { enabled: false, providers: ["deepseek", "openrouter"], monthly_budget_usd: null },
          providers: {},
        },
        nowMs,
      });
      assert.equal(noOptIn.action, "defer");

      // Even with preferred_agent="deepseek", un-opted-in overflow API MUST NOT be chosen
      const prefNoOptIn = evaluateRecommendation({
        pools: criticalAndApi,
        task_size: "M",
        task_role: "coding",
        preferred_agent: "deepseek",
        config: {
          monthly_budget_usd: 30,
          overflow_api: { enabled: false, providers: ["deepseek"], monthly_budget_usd: null },
          providers: {},
        },
        nowMs,
      });
      assert.equal(prefNoOptIn.action, "defer");

      // With opt-in and within monthly budget cap -> selects overflow_api
      const optedIn = evaluateRecommendation({
        pools: criticalAndApi,
        task_size: "M",
        task_role: "coding",
        config: {
          monthly_budget_usd: 30,
          overflow_api: { enabled: true, providers: ["deepseek"], monthly_budget_usd: 30 },
          providers: {},
        },
        monthlySpendByProvider: { deepseek: 5 },
        nowMs,
      });
      assert.equal(optedIn.action, "overflow_api");
      assert.equal(optedIn.degrade_level, 2);
      assert.equal(optedIn.selected.pool_id, "deepseek:api");

      // Budget cap exhausted ($30/$30 spent) -> refuses overflow_api and defers
      const overCap = evaluateRecommendation({
        pools: criticalAndApi,
        task_size: "M",
        task_role: "coding",
        config: {
          monthly_budget_usd: 30,
          overflow_api: { enabled: true, providers: ["deepseek"], monthly_budget_usd: 30 },
          providers: {},
        },
        monthlySpendByProvider: { deepseek: 30 },
        nowMs,
      });
      assert.equal(overCap.action, "defer");
    }

    // Scenario 5: Universal exhaustion -> defer with exact next_safe_at_ms & delay_minutes
    {
      const exhaustedPools = [
        {
          provider: "antigravity",
          pool_id: "antigravity:gemini",
          pool_label: "Gemini Models",
          precision: "exact",
          source_tier: "tier1_native",
          raw_status: "ok",
          win_5h_inactive: 0,
          // Fails only 5h -> safe at now + 90m
          w5: { rem_pct: 5, reset_at_ms: nowMs + 90 * MIN, window_mins: 300, inactive: 0 },
          w7: { rem_pct: 70, reset_at_ms: nowMs + 4 * D, window_mins: 10080, inactive: 0 },
          w30: null,
        },
        {
          provider: "codex",
          pool_id: "codex:default",
          pool_label: "Codex (pro)",
          precision: "exact",
          source_tier: "tier1_native",
          raw_status: "ok",
          win_5h_inactive: 0,
          // Fails BOTH 5h (20m) AND 7d (48h) -> safe only at max(20m, 48h) = 48h!
          w5: { rem_pct: 1, reset_at_ms: nowMs + 20 * MIN, window_mins: 300, inactive: 0 },
          w7: { rem_pct: 1, reset_at_ms: nowMs + 48 * H, window_mins: 10080, inactive: 0 },
          w30: null,
        },
      ];
      const deferred = evaluateRecommendation({
        pools: exhaustedPools,
        task_size: "L",
        task_role: "coding",
        preferred_agent: "codex", // must NOT override Gate 1
        nowMs,
      });
      assert.equal(deferred.action, "defer");
      assert.equal(deferred.degrade_level, 3);
      assert.equal(deferred.selected, null);
      assert.equal(deferred.preferred_agent_honored, false);
      assert.equal(deferred.next_safe_at_ms, nowMs + 90 * MIN);
      assert.equal(deferred.delay_minutes, 90);
      assert.equal(deferred.next_safe_at_iso, new Date(nowMs + 90 * MIN).toISOString());

      // Fix #5a: Unified effective monthly cap ($30 default, $100 overflow override, $40 spend => $60 / 60% remaining)
      await withSandbox(async ({ stateDir, env }) => {
        const overflowCfg = {
          monthly_budget_usd: 30,
          overflow_api: {
            enabled: true,
            providers: ["deepseek"],
            monthly_budget_usd: 100,
          },
          providers: {},
        };
        await withQuotaStore(stateDir, async (db) => {
          insertTelemetryRows(db, [
            {
              source: "pi",
              file_hash: "cap-override-h1",
              line_offset: 0,
              timestamp_ms: nowMs - 1000,
              provider: "deepseek",
              model: "deepseek-chat",
              pool_id: "deepseek:api",
              turns: 1,
              input_tokens: 1000,
              output_tokens: 500,
              cache_read_tokens: 0,
              cache_write_tokens: 0,
              estimated_usd: 40,
            },
          ]);
          const dsSnapRes = await collectApiBalanceProvider("deepseek", {
            env: { ...env, DEEPSEEK_API_KEY: "sk-deepseek-override-test" },
            config: overflowCfg,
            db,
            now: () => nowMs,
            fetchFn: async () =>
              new Response(
                JSON.stringify({
                  is_available: true,
                  balance_infos: [{ currency: "USD", total_balance: "100.00" }],
                }),
                { status: 200 }
              ),
          });
          assert.equal(dsSnapRes.snapshots[0].w30.rem_pct, 60);
          assert.equal(dsSnapRes.snapshots[0].extra.monthly_cap_usd, 100);

          const recUnified = evaluateRecommendation({
            pools: [
              {
                provider: "codex",
                pool_id: "codex:default",
                pool_label: "Codex (pro)",
                precision: "exact",
                source_tier: "tier1_native",
                raw_status: "ok",
                win_5h_inactive: 0,
                w5: { rem_pct: 1, reset_at_ms: nowMs + 2 * H, window_mins: 300, inactive: 0 },
                w7: { rem_pct: 1, reset_at_ms: nowMs + 48 * H, window_mins: 10080, inactive: 0 },
              },
              {
                ...dsSnapRes.snapshots[0],
                // Even if a stale cached projection showed 0% from $30 default, balance + cap agrees on 60%
                w30: { rem_pct: 0, reset_at_ms: nowMs + 20 * D, window_mins: 43200, inactive: 0 },
              },
            ],
            config: overflowCfg,
            monthlySpendByProvider: { deepseek: 40 },
            task_size: "M",
            task_role: "coding",
            nowMs,
          });
          assert.equal(recUnified.action, "overflow_api");
          assert.equal(recUnified.selected.pool_id, "deepseek:api");
          assert.equal(recUnified.selected.monthly_cap_usd, 100);
          assert.equal(recUnified.selected.cap_remaining_pct, 60);
        });
      });

      // Fix #5b: defer considers eligible downgrade reset path (+1h) over full-effort (+24h)
      {
        const degradeDeferPools = [
          {
            provider: "codex",
            pool_id: "codex:default",
            pool_label: "Codex (pro)",
            precision: "exact",
            source_tier: "tier1_native",
            raw_status: "ok",
            win_5h_inactive: 0,
            // M full: w5 req=10%, w7 req=2.5% (both fail -> +24h).
            // M downgrade (0.55x): w5 req=5.5% (fails -> +1h), w7 req=1.375% (2.0% PASSES!) -> safe at +1h!
            w5: { rem_pct: 1.0, reset_at_ms: nowMs + 60 * MIN, window_mins: 300, inactive: 0 },
            w7: { rem_pct: 2.0, reset_at_ms: nowMs + 24 * H, window_mins: 10080, inactive: 0 },
            w30: null,
          },
        ];
        const withDegrade = evaluateRecommendation({
          pools: degradeDeferPools,
          task_size: "M",
          task_role: "coding",
          allow_degrade: true,
          nowMs,
        });
        assert.equal(withDegrade.action, "defer");
        assert.equal(withDegrade.next_safe_at_ms, nowMs + 60 * MIN);
        assert.equal(withDegrade.delay_minutes, 60);

        const withoutDegrade = evaluateRecommendation({
          pools: degradeDeferPools,
          task_size: "M",
          task_role: "coding",
          allow_degrade: false,
          nowMs,
        });
        assert.equal(withoutDegrade.action, "defer");
        assert.equal(withoutDegrade.next_safe_at_ms, nowMs + 24 * H);
      }

      // Fix #5c: defer considers earlier opt-in overflow_api monthly reset (+6h) vs subscription (+48h)
      {
        const overflowDeferPools = [
          {
            provider: "codex",
            pool_id: "codex:default",
            pool_label: "Codex (pro)",
            precision: "exact",
            source_tier: "tier1_native",
            raw_status: "ok",
            win_5h_inactive: 0,
            w5: { rem_pct: 1, reset_at_ms: nowMs + 2 * H, window_mins: 300, inactive: 0 },
            w7: { rem_pct: 1, reset_at_ms: nowMs + 48 * H, window_mins: 10080, inactive: 0 },
            w30: null,
          },
          {
            provider: "deepseek",
            pool_id: "deepseek:api",
            pool_label: "DeepSeek API",
            precision: "estimated",
            source_tier: "manual_budget",
            raw_status: "ok",
            balance_amount: 25.0,
            balance_currency: "USD",
            w5: null,
            w7: null,
            w30: { rem_pct: 0, reset_at_ms: nowMs + 6 * H, window_mins: 43200, inactive: 0 },
          },
        ];
        const optInDefer = evaluateRecommendation({
          pools: overflowDeferPools,
          task_size: "M",
          task_role: "coding",
          config: {
            monthly_budget_usd: 30,
            overflow_api: { enabled: true, providers: ["deepseek"], monthly_budget_usd: null },
            providers: {},
          },
          monthlySpendByProvider: { deepseek: 30 },
          nowMs,
        });
        assert.equal(optInDefer.action, "defer");
        assert.equal(optInDefer.next_safe_at_ms, nowMs + 6 * H);
        assert.equal(optInDefer.delay_minutes, 360);

        const optOutDefer = evaluateRecommendation({
          pools: overflowDeferPools,
          task_size: "M",
          task_role: "coding",
          config: {
            monthly_budget_usd: 30,
            overflow_api: { enabled: false, providers: ["deepseek"], monthly_budget_usd: null },
            providers: {},
          },
          monthlySpendByProvider: { deepseek: 30 },
          nowMs,
        });
        assert.equal(optOutDefer.action, "defer");
        assert.equal(optOutDefer.next_safe_at_ms, nowMs + 48 * H);
      }
    }
  });

  // 11. JSON-RPC 2.0 stdio MCP server roundtrips & error handling
  await runTest("mcp: JSON-RPC 2.0 initialize, tools/list, all 4 tools/call roundtrips, and error handling", async () => {
    await withSandbox(async ({ binDir, stateDir, env }) => {
      const agySnapState = { w5Rem: 88, w7Rem: 70 };
      const agyStateFile = path.join(stateDir, "mock-agy-state.json");
      fs.writeFileSync(agyStateFile, JSON.stringify(agySnapState), "utf8");

      writeExecutable(
        path.join(binDir, "agy"),
        `#!/usr/bin/env node
import fs from "node:fs";
if (process.argv[2] === "--version") { console.log("1.5.22"); process.exit(0); }
const s = JSON.parse(fs.readFileSync(${JSON.stringify(agyStateFile)}, "utf8"));
console.log(JSON.stringify({
  status: "SUCCESS",
  num_turns: 0,
  conversation_id: "",
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            { id: "gemini-weekly", window: "weekly", remaining_fraction: s.w7Rem / 100, reset_time: "2026-12-10T16:00:00Z" },
            { id: "gemini-5h", window: "5h", remaining_fraction: s.w5Rem / 100, reset_time: "2026-12-05T21:00:00Z" }
          ]
        }
      ]
    }
  }
}));
`
      );
      writeExecutable(path.join(binDir, "codex"), "#!/bin/sh\nexit 1\n");
      writeExecutable(path.join(binDir, "gh"), "#!/bin/sh\nexit 1\n");

      const child = spawn(QUOTA_BIN, ["mcp"], {
        env,
        stdio: ["pipe", "pipe", "pipe"],
      });

      let stdoutBuf = "";
      let stderrBuf = "";
      const queue = [];
      let waiter = null;

      child.stderr.on("data", (d) => {
        stderrBuf += d.toString("utf8");
      });
      child.stdout.on("data", (chunk) => {
        stdoutBuf += chunk.toString("utf8");
        let idx;
        while ((idx = stdoutBuf.indexOf("\n")) !== -1) {
          const line = stdoutBuf.slice(0, idx).trim();
          stdoutBuf = stdoutBuf.slice(idx + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          if (waiter) {
            const resolve = waiter;
            waiter = null;
            resolve(msg);
          } else {
            queue.push(msg);
          }
        }
      });

      const nextMsg = () =>
        queue.length
          ? Promise.resolve(queue.shift())
          : new Promise((resolve, reject) => {
              const t = setTimeout(
                () => reject(new Error(`Timeout waiting for quota mcp reply; stderr=${stderrBuf}`)),
                8000
              );
              waiter = (m) => {
                clearTimeout(t);
                resolve(m);
              };
            });

      const rpc = async (obj) => {
        child.stdin.write(JSON.stringify(obj) + "\n");
        if (obj.id === undefined) return null;
        return nextMsg();
      };

      try {
        const initRes = await rpc({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-03-26", clientInfo: { name: "test", version: "1.0" } },
        });
        assert.equal(initRes.result.protocolVersion, "2025-03-26");
        assert.equal(initRes.result.serverInfo.name, "orca-quota");

        // Notification produces zero output
        await rpc({ jsonrpc: "2.0", method: "notifications/initialized" });

        const listRes = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" });
        const toolNames = listRes.result.tools.map((t) => t.name);
        assert.deepEqual(toolNames, [
          "quota_status",
          "quota_recommend",
          "quota_record_run",
          "quota_history",
        ]);

        // 1. quota_status
        const statusRes = await rpc({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "quota_status", arguments: { fresh: true, provider: "antigravity" } },
        });
        assert.ok(!statusRes.result.isError);
        const statusPayload = JSON.parse(statusRes.result.content[0].text);
        assert.equal(statusPayload.pools[0].pool_id, "antigravity:gemini");
        assert.equal(statusPayload.pools[0].w5.rem_pct, 88);

        // 2. quota_recommend
        const recRes = await rpc({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: {
            name: "quota_recommend",
            arguments: { task_size: "M", task_role: "coding", caller: "infra-builder" },
          },
        });
        assert.ok(!recRes.result.isError);
        const recPayload = JSON.parse(recRes.result.content[0].text);
        assert.equal(recPayload.action, "proceed");
        assert.equal(recPayload.selected.pool_id, "antigravity:gemini");
        assert.equal(recPayload.caller, "infra-builder");

        // 3a. quota_record_run start
        const startRes = await rpc({
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: {
            name: "quota_record_run",
            arguments: {
              phase: "start",
              run_id: "mcp-run-1",
              task_size: "M",
              task_role: "coding",
              pool_id: "antigravity:gemini",
              model_id: "gemini-2.5-pro",
              effort: "medium",
              caller: "infra-builder",
            },
          },
        });
        assert.ok(!startRes.result.isError);
        const startPayload = JSON.parse(startRes.result.content[0].text);
        assert.equal(startPayload.run.pre_rem_5h_pct, 88);

        // Simulate consumption during run
        fs.writeFileSync(agyStateFile, JSON.stringify({ w5Rem: 81, w7Rem: 68 }), "utf8");

        // 3b. quota_record_run finish
        const finishRes = await rpc({
          jsonrpc: "2.0",
          id: 6,
          method: "tools/call",
          params: {
            name: "quota_record_run",
            arguments: {
              phase: "finish",
              run_id: "mcp-run-1",
              outcome: "success",
              total_tokens: 18500,
            },
          },
        });
        assert.ok(!finishRes.result.isError);
        const finishPayload = JSON.parse(finishRes.result.content[0].text);
        assert.equal(finishPayload.window_crossed, 0);
        assert.equal(finishPayload.run.delta_5h_pct, 7);
        assert.equal(finishPayload.run.delta_7d_pct, 2);

        // 4. quota_history
        const histRes = await rpc({
          jsonrpc: "2.0",
          id: 7,
          method: "tools/call",
          params: {
            name: "quota_history",
            arguments: { days: 30, group_by: "model" },
          },
        });
        assert.ok(!histRes.result.isError);
        const histPayload = JSON.parse(histRes.result.content[0].text);
        assert.equal(histPayload.totals.runs, 1);
        assert.equal(histPayload.totals.completed_runs, 1);
        assert.equal(histPayload.groups[0].key, "gemini-2.5-pro");
        assert.equal(histPayload.groups[0].p75_delta_5h_pct, 7);

        // Error handling: parse error (-32700), unknown method (-32601), unknown tool (-32601), bad tool args (isError)
        child.stdin.write("{not-valid-json\n");
        const parseErr = await nextMsg();
        assert.equal(parseErr.error.code, -32700);

        const unknownMethod = await rpc({ jsonrpc: "2.0", id: 8, method: "no/such/method" });
        assert.equal(unknownMethod.error.code, -32601);

        const unknownTool = await rpc({
          jsonrpc: "2.0",
          id: 9,
          method: "tools/call",
          params: { name: "nonexistent_tool", arguments: {} },
        });
        assert.equal(unknownTool.error.code, -32601);

        const badArgs = await rpc({
          jsonrpc: "2.0",
          id: 10,
          method: "tools/call",
          params: { name: "quota_recommend", arguments: { task_size: "HUGE", task_role: "coding" } },
        });
        assert.equal(badArgs.result.isError, true);

        await assert.rejects(
          () => recordRunFinish({ stateDir, env, run_id: "r", outcome: "success", total_tokens: true }),
          /non-negative integer/
        );
        await assert.rejects(
          () => getQuotaHistory({ stateDir, env, days: true }),
          /between 1 and 365/
        );

        // Oversized line (> 1 MiB cap) returns JSON-RPC -32600 without crashing or OOM
        child.stdin.write(`${"x".repeat(1024 * 1024 + 64)}\n`);
        const oversizeErr = await nextMsg();
        assert.equal(oversizeErr.error.code, -32600);
        assert.match(oversizeErr.error.message, /byte limit/);

        child.stdin.end();
        const exitCode = await new Promise((resolve) => child.once("close", resolve));
        assert.equal(exitCode, 0);
        assert.equal(stderrBuf, "");
      } finally {
        if (child.exitCode === null) {
          child.kill("SIGKILL");
        }
      }

      assertDbFreeOfStrings(stateDir, DECOY_SECRETS);
    });

    // Fix #4 regression: bounded queue, stdin pause/resume flow control, batch cap, and stdout drain backpressure
    await withSandbox(async ({ stateDir, env }) => {
      const mockInput = new PassThrough();
      let pauseCount = 0;
      let resumeCount = 0;
      const origPause = mockInput.pause.bind(mockInput);
      const origResume = mockInput.resume.bind(mockInput);
      mockInput.pause = () => {
        pauseCount++;
        return origPause();
      };
      mockInput.resume = () => {
        resumeCount++;
        return origResume();
      };

      const writtenLines = [];
      let applyBackpressureOnNextWrite = false;
      const mockOutput = new EventEmitter();
      mockOutput.write = (chunk) => {
        writtenLines.push(JSON.parse(String(chunk).trim()));
        if (applyBackpressureOnNextWrite) {
          applyBackpressureOnNextWrite = false;
          return false;
        }
        return true;
      };

      let releaseSlowHandler = null;
      const slowAdapters = {
        antigravity: async () => {
          await new Promise((resolve) => {
            releaseSlowHandler = resolve;
          });
          return { skipped: true, status: "skipped", snapshots: [] };
        },
        codex: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        copilot: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        deepseek: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        kimi: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        openrouter: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
      };

      const serverDone = runStdioServer({
        stateDir,
        env,
        adapters: slowAdapters,
        input: mockInput,
        output: mockOutput,
        maxPendingRequests: 2,
        maxBatchSize: 2,
      });

      // Trigger slow handler with req 1, then queue 4 additional pings while req 1 is blocked
      mockInput.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "quota_unused" }) + "\n");
      mockInput.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "quota_status", arguments: { fresh: true } },
        }) + "\n"
      );
      await new Promise((r) => setTimeout(r, 30));
      assert.ok(releaseSlowHandler, "slow adapter should be in-flight");

      for (const id of [3, 4, 5, 6]) {
        mockInput.write(JSON.stringify({ jsonrpc: "2.0", id, method: "ping" }) + "\n");
      }
      await new Promise((r) => setTimeout(r, 20));
      assert.ok(pauseCount >= 1, "input.pause() must engage when queue hits maxPendingRequests");

      // Trigger stdout backpressure on the next response written after req 2 completes
      applyBackpressureOnNextWrite = true;
      releaseSlowHandler();
      await new Promise((r) => setTimeout(r, 30));
      // Response for id 2 triggers backpressure; subsequent pings wait for drain
      assert.ok(writtenLines.some((m) => m.id === 2));
      const countBeforeDrain = writtenLines.length;
      mockOutput.emit("drain");
      await new Promise((r) => setTimeout(r, 30));
      assert.ok(writtenLines.length > countBeforeDrain, "drain must unblock pending responses");
      assert.ok(resumeCount >= 1, "input.resume() must be called once queue & drain clear");

      // Oversized JSON-RPC batch (> maxBatchSize=2) returns -32600 error
      mockInput.write(
        JSON.stringify([
          { jsonrpc: "2.0", id: 10, method: "ping" },
          { jsonrpc: "2.0", id: 11, method: "ping" },
          { jsonrpc: "2.0", id: 12, method: "ping" },
        ]) + "\n"
      );
      mockInput.end();
      await serverDone;

      const batchErr = writtenLines.find((m) => m.error && /Batch size exceeds/.test(m.error.message));
      assert.ok(batchErr);
      assert.equal(batchErr.error.code, -32600);
      assert.ok(writtenLines.some((m) => m.id === 6));
    });

    // Round 2 Fix #3 regression: distinct 1 MiB pause threshold & strict hard 2 MiB queued-bytes ceiling
    assert.equal(MAX_MCP_PAUSE_BYTES, 1024 * 1024);
    assert.equal(MAX_MCP_QUEUED_BYTES, 2 * 1024 * 1024);
    await withSandbox(async ({ stateDir, env }) => {
      // Sub-case A: cooperative PassThrough pauses at maxPauseBytes and keeps total <= maxQueuedBytes
      const mockInput = new PassThrough();
      let pauseCalls = 0;
      const origPause = mockInput.pause.bind(mockInput);
      mockInput.pause = () => {
        pauseCalls++;
        return origPause();
      };
      const written = [];
      const mockOutput = new EventEmitter();
      mockOutput.write = (chunk) => {
        written.push(JSON.parse(String(chunk).trim()));
        return true;
      };
      let releaseSlow = null;
      const slowAdapters = {
        antigravity: async () => {
          await new Promise((r) => {
            releaseSlow = r;
          });
          return { skipped: true, status: "skipped", snapshots: [] };
        },
        codex: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        copilot: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        deepseek: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        kimi: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        openrouter: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
      };

      let peakQueuedA = 0;
      let peakTotalA = 0;
      const doneA = runStdioServer({
        stateDir,
        env,
        adapters: slowAdapters,
        input: mockInput,
        output: mockOutput,
        maxPauseBytes: 256,
        maxQueuedBytes: 512,
        onBufferSample: ({ queuedBytes, totalBytes }) => {
          if (queuedBytes > peakQueuedA) peakQueuedA = queuedBytes;
          if (totalBytes > peakTotalA) peakTotalA = totalBytes;
        },
      });

      mockInput.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "quota_status", arguments: { fresh: true } },
        }) + "\n"
      );
      await new Promise((r) => setTimeout(r, 30));
      assert.ok(releaseSlow);

      // Push 320 bytes (>= 256 pause threshold, <= 512 hard limit) while req 1 is blocked
      const pingLine = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping", pad: "a".repeat(110) }) + "\n";
      mockInput.write(pingLine);
      mockInput.write(pingLine.replace('"id":2', '"id":3'));
      await new Promise((r) => setTimeout(r, 20));
      assert.ok(pauseCalls >= 1, "input.pause() must trigger at pause threshold before hard ceiling");
      assert.ok(peakTotalA <= 512);
      assert.ok(peakQueuedA <= 512);

      releaseSlow();
      mockInput.end();
      await doneA;
      assert.ok(written.some((m) => m.id === 2));
      assert.ok(written.some((m) => m.id === 3));

      // Sub-case B: misbehaving peer ignoring pause() hits strict maxQueuedBytes check pre-enqueue
      const abuseInput = new EventEmitter();
      let abusePaused = false;
      abuseInput.pause = () => {
        abusePaused = true;
      };
      abuseInput.resume = () => {
        abusePaused = false;
      };
      const abuseWritten = [];
      const abuseOutput = new EventEmitter();
      abuseOutput.write = (chunk) => {
        abuseWritten.push(JSON.parse(String(chunk).trim()));
        return true;
      };
      let releaseAbuseSlow = null;
      const abuseAdapters = {
        ...slowAdapters,
        antigravity: async () => {
          await new Promise((r) => {
            releaseAbuseSlow = r;
          });
          return { skipped: true, status: "skipped", snapshots: [] };
        },
      };

      let peakQueuedB = 0;
      let peakTotalB = 0;
      const doneB = runStdioServer({
        stateDir,
        env,
        adapters: abuseAdapters,
        input: abuseInput,
        output: abuseOutput,
        maxPauseBytes: 256,
        maxQueuedBytes: 512,
        onBufferSample: ({ queuedBytes, totalBytes }) => {
          if (queuedBytes > peakQueuedB) peakQueuedB = queuedBytes;
          if (totalBytes > peakTotalB) peakTotalB = totalBytes;
        },
      });

      abuseInput.emit(
        "data",
        Buffer.from(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 10,
            method: "tools/call",
            params: { name: "quota_status", arguments: { fresh: true } },
          }) + "\n"
        )
      );
      await new Promise((r) => setTimeout(r, 30));
      assert.ok(releaseAbuseSlow);

      // Push chunk 1 (300 bytes -> pauses, total 300 <= 512), then push chunk 2 (300 bytes -> would reach 600 > 512)
      const chunk300 = Buffer.from(
        JSON.stringify({ jsonrpc: "2.0", id: 11, method: "ping", pad: "b".repeat(250) }) + "\n"
      );
      abuseInput.emit("data", chunk300);
      assert.equal(abusePaused, true);
      abuseInput.emit("data", chunk300);
      assert.ok(peakTotalB <= 512, `peak total bytes ${peakTotalB} must stay <= 512`);
      assert.ok(peakQueuedB <= 512, `peak queued bytes ${peakQueuedB} must stay <= 512`);

      releaseAbuseSlow();
      await doneB;
      const qOverflowErr = abuseWritten.find(
        (m) => m.error && /Queued input exceeds 512 byte limit/.test(m.error.message)
      );
      assert.ok(qOverflowErr);
      assert.equal(qOverflowErr.error.code, -32600);
    });

    // Round 3 regression: split-delimiter 1 MiB boundary partial lines must never deadlock
    // input.pause() idle, and must auto-resume behind an in-flight slow request once it finishes.
    await withSandbox(async ({ stateDir, env }) => {
      const makeExactLinePing = (id) => {
        const prefix = JSON.stringify({ jsonrpc: "2.0", id, method: "ping", pad: "" }).slice(0, -2);
        const padLen = MAX_MCP_LINE_BYTES - Buffer.byteLength(`${prefix}"}`, "utf8");
        assert.ok(padLen > 0);
        const payload = `${prefix}${"p".repeat(padLen)}"}`;
        assert.equal(Buffer.byteLength(payload, "utf8"), MAX_MCP_LINE_BYTES);
        return payload;
      };

      const waitFor = async (pred, timeoutMs = 3000) => {
        const deadline = Date.now() + timeoutMs;
        while (!pred()) {
          if (Date.now() >= deadline) {
            throw new Error("Timed out waiting for MCP condition");
          }
          await new Promise((r) => setTimeout(r, 15));
        }
      };

      // Sub-case 1: Idle split-delimiter at exact 1 MiB MAX_MCP_LINE_BYTES boundary
      const idleInput = new PassThrough();
      let idlePauseCalls = 0;
      const origIdlePause = idleInput.pause.bind(idleInput);
      idleInput.pause = () => {
        idlePauseCalls++;
        return origIdlePause();
      };
      const idleWritten = [];
      const idleOutput = new EventEmitter();
      idleOutput.write = (chunk) => {
        idleWritten.push(JSON.parse(String(chunk).trim()));
        return true;
      };

      const idleDone = runStdioServer({
        stateDir,
        env,
        input: idleInput,
        output: idleOutput,
      });

      idleInput.write(makeExactLinePing(101));
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(idlePauseCalls, 0, "idle 1 MiB partial line must not pause input");
      assert.equal(idleInput.isPaused(), false);
      assert.equal(idleWritten.length, 0);

      idleInput.write("\n");
      await waitFor(() => idleWritten.some((m) => m.id === 101));
      assert.deepEqual(
        idleWritten.find((m) => m.id === 101),
        { jsonrpc: "2.0", id: 101, result: {} }
      );
      idleInput.end();
      await idleDone;

      // Sub-case 2: Exact 1 MiB partial line buffered behind an in-flight slow request
      const slowInput = new PassThrough();
      let slowPauseCalls = 0;
      let slowResumeCalls = 0;
      const origSlowPause = slowInput.pause.bind(slowInput);
      const origSlowResume = slowInput.resume.bind(slowInput);
      slowInput.pause = () => {
        slowPauseCalls++;
        return origSlowPause();
      };
      slowInput.resume = () => {
        slowResumeCalls++;
        return origSlowResume();
      };
      const slowWritten = [];
      const slowOutput = new EventEmitter();
      slowOutput.write = (chunk) => {
        slowWritten.push(JSON.parse(String(chunk).trim()));
        return true;
      };

      let releaseSlow = null;
      const slowAdapters = {
        antigravity: async () => {
          await new Promise((r) => {
            releaseSlow = r;
          });
          return { skipped: true, status: "skipped", snapshots: [] };
        },
        codex: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        copilot: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        deepseek: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        kimi: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        openrouter: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
      };

      const slowDone = runStdioServer({
        stateDir,
        env,
        adapters: slowAdapters,
        input: slowInput,
        output: slowOutput,
      });

      slowInput.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 201,
          method: "tools/call",
          params: { name: "quota_status", arguments: { fresh: true } },
        }) + "\n"
      );
      await waitFor(() => Boolean(releaseSlow));

      slowInput.write(makeExactLinePing(202));
      await new Promise((r) => setTimeout(r, 25));
      assert.ok(slowPauseCalls >= 1, "1 MiB partial line behind in-flight slow request must pause input");
      assert.equal(slowInput.isPaused(), true);

      const resumesBeforeDelimiter = slowResumeCalls;
      slowInput.write("\n");
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(slowResumeCalls, resumesBeforeDelimiter);
      assert.equal(slowWritten.length, 0);

      releaseSlow();
      await waitFor(() => slowWritten.some((m) => m.id === 202));
      assert.ok(
        slowResumeCalls > resumesBeforeDelimiter,
        "input must auto-resume when in-flight slow request completes"
      );
      assert.ok(slowWritten.some((m) => m.id === 201));
      assert.deepEqual(
        slowWritten.find((m) => m.id === 202),
        { jsonrpc: "2.0", id: 202, result: {} }
      );
      slowInput.end();
      await slowDone;
    });
  });

  // 12. Idempotent setup.mjs (--skip-web and plain setup) preserving kb & manifest entries
  await runTest("setup: idempotent --skip-web and plain setup preserve kb MCP & manifest without starting web daemons", async () => {
    await withSandbox(async ({ sandbox, homeDir, stateDir, projState, sysBin, env }) => {
      const setupBinDir = path.join(sandbox, "setup-bin");
      fs.mkdirSync(setupBinDir, { recursive: true });
      fs.symlinkSync(process.execPath, path.join(setupBinDir, "node"));
      for (const cmd of ["bash", "git", "ln", "which"]) {
        const real = execFileSync("which", [cmd], { encoding: "utf8" }).trim();
        fs.symlinkSync(real, path.join(setupBinDir, cmd));
      }

      // Pre-seed unrelated mcp_config.json (kb) with restrictive 0600 mode and installed.tsv (researcher)
      const mcpCfgPath = path.join(homeDir, ".gemini", "config", "mcp_config.json");
      fs.mkdirSync(path.dirname(mcpCfgPath), { recursive: true });
      fs.writeFileSync(
        mcpCfgPath,
        JSON.stringify(
          {
            otherSetting: true,
            mcpServers: {
              kb: { command: "/usr/local/bin/kb", args: ["mcp"] },
            },
          },
          null,
          2
        ) + "\n",
        { encoding: "utf8", mode: 0o600 }
      );
      fs.chmodSync(mcpCfgPath, 0o600);

      fs.mkdirSync(projState, { recursive: true });
      const manifestPath = path.join(projState, "installed.tsv");
      fs.writeFileSync(
        manifestPath,
        `researcher\tself\tuser\t${path.join(homeDir, ".agents", "skills", "researcher")}\tabc123\n`,
        "utf8"
      );

      // Run 1 with minimal PATH (no codex, no pi)
      const minimalEnv = { ...env, PATH: setupBinDir };
      const r1 = runSetup({
        stateDir,
        skipWeb: true,
        homeDir,
        sysBin,
        env: minimalEnv,
      });
      assert.equal(r1.sysLinked, true);
      assert.equal(r1.quotaBin, sysBin);
      assert.equal(fs.readlinkSync(sysBin), fs.realpathSync(QUOTA_BIN));
      assert.equal(fs.readlinkSync(path.join(homeDir, ".local", "bin", "quota")), fs.realpathSync(QUOTA_BIN));
      assert.ok(fs.existsSync(path.join(homeDir, ".agents", "skills", "quota-broker", "SKILL.md")));
      assert.equal(r1.mcp.codex, "skipped (codex not found)");
      assert.equal(r1.mcp.pi, "skipped (pi not found)");
      assert.equal(r1.web.status, "skipped (--skip-web)");

      const cfg1 = JSON.parse(fs.readFileSync(mcpCfgPath, "utf8"));
      assert.equal(cfg1.otherSetting, true);
      assert.deepEqual(cfg1.mcpServers.kb, { command: "/usr/local/bin/kb", args: ["mcp"] });
      assert.deepEqual(cfg1.mcpServers.quota, { command: sysBin, args: ["mcp"] });
      assert.equal(fs.statSync(mcpCfgPath).mode & 0o777, 0o600, "pre-existing 0600 mcp_config.json mode must be preserved");

      // Run 2 with mock codex and pi shims in setupBinDir
      const codexStateFile = path.join(sandbox, "codex-mcp.json");
      const piLogFile = path.join(sandbox, "pi-mcp.log");
      writeExecutable(
        path.join(setupBinDir, "codex"),
        `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
const f = ${JSON.stringify(codexStateFile)};
const store = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : {};
if (args[0] === "mcp" && args[1] === "get") {
  const name = args[2];
  if (!store[name]) process.exit(1);
  console.log(JSON.stringify({ name, transport: store[name] }));
  process.exit(0);
}
if (args[0] === "mcp" && args[1] === "remove") {
  delete store[args[2]];
  fs.writeFileSync(f, JSON.stringify(store), "utf8");
  process.exit(0);
}
if (args[0] === "mcp" && args[1] === "add") {
  const sep = args.indexOf("--");
  const cmd = args[sep + 1];
  const cmdArgs = args.slice(sep + 2);
  store[args[2]] = { type: "stdio", command: cmd, args: cmdArgs };
  fs.writeFileSync(f, JSON.stringify(store), "utf8");
  process.exit(0);
}
process.exit(1);
`
      );
      writeExecutable(
        path.join(setupBinDir, "pi"),
        `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(piLogFile)}
exit 0
`
      );

      const r2 = runSetup({
        stateDir,
        skipWeb: true,
        homeDir,
        sysBin,
        env: minimalEnv,
      });
      assert.equal(r2.mcp.codex, "configured");
      assert.equal(r2.mcp.pi, "configured");
      assert.match(fs.readFileSync(piLogFile, "utf8"), /mcp add quota --exposure deferred/);

      // Run 3 (idempotent re-run with --skip-web on minimal PATH): codex reports already configured, no duplicate manifest rows
      const r3 = runSetup({
        stateDir,
        skipWeb: true,
        homeDir,
        sysBin,
        env: minimalEnv,
      });
      assert.equal(r3.mcp.codex, "already configured");
      assert.equal(r3.claudeStatusLine.status, "already configured");
      assert.equal(r3.web.status, "skipped (--skip-web)");

      const manifestLines = fs
        .readFileSync(manifestPath, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean);
      assert.equal(manifestLines.length, 2);
      assert.equal(manifestLines.filter((l) => l.startsWith("researcher\t")).length, 1);
      assert.equal(manifestLines.filter((l) => l.startsWith("quota-broker\t")).length, 1);

      // Symlinked mcp_config.json and symlinked .gemini/config directory fail closed
      fs.unlinkSync(mcpCfgPath);
      fs.symlinkSync(path.join(sandbox, "outside.json"), mcpCfgPath);
      assert.throws(
        () => runSetup({ stateDir, skipWeb: true, homeDir, sysBin, env: minimalEnv }),
        /symlinked/i
      );
      fs.unlinkSync(mcpCfgPath);
      fs.rmdirSync(path.dirname(mcpCfgPath));
      fs.mkdirSync(path.join(sandbox, "outside-dir"), { recursive: true });
      fs.symlinkSync(path.join(sandbox, "outside-dir"), path.dirname(mcpCfgPath));
      assert.throws(
        () => runSetup({ stateDir, skipWeb: true, homeDir, sysBin, env: minimalEnv }),
        /symlinked/i
      );
    });

    // Fix #1b & #2 regression: newly created mcp_config.json receives 0600; fresh home without CODEX_HOME
    // gets CODEX_HOME created before codex mcp add; optional host failure does not block subsequent hosts.
    await withSandbox(async ({ sandbox, homeDir, stateDir, sysBin, env }) => {
      const freshBin = path.join(sandbox, "fresh-bin");
      fs.mkdirSync(freshBin, { recursive: true });
      fs.symlinkSync(process.execPath, path.join(freshBin, "node"));
      for (const cmd of ["bash", "git", "ln", "which"]) {
        const real = execFileSync("which", [cmd], { encoding: "utf8" }).trim();
        fs.symlinkSync(real, path.join(freshBin, cmd));
      }

      // Remove .codex and .pi/agent completely to simulate a brand-new home without CODEX_HOME
      fs.rmSync(path.join(homeDir, ".codex"), { recursive: true, force: true });
      fs.rmSync(path.join(homeDir, ".pi"), { recursive: true, force: true });

      const codexStore = path.join(homeDir, ".codex", "config.toml");
      writeExecutable(
        path.join(freshBin, "codex"),
        `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
const ch = process.env.CODEX_HOME;
if (!ch || !fs.existsSync(ch)) {
  console.error("CODEX_HOME missing");
  process.exit(1);
}
const f = path.join(ch, "config.toml");
const args = process.argv.slice(2);
if (args[0] === "mcp" && args[1] === "get") {
  if (!fs.existsSync(f)) process.exit(1);
  const txt = fs.readFileSync(f, "utf8");
  const m = txt.match(/command = "([^"]+)"/);
  if (!m) process.exit(1);
  console.log(JSON.stringify({ name: args[2], transport: { command: m[1], args: ["mcp"] } }));
  process.exit(0);
}
if (args[0] === "mcp" && args[1] === "add") {
  const sep = args.indexOf("--");
  fs.writeFileSync(f, 'command = "' + args[sep + 1] + '"\\n', { encoding: "utf8", mode: 0o644 });
  process.exit(0);
}
process.exit(1);
`
      );
      writeExecutable(
        path.join(freshBin, "pi"),
        `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
const f = path.join(process.env.PI_CODING_AGENT_DIR, "mcp.json");
fs.writeFileSync(f, JSON.stringify({ mcpServers: { quota: { command: "quota", args: ["mcp"] } } }), { encoding: "utf8", mode: 0o644 });
`
      );

      const freshEnv = { ...env, PATH: freshBin };
      const rFresh1 = runSetup({ stateDir, skipWeb: true, homeDir, sysBin, env: freshEnv });
      assert.equal(rFresh1.mcp.codex, "configured");
      assert.equal(rFresh1.mcp.pi, "configured");
      assert.ok(fs.existsSync(path.join(homeDir, ".codex")));
      assert.equal(fs.statSync(rFresh1.mcp.antigravity).mode & 0o777, 0o600, "new mcp_config.json must be 0600");
      assert.equal(fs.statSync(codexStore).mode & 0o777, 0o600, "new codex config.toml must be 0600");
      assert.equal(fs.statSync(path.join(homeDir, ".pi", "agent", "mcp.json")).mode & 0o777, 0o600, "new pi mcp.json must be 0600");

      const rFresh2 = runSetup({ stateDir, skipWeb: true, homeDir, sysBin, env: freshEnv });
      assert.equal(rFresh2.mcp.codex, "already configured");
      assert.equal(rFresh2.mcp.pi, "configured");

      // Failing codex host must be isolated so pi and Antigravity still succeed,
      // and raw stderr excerpts/canaries from child CLIs or malformed mcp_config.json are never leaked.
      const codexCanary = "CODEX_STDERR_CANARY_4419";
      const piCanary = "PI_STDERR_CANARY_5520";
      const agyMcpCanary = "AGY_MCP_CANARY_6631";
      writeExecutable(
        path.join(freshBin, "codex"),
        `#!/bin/sh\necho '${codexCanary}' >&2\nexit 7\n`
      );
      writeExecutable(
        path.join(freshBin, "pi"),
        `#!/bin/sh\necho '${piCanary}' >&2\nexit 8\n`
      );
      const rIsolated = runSetup({ stateDir, skipWeb: true, homeDir, sysBin, env: freshEnv });
      assert.equal(rIsolated.mcp.codex, "error (codex mcp add exited with status 7)");
      assert.equal(rIsolated.mcp.pi, "error (pi mcp add exited with status 8)");
      assert.equal(rIsolated.mcp.codex.includes(codexCanary), false);
      assert.equal(rIsolated.mcp.pi.includes(piCanary), false);
      assert.ok(fs.existsSync(rIsolated.mcp.antigravity));

      fs.writeFileSync(
        rIsolated.mcp.antigravity,
        `{"mcpServers": {"bad": "${agyMcpCanary}`,
        { encoding: "utf8", mode: 0o600 }
      );
      assert.throws(
        () => runSetup({ stateDir, skipWeb: true, homeDir, sysBin, env: freshEnv }),
        (err) =>
          err.message === "Invalid Antigravity mcp_config.json: malformed JSON" &&
          !err.message.includes(agyMcpCanary)
      );
    });
  });

  // 13. Phase 2 CLI end-to-end (recommend, record start/finish, history, config, setup)
  await runTest("cli: Phase 2 recommend, record start/finish, history, config, and setup --skip-web", async () => {
    await withSandbox(async ({ binDir, stateDir, homeDir, sysBin, env }) => {
      const agySnapFile = path.join(stateDir, "cli-agy.json");
      fs.writeFileSync(agySnapFile, JSON.stringify({ w5: 85, w7: 72 }), "utf8");
      writeExecutable(
        path.join(binDir, "agy"),
        `#!/usr/bin/env node
import fs from "node:fs";
if (process.argv[2] === "--version") { console.log("1.5.22"); process.exit(0); }
const s = JSON.parse(fs.readFileSync(${JSON.stringify(agySnapFile)}, "utf8"));
console.log(JSON.stringify({
  status: "SUCCESS",
  num_turns: 0,
  conversation_id: "",
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            { id: "gemini-weekly", window: "weekly", remaining_fraction: s.w7 / 100, reset_time: "2026-12-10T16:00:00Z" },
            { id: "gemini-5h", window: "5h", remaining_fraction: s.w5 / 100, reset_time: "2026-12-05T21:00:00Z" }
          ]
        }
      ]
    }
  }
}));
`
      );
      writeExecutable(path.join(binDir, "codex"), "#!/bin/sh\nexit 1\n");
      writeExecutable(path.join(binDir, "gh"), "#!/bin/sh\nexit 1\n");

      // config set / get & secret rejection
      const setBudget = JSON.parse(
        execFileSync(QUOTA_BIN, ["config", "set", "monthly_budget_usd", "45", "--json"], {
          env,
          encoding: "utf8",
        })
      );
      assert.equal(setBudget.value, 45);
      const getAll = JSON.parse(
        execFileSync(QUOTA_BIN, ["config", "get", "--json"], { env, encoding: "utf8" })
      );
      assert.equal(getAll.monthly_budget_usd, 45);
      assert.equal(fs.statSync(path.join(stateDir, "config.json")).mode & 0o777, 0o600);

      assert.throws(() => setQuotaConfigValue(stateDir, "deepseek_api_key", "abc"), /Refusing secret-named/);
      assert.throws(() => setQuotaConfigValue(stateDir, "preferred_agent", "sk-secret1234567890"), /secret-like/);
      assert.throws(() => getQuotaConfigValue(stateDir, "api_token"), /Refusing secret-named/);
      await assert.rejects(
        () => execFileAsync(QUOTA_BIN, ["config", "set", "api_key", "nope"], { env }),
        (err) => err.code === 2
      );

      // Fix #3 regression: preferred_agent allowlist, redacted diagnostics (never echoes rejected values),
      // and sanitization of unrecognized on-disk preferred_agent values to null.
      const opaqueToken = "opaque_canary_token_991234";
      assert.throws(
        () => setQuotaConfigValue(stateDir, "preferred_agent", opaqueToken),
        (err) => err.isUsageError && !err.message.includes(opaqueToken)
      );
      assert.throws(
        () => setQuotaConfigValue(stateDir, "opaque_bad_key_777", "123"),
        (err) => err.isUsageError && !err.message.includes("opaque_bad_key_777")
      );
      assert.throws(
        () => setQuotaConfigValue(stateDir, "overflow_api.providers", "opaque_provider_888"),
        (err) => err.isUsageError && !err.message.includes("opaque_provider_888")
      );
      await assert.rejects(
        () => execFileAsync(QUOTA_BIN, ["config", "set", "preferred_agent", opaqueToken], { env }),
        (err) => err.code === 2 && !String(err.stderr || "").includes(opaqueToken)
      );

      const okPref = setQuotaConfigValue(stateDir, "preferred_agent", "codex");
      assert.equal(okPref.value, "codex");
      const clearedPref = setQuotaConfigValue(stateDir, "preferred_agent", "");
      assert.equal(clearedPref.value, null);

      const cfgFile = path.join(stateDir, "config.json");
      fs.writeFileSync(
        cfgFile,
        JSON.stringify({ monthly_budget_usd: 45, preferred_agent: "opaque_disk_canary_555" }),
        { encoding: "utf8", mode: 0o600 }
      );
      const sanitizedDisk = readQuotaConfig(stateDir);
      assert.equal(sanitizedDisk.preferred_agent, null);
      const cliGetSanitized = execFileSync(QUOTA_BIN, ["config", "get", "--json"], {
        env,
        encoding: "utf8",
      });
      assert.equal(cliGetSanitized.includes("opaque_disk_canary_555"), false);
      assert.equal(JSON.parse(cliGetSanitized).preferred_agent, null);

      // Round 2 Fix #2 regression: malformed $QUOTA_STATE/config.json throws static redacted
      // error without leaking file excerpts/canary tokens in thrown errors, stdout, or stderr.
      const validCfgJson = JSON.stringify({ monthly_budget_usd: 45, preferred_agent: null });
      const malformedCanary = "QUOTA_JSON_CANARY_884219";
      fs.writeFileSync(cfgFile, `{"bad_field": "${malformedCanary}`, {
        encoding: "utf8",
        mode: 0o600,
      });
      assert.throws(
        () => readQuotaConfig(stateDir),
        (err) =>
          err.message === "Invalid quota config.json: malformed JSON" &&
          !err.message.includes(malformedCanary)
      );
      await assert.rejects(
        () => execFileAsync(QUOTA_BIN, ["config", "get"], { env }),
        (err) => {
          assert.notEqual(err.code, 0);
          assert.match(
            String(err.stderr || ""),
            /Invalid quota config\.json: malformed JSON/
          );
          assert.equal(String(err.stdout || "").includes(malformedCanary), false);
          assert.equal(String(err.stderr || "").includes(malformedCanary), false);
          return true;
        }
      );
      fs.writeFileSync(cfgFile, validCfgJson, { encoding: "utf8", mode: 0o600 });

      // recommend JSON + human
      const rec = JSON.parse(
        execFileSync(
          QUOTA_BIN,
          ["recommend", "--size", "M", "--role", "coding", "--caller", "tester", "--json"],
          { env, encoding: "utf8" }
        )
      );
      assert.equal(rec.action, "proceed");
      assert.equal(rec.selected.pool_id, "antigravity:gemini");

      const recHuman = execFileSync(
        QUOTA_BIN,
        ["recommend", "--size", "M", "--role", "coding"],
        { env, encoding: "utf8" }
      );
      assert.match(recHuman, /Decision: proceed/);
      assert.equal(/\p{Extended_Pictographic}/u.test(recHuman), false);

      // record start & finish
      const startOut = JSON.parse(
        execFileSync(
          QUOTA_BIN,
          [
            "record",
            "start",
            "--run-id",
            "cli-run-1",
            "--size",
            "M",
            "--role",
            "coding",
            "--pool",
            "antigravity:gemini",
            "--model",
            "gemini-2.5-pro",
            "--effort",
            "medium",
            "--caller",
            "tester",
            "--json",
          ],
          { env, encoding: "utf8" }
        )
      );
      assert.equal(startOut.phase, "start");
      assert.equal(startOut.run.pre_rem_5h_pct, 85);

      fs.writeFileSync(agySnapFile, JSON.stringify({ w5: 76, w7: 70 }), "utf8");
      const finishOut = JSON.parse(
        execFileSync(
          QUOTA_BIN,
          [
            "record",
            "finish",
            "--run-id",
            "cli-run-1",
            "--outcome",
            "success",
            "--total-tokens",
            "24000",
            "--json",
          ],
          { env, encoding: "utf8" }
        )
      );
      assert.equal(finishOut.phase, "finish");
      assert.equal(finishOut.run.delta_5h_pct, 9);
      assert.equal(finishOut.run.delta_7d_pct, 2);
      assert.equal(finishOut.window_crossed, 0);

      // history JSON + human
      const histJson = JSON.parse(
        execFileSync(
          QUOTA_BIN,
          ["history", "--days", "30", "--group-by", "task_size", "--json"],
          { env, encoding: "utf8" }
        )
      );
      assert.equal(histJson.totals.runs, 1);
      assert.equal(histJson.groups[0].key, "M");
      assert.equal(histJson.groups[0].p75_delta_5h_pct, 9);

      const histHuman = execFileSync(
        QUOTA_BIN,
        ["history", "--days", "30", "--group-by", "model"],
        { env, encoding: "utf8" }
      );
      assert.match(histHuman, /gemini-2\.5-pro/);
      assert.equal(/\p{Extended_Pictographic}/u.test(histHuman), false);

      // setup --skip-web via CLI with minimal PATH
      const setupBin = path.join(stateDir, "s-bin");
      fs.mkdirSync(setupBin, { recursive: true });
      for (const cmd of ["node", "bash", "readlink", "dirname", "git", "ln", "which"]) {
        const real = execFileSync("which", [cmd], { encoding: "utf8" }).trim();
        fs.symlinkSync(real, path.join(setupBin, cmd));
      }
      const setupOut = JSON.parse(
        execFileSync(QUOTA_BIN, ["setup", "--skip-web", "--json"], {
          env: { ...env, PATH: setupBin },
          encoding: "utf8",
        })
      );
      assert.equal(setupOut.quotaBin, sysBin);
      assert.ok(fs.existsSync(path.join(homeDir, ".agents", "skills", "quota-broker", "SKILL.md")));

      assertDbFreeOfStrings(stateDir, DECOY_SECRETS);
    });

    // Fix #4 regression: bounded queue, stdin pause/resume flow control, batch cap, and stdout drain backpressure
    await withSandbox(async ({ stateDir, env }) => {
      const mockInput = new PassThrough();
      let pauseCount = 0;
      let resumeCount = 0;
      const origPause = mockInput.pause.bind(mockInput);
      const origResume = mockInput.resume.bind(mockInput);
      mockInput.pause = () => {
        pauseCount++;
        return origPause();
      };
      mockInput.resume = () => {
        resumeCount++;
        return origResume();
      };

      const writtenLines = [];
      let applyBackpressureOnNextWrite = false;
      const mockOutput = new EventEmitter();
      mockOutput.write = (chunk) => {
        writtenLines.push(JSON.parse(String(chunk).trim()));
        if (applyBackpressureOnNextWrite) {
          applyBackpressureOnNextWrite = false;
          return false;
        }
        return true;
      };

      let releaseSlowHandler = null;
      const slowAdapters = {
        antigravity: async () => {
          await new Promise((resolve) => {
            releaseSlowHandler = resolve;
          });
          return { skipped: true, status: "skipped", snapshots: [] };
        },
        codex: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        copilot: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        deepseek: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        kimi: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        openrouter: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
      };

      const serverDone = runStdioServer({
        stateDir,
        env,
        adapters: slowAdapters,
        input: mockInput,
        output: mockOutput,
        maxPendingRequests: 2,
        maxBatchSize: 2,
      });

      // Trigger slow handler with req 1, then queue 4 additional pings while req 1 is blocked
      mockInput.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "quota_unused" }) + "\n");
      mockInput.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "quota_status", arguments: { fresh: true } },
        }) + "\n"
      );
      await new Promise((r) => setTimeout(r, 30));
      assert.ok(releaseSlowHandler, "slow adapter should be in-flight");

      for (const id of [3, 4, 5, 6]) {
        mockInput.write(JSON.stringify({ jsonrpc: "2.0", id, method: "ping" }) + "\n");
      }
      await new Promise((r) => setTimeout(r, 20));
      assert.ok(pauseCount >= 1, "input.pause() must engage when queue hits maxPendingRequests");

      // Trigger stdout backpressure on the next response written after req 2 completes
      applyBackpressureOnNextWrite = true;
      releaseSlowHandler();
      await new Promise((r) => setTimeout(r, 30));
      // Response for id 2 triggers backpressure; subsequent pings wait for drain
      assert.ok(writtenLines.some((m) => m.id === 2));
      const countBeforeDrain = writtenLines.length;
      mockOutput.emit("drain");
      await new Promise((r) => setTimeout(r, 30));
      assert.ok(writtenLines.length > countBeforeDrain, "drain must unblock pending responses");
      assert.ok(resumeCount >= 1, "input.resume() must be called once queue & drain clear");

      // Oversized JSON-RPC batch (> maxBatchSize=2) returns -32600 error
      mockInput.write(
        JSON.stringify([
          { jsonrpc: "2.0", id: 10, method: "ping" },
          { jsonrpc: "2.0", id: 11, method: "ping" },
          { jsonrpc: "2.0", id: 12, method: "ping" },
        ]) + "\n"
      );
      mockInput.end();
      await serverDone;

      const batchErr = writtenLines.find((m) => m.error && /Batch size exceeds/.test(m.error.message));
      assert.ok(batchErr);
      assert.equal(batchErr.error.code, -32600);
      assert.ok(writtenLines.some((m) => m.id === 6));
    });
  });

  // 14. Isolated 10-step .devcontainer/post-start.sh test (PID-1 launcher + web doctor hook)
  await runTest("devcontainer: post-start.sh runs all 10 steps including launcher, quota setup, and proj web doctor and degrades safely if quota absent", async () => {
    await withSandbox(async ({ sandbox, env }) => {
      const repoRoot = path.resolve(QUOTA_DIR, "..", "..");
      const fakeRepo = path.join(sandbox, "fake-repo");
      const trace = path.join(sandbox, "post-start.trace");
      fs.mkdirSync(path.join(fakeRepo, ".devcontainer"), { recursive: true });
      fs.mkdirSync(path.join(fakeRepo, "tools", "proj"), { recursive: true });
      fs.mkdirSync(path.join(fakeRepo, "tools", "kb"), { recursive: true });
      fs.mkdirSync(path.join(fakeRepo, "tools", "quota"), { recursive: true });

      fs.copyFileSync(
        path.join(repoRoot, ".devcontainer", "post-start.sh"),
        path.join(fakeRepo, ".devcontainer", "post-start.sh")
      );

      for (const s of [
        "start-orca-server.sh",
        "start-agy-remote-control.sh",
        "start-tailscaled.sh",
        "start-tailscale-healthcheck.sh",
        "start-proj-web-launcher.sh",
      ]) {
        writeExecutable(
          path.join(fakeRepo, ".devcontainer", s),
          `#!/usr/bin/env bash\necho ${JSON.stringify(s)} >> ${JSON.stringify(trace)}\n`
        );
      }

      writeExecutable(
        path.join(fakeRepo, "tools", "proj", "proj"),
        `#!/usr/bin/env bash
if [ "\${1:-}" = "web" ] && [ "\${2:-}" = "autostart" ]; then
  echo "proj-web-autostart" >> ${JSON.stringify(trace)}
  exit "\${STUB_AUTOSTART_RC:-0}"
fi
if [ "\${1:-}" = "self" ] && [ "\${2:-}" = "install-skill" ]; then
  echo "proj-self-install-skill" >> ${JSON.stringify(trace)}
  exit 0
fi
if [ "\${1:-}" = "web" ] && [ "\${2:-}" = "doctor" ]; then
  echo "proj-web-doctor" >> ${JSON.stringify(trace)}
  exit "\${STUB_DOCTOR_RC:-0}"
fi
exit 2
`
      );
      writeExecutable(
        path.join(fakeRepo, "tools", "kb", "kb"),
        `#!/usr/bin/env bash
if [ "\${1:-}" = "setup" ]; then
  echo "kb-setup" >> ${JSON.stringify(trace)}
  exit 0
fi
exit 2
`
      );
      const fakeQuota = path.join(fakeRepo, "tools", "quota", "quota");
      writeExecutable(
        fakeQuota,
        `#!/usr/bin/env bash
if [ "\${1:-}" = "setup" ]; then
  echo "quota-setup" >> ${JSON.stringify(trace)}
  exit "\${STUB_QUOTA_RC:-0}"
fi
exit 2
`
      );

      // 14a. All 10 steps execute sequentially when autostart exits 2 (port conflict), quota setup exits 0, and web doctor exits 0
      const res1 = await execFileAsync(
        "bash",
        [path.join(fakeRepo, ".devcontainer", "post-start.sh")],
        {
          env: { ...env, STUB_AUTOSTART_RC: "2", STUB_QUOTA_RC: "0", STUB_DOCTOR_RC: "0" },
          encoding: "utf8",
        }
      );
      assert.equal(res1.stdout, "");
      assert.match(res1.stderr, /post-start warning: proj web autostart exited 2/);
      const steps10 = fs.readFileSync(trace, "utf8").trim().split("\n");
      assert.deepEqual(steps10, [
        "start-orca-server.sh",
        "start-agy-remote-control.sh",
        "start-tailscaled.sh",
        "start-tailscale-healthcheck.sh",
        "start-proj-web-launcher.sh",
        "proj-web-autostart",
        "proj-self-install-skill",
        "kb-setup",
        "quota-setup",
        "proj-web-doctor",
      ]);

      // 14b. Non-zero exit in quota setup propagates exit 1 after running all 10 steps
      fs.writeFileSync(trace, "", "utf8");
      let failStderr = "";
      await assert.rejects(
        () =>
          execFileAsync("bash", [path.join(fakeRepo, ".devcontainer", "post-start.sh")], {
            env: { ...env, STUB_AUTOSTART_RC: "0", STUB_QUOTA_RC: "1", STUB_DOCTOR_RC: "0" },
          }).catch((err) => {
            failStderr = err.stderr || "";
            throw err;
          }),
        (err) => err.code !== 0
      );
      assert.match(failStderr, /post-start error: quota setup exited 1/);
      assert.equal(fs.readFileSync(trace, "utf8").trim().split("\n").length, 10);

      // 14c. When tools/quota/quota is absent, post-start.sh degrades safely with 9 steps and exit 0
      fs.rmSync(fakeQuota);
      fs.writeFileSync(trace, "", "utf8");
      execFileSync("bash", [path.join(fakeRepo, ".devcontainer", "post-start.sh")], {
        env: { ...env, STUB_AUTOSTART_RC: "0", STUB_DOCTOR_RC: "0" },
        encoding: "utf8",
      });
      assert.equal(fs.readFileSync(trace, "utf8").trim().split("\n").length, 9);
    });
  });

  // 15. Phase 3 Claude zero-429 statusLine adapter & disabled-by-default OAuth Retry-After probe
  await runTest("claude: zero-429 statusLine allowlist, 0600 cache, and disabled-by-default OAuth Retry-After probe", async () => {
    await withSandbox(async ({ sandbox, stateDir, env }) => {
      const T0 = Date.parse("2026-12-06T01:00:00Z");
      const decoyPromptCanary = "CLAUDE_PROMPT_SECRET_CANARY_771";
      const decoyEmailCanary = "owner.private@secret.example";
      const decoyTokenCanary = "sk-ant-oat01-SECRET_TOKEN_CANARY";

      // 15a. Unusable payload throws 400 static redacted error
      assert.throws(
        () => sanitizeClaudeStatusLinePayload({ session_id: "s1", transcript: decoyPromptCanary }),
        (err) => err.statusCode === 400 && !err.message.includes(decoyPromptCanary)
      );

      // 15b. Passive statusLine ingestion strips unrelated fields & writes 0600 cache
      const ingestRes = await ingestClaudeStatusLine({
        stateDir,
        now: () => T0,
        payload: {
          session_id: "sess-123",
          email: decoyEmailCanary,
          transcript: decoyPromptCanary,
          token: decoyTokenCanary,
          cwd: "/secret/path",
          rate_limits: {
            five_hour: { used_percentage: 22, resets_at: "2026-12-06T01:30:00Z" },
            seven_day: { used_percentage: 14, resets_at: "2026-12-11T00:00:00Z" },
            fable_weekly: { used_percentage: 8, resets_at: "2026-12-11T00:00:00Z" },
            extra_usage: {
              is_enabled: true,
              monthly_limit: 5000,
              used_credits: 1250,
              decimal_places: 2,
              currency: "usd",
            },
          },
        },
      });
      assert.equal(ingestRes.ok, true);
      assert.equal(ingestRes.snapshot.provider, "claude");
      assert.equal(ingestRes.snapshot.source_tier, "tier2_telemetry");
      assert.equal(ingestRes.snapshot.w5.rem_pct, 78);
      assert.equal(ingestRes.snapshot.w7.rem_pct, 86);
      assert.equal(ingestRes.snapshot.extra.fable_weekly.rem_pct, 92);
      assert.equal(ingestRes.snapshot.extra.extra_usage.used_pct, 25);

      const slPath = path.join(stateDir, CLAUDE_STATUSLINE_FILENAME);
      assert.equal(fs.statSync(slPath).mode & 0o777, 0o600);
      const rawSl = fs.readFileSync(slPath, "utf8");
      for (const secret of [decoyPromptCanary, decoyEmailCanary, decoyTokenCanary, "sess-123", "/secret/path", ...DECOY_SECRETS]) {
        assert.equal(rawSl.includes(secret), false, `Must strip unrelated field '${secret}'`);
      }

      // 15c. collectQuota picks up passive Claude statusLine preserving observed_at_ms without relabeling
      const qRes = await collectQuota({
        stateDir,
        provider: "claude",
        env,
        now: () => T0 + 1000,
      });
      assert.equal(qRes.pools.length, 1);
      assert.equal(qRes.pools[0].pool_id, "claude:default");
      assert.equal(qRes.pools[0].w5.rem_pct, 78);
      assert.equal(qRes.pools[0].source_tier, "tier2_telemetry");
      assert.equal(qRes.pools[0].captured_at_ms, T0, "Must preserve observed_at_ms as captured_at_ms");
      assert.equal(qRes.pools[0].fetched_at_ms, T0, "Must not relabel passive sample timestamp to nowMs");

      // Expired 5h window is dropped while sample age <= MAX_CLAUDE_STATUSLINE_AGE_MS and 7d remains usable
      const expireFiveHourAt = Date.parse("2026-12-06T01:30:00Z");
      const qExpired5h = await collectQuota({
        stateDir,
        provider: "claude",
        fresh: true,
        env,
        now: () => expireFiveHourAt + 1000,
      });
      assert.equal(qExpired5h.pools.length, 1);
      assert.equal(qExpired5h.pools[0].raw_status, "ok");
      assert.equal(qExpired5h.pools[0].w5, null, "Expired 5h window must be dropped");
      assert.equal(qExpired5h.pools[0].w7.rem_pct, 86, "Unexpired 7d window remains valid");

      // Past MAX_CLAUDE_STATUSLINE_AGE_MS -> ineligible (raw_status: unavailable, null windows, preserved captured_at_ms)
      const qStale = await collectQuota({
        stateDir,
        provider: "claude",
        fresh: true,
        env,
        now: () => T0 + MAX_CLAUDE_STATUSLINE_AGE_MS + 1000,
      });
      assert.equal(qStale.pools.length, 1);
      assert.equal(qStale.pools[0].raw_status, "unavailable");
      assert.equal(qStale.pools[0].w5, null);
      assert.equal(qStale.pools[0].w7, null);
      assert.equal(qStale.pools[0].captured_at_ms, T0);

      // All windows expired (past 7d reset even if age were fresh, without non-expiring extra_usage) -> ineligible
      const slData = JSON.parse(rawSl);
      const recentObs = Date.parse("2026-12-11T01:00:00Z");
      const slExpiredAll = { ...slData, extra_usage: null, observed_at_ms: recentObs, received_at_ms: recentObs };
      fs.writeFileSync(slPath, JSON.stringify(slExpiredAll, null, 2), { encoding: "utf8", mode: 0o600 });
      const qAllExpired = await collectQuota({
        stateDir,
        provider: "claude",
        fresh: true,
        env,
        now: () => recentObs + 1000,
      });
      assert.equal(qAllExpired.pools[0].raw_status, "unavailable");
      assert.equal(qAllExpired.pools[0].w5, null);
      assert.equal(qAllExpired.pools[0].w7, null);

      // Fresh passive cache update via mtime invalidates TTL cache cleanly
      const T1 = Date.parse("2026-12-06T02:00:00Z");
      slData.observed_at_ms = T1;
      slData.received_at_ms = T1;
      slData.five_hour.rem_pct = 64;
      slData.five_hour.used_pct = 36;
      slData.five_hour.reset_at_ms = T1 + 3 * 3600_000;
      const futureWall = new Date(Date.now() + 5000);
      fs.writeFileSync(slPath, JSON.stringify(slData, null, 2), { encoding: "utf8", mode: 0o600 });
      fs.utimesSync(slPath, futureWall, futureWall);
      const qUpdated = await collectQuota({
        stateDir,
        provider: "claude",
        env,
        now: () => T1 + 2000,
      });
      assert.equal(qUpdated.pools[0].w5.rem_pct, 64);
      assert.equal(qUpdated.pools[0].captured_at_ms, T1);

      // Fresh valid passive telemetry skips opt-in OAuth probe even when enabled
      setQuotaConfigValue(stateDir, "enable_claude_oauth_probe", "true");
      const enabledCfg = readQuotaConfig(stateDir);
      let oauthCallsWhenPassiveFresh = 0;
      const qSkipOauth = await collectClaude({
        stateDir,
        env: { ...env, CLAUDE_OAUTH_ACCESS_TOKEN: "should_not_fire_token_999" },
        config: enabledCfg,
        now: () => T1 + 5000,
        fetchFn: async () => {
          oauthCallsWhenPassiveFresh++;
          throw new Error("OAuth must not be called when passive telemetry is fresh & valid");
        },
      });
      assert.equal(oauthCallsWhenPassiveFresh, 0);
      assert.equal(qSkipOauth.snapshots[0].source_tier, "tier2_telemetry");

      // Symlinked claude-statusline.json fails closed
      fs.unlinkSync(slPath);
      fs.symlinkSync(path.join(sandbox, "outside.json"), slPath);
      assert.throws(() => readClaudeStatusLineCache(stateDir), /symlinked/i);
      fs.unlinkSync(slPath);
    });

    // 15d. Disabled-by-default OAuth probe, Retry-After immediate commit, 401/403 cooldown, & concurrency
    await withSandbox(async ({ stateDir, env }) => {
      const cfg = readQuotaConfig(stateDir);
      assert.equal(cfg.enable_claude_oauth_probe, false);
      let fetchCalled = 0;
      const skippedRes = await collectClaude({
        stateDir,
        env,
        config: cfg,
        fetchFn: async () => {
          fetchCalled++;
          throw new Error("OAuth probe must not be called when disabled");
        },
      });
      assert.equal(skippedRes.skipped, true);
      assert.equal(fetchCalled, 0);

      // Stale passive sample triggers opt-in OAuth ONLY if enabled + explicit token + not in cooldown
      const T0 = Date.parse("2026-12-06T02:00:00Z");
      await ingestClaudeStatusLine({
        stateDir,
        now: () => T0 - (MAX_CLAUDE_STATUSLINE_AGE_MS + 60_000),
        payload: {
          rate_limits: {
            five_hour: { used_percentage: 20, resets_at: new Date(T0 + 3600_000).toISOString() },
          },
        },
      });

      setQuotaConfigValue(stateDir, "enable_claude_oauth_probe", "true");
      const enabledCfg = readQuotaConfig(stateDir);
      assert.equal(enabledCfg.enable_claude_oauth_probe, true);

      // Even when stale + opted in without CLAUDE_OAUTH_ACCESS_TOKEN, ~/.claude/.credentials.json is never read
      const noTokenRes = await collectClaude({
        stateDir,
        env,
        config: enabledCfg,
        now: () => T0,
        fetchFn: async () => {
          fetchCalled++;
          throw new Error("Should not fetch without explicit token");
        },
      });
      assert.equal(noTokenRes.status, "unavailable");
      assert.equal(fetchCalled, 0);
      assert.equal(JSON.stringify(noTokenRes).includes(DECOY_SECRETS[1]), false);

      // 401 / 403 auth error commits cooldown immediately inside collectClaude
      const testToken = "explicit_claude_oauth_token_999";
      const res401 = await collectClaude({
        stateDir,
        env: { ...env, CLAUDE_OAUTH_ACCESS_TOKEN: testToken },
        config: enabledCfg,
        now: () => T0,
        fetchFn: async () => new Response("Unauthorized", { status: 401 }),
      });
      assert.equal(res401.status, "unavailable");
      assert.equal(res401.retryReason, "http_401");
      assert.equal(res401.retryAtMs, T0 + 300_000);
      const dbAuthCheck = openQuotaStore(stateDir);
      try {
        const stRow = dbAuthCheck.prepare("SELECT * FROM collector_state WHERE provider = 'claude'").get();
        assert.equal(stRow.retry_at_ms, T0 + 300_000);
      } finally {
        dbAuthCheck.close();
      }

      // Direct collectClaude during cooldown must NOT call fetchFn and returns unavailable
      let blockedDirectCalls = 0;
      const blockedDirect = await collectClaude({
        stateDir,
        env: { ...env, CLAUDE_OAUTH_ACCESS_TOKEN: testToken },
        config: enabledCfg,
        now: () => T0 + 60_000,
        fetchFn: async () => {
          blockedDirectCalls++;
          throw new Error("Must respect cooldown without calling OAuth");
        },
      });
      assert.equal(blockedDirectCalls, 0);
      assert.equal(blockedDirect.status, "unavailable");

      // After cooldown expires, explicit HTTP 403 auth error ALSO commits cooldown immediately
      const T1_403 = T0 + 300_000;
      const res403 = await collectClaude({
        stateDir,
        env: { ...env, CLAUDE_OAUTH_ACCESS_TOKEN: testToken },
        config: enabledCfg,
        now: () => T1_403,
        fetchFn: async () => new Response("Forbidden", { status: 403 }),
      });
      assert.equal(res403.status, "unavailable");
      assert.equal(res403.retryReason, "http_403");
      assert.equal(res403.retryAtMs, T1_403 + 300_000);
      const db403Check = openQuotaStore(stateDir);
      try {
        const stRow = db403Check.prepare("SELECT * FROM collector_state WHERE provider = 'claude'").get();
        assert.equal(stRow.retry_at_ms, T1_403 + 300_000);
      } finally {
        db403Check.close();
      }

      // After cooldown expires, 503 with HTTP-date Retry-After persists cooldown immediately
      const T2 = T1_403 + 300_000;
      const httpDateTarget = T2 + 300_000;
      const res503 = await collectClaude({
        stateDir,
        env: { ...env, CLAUDE_OAUTH_ACCESS_TOKEN: testToken },
        config: enabledCfg,
        now: () => T2,
        fetchFn: async () =>
          new Response("Service Unavailable", {
            status: 503,
            headers: { "Retry-After": new Date(httpDateTarget).toUTCString() },
          }),
      });
      assert.equal(res503.status, "error");
      assert.equal(res503.retryReason, "http_503_retry_after");
      assert.equal(res503.retryAtMs, httpDateTarget);

      // Once 503 Retry-After expires, stale passive telemetry falls back cleanly to OAuth 200 OK
      const resOk = await collectClaude({
        stateDir,
        env: { ...env, CLAUDE_OAUTH_ACCESS_TOKEN: testToken },
        config: enabledCfg,
        now: () => httpDateTarget,
        fetchFn: async () =>
          new Response(
            JSON.stringify({
              five_hour: { utilization: 12, resets_at: "2026-12-06T12:00:00Z" },
              seven_day: { utilization: 35, resets_at: "2026-12-12T00:00:00Z" },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          ),
      });
      assert.equal(resOk.status, "ok");
      assert.equal(resOk.snapshots[0].source_tier, "tier3_oauth_optin");
      assert.equal(resOk.snapshots[0].w5.rem_pct, 88);
      assert.equal(resOk.snapshots[0].w7.rem_pct, 65);
    });

    // 15e. Concurrency regression: Claude 429 Retry-After is committed to SQLite BEFORE slower sibling resolves
    await withSandbox(async ({ stateDir, env }) => {
      setQuotaConfigValue(stateDir, "enable_claude_oauth_probe", "true");
      const T0 = Date.parse("2026-12-06T03:00:00Z");
      let clock = T0;
      const testToken = "explicit_concurrency_token_999";
      let releaseSibling;
      let signalClaudeFinished;
      const siblingBlocker = new Promise((r) => {
        releaseSibling = r;
      });
      const claudeFinished = new Promise((r) => {
        signalClaudeFinished = r;
      });

      const pendingRun = collectQuota({
        stateDir,
        fresh: true,
        env,
        now: () => clock,
        adapters: {
          antigravity: async () => ({ provider: "antigravity", skipped: true, status: "skipped", snapshots: [] }),
          copilot: async () => ({ provider: "copilot", skipped: true, status: "skipped", snapshots: [] }),
          deepseek: async () => ({ provider: "deepseek", skipped: true, status: "skipped", snapshots: [] }),
          kimi: async () => ({ provider: "kimi", skipped: true, status: "skipped", snapshots: [] }),
          openrouter: async () => ({ provider: "openrouter", skipped: true, status: "skipped", snapshots: [] }),
          claude: async (ctx) => {
            const res = await collectClaude({
              stateDir: ctx.stateDir,
              db: ctx.db,
              env: { ...ctx.env, CLAUDE_OAUTH_ACCESS_TOKEN: testToken },
              config: ctx.config,
              now: ctx.now,
              previousFailures: ctx.previousFailures,
              fetchFn: async () => {
                clock += 2_000;
                return new Response(JSON.stringify({ error: "rate limited" }), {
                  status: 429,
                  headers: { "Retry-After": "120" },
                });
              },
            });
            signalClaudeFinished();
            return res;
          },
          codex: async () => {
            await siblingBlocker;
            return { provider: "codex", skipped: true, status: "skipped", snapshots: [] };
          },
        },
      });

      await claudeFinished;
      await new Promise((r) => setTimeout(r, 20));

      // Verify SQLite collector_state ALREADY has retry_at_ms committed BEFORE codex resolves!
      const inspectDb = openQuotaStore(stateDir);
      try {
        const row = inspectDb.prepare("SELECT * FROM collector_state WHERE provider = 'claude'").get();
        assert.ok(row, "collector_state row for claude must exist before sibling finishes");
        assert.equal(row.retry_at_ms, T0 + 2_000 + 120_000);
        assert.equal(row.last_status, "rate_limited");
        assert.equal(row.consecutive_failures, 1);
      } finally {
        inspectDb.close();
      }

      releaseSibling();
      const settled = await pendingRun;
      assert.equal(settled.collectors.claude.retry_at_ms, T0 + 2_000 + 120_000);
      assert.equal(settled.collectors.claude.consecutive_failures, 1, "Must not double-increment failures");
      assert.equal(settled.collectors.claude.cooldown_active, true);
    });

    // 15f. Round 2 Fix #1: passive statusLine telemetry NEVER erases active OAuth Retry-After
    await withSandbox(async ({ stateDir, env }) => {
      setQuotaConfigValue(stateDir, "enable_claude_oauth_probe", "true");
      let clock = Date.parse("2026-12-06T04:00:00Z");
      const T0 = clock;
      const testToken = "explicit_passive_vs_oauth_token_999";
      let oauthCalls = 0;

      const adapters15f = {
        antigravity: async () => ({ provider: "antigravity", skipped: true, status: "skipped", snapshots: [] }),
        codex: async () => ({ provider: "codex", skipped: true, status: "skipped", snapshots: [] }),
        copilot: async () => ({ provider: "copilot", skipped: true, status: "skipped", snapshots: [] }),
        deepseek: async () => ({ provider: "deepseek", skipped: true, status: "skipped", snapshots: [] }),
        kimi: async () => ({ provider: "kimi", skipped: true, status: "skipped", snapshots: [] }),
        openrouter: async () => ({ provider: "openrouter", skipped: true, status: "skipped", snapshots: [] }),
        claude: (ctx) =>
          collectClaude({
            stateDir: ctx.stateDir,
            db: ctx.db,
            env: { ...ctx.env, CLAUDE_OAUTH_ACCESS_TOKEN: testToken },
            config: ctx.config,
            now: ctx.now,
            previousFailures: ctx.previousFailures,
            fetchFn: async () => {
              oauthCalls++;
              if (oauthCalls === 1) {
                return new Response(JSON.stringify({ error: "rate limited" }), {
                  status: 429,
                  headers: { "Retry-After": "120" },
                });
              }
              return new Response(
                JSON.stringify({
                  five_hour: { utilization: 10, resets_at: new Date(clock + 10_800_000).toISOString() },
                  seven_day: { utilization: 20, resets_at: new Date(clock + 72 * 3600_000).toISOString() },
                }),
                { status: 200, headers: { "Content-Type": "application/json" } }
              );
            },
          }),
      };

      // Step 1: 429 sets 120s cooldown deadline (T0 + 120_000)
      const r1 = await collectQuota({ stateDir, fresh: true, env, now: () => clock, adapters: adapters15f });
      assert.equal(oauthCalls, 1);
      assert.equal(r1.collectors.claude.retry_at_ms, T0 + 120_000);
      assert.equal(r1.collectors.claude.cooldown_active, true);

      // Step 2: Stale/delayed statusLine ingest does NOT clear retry_at_ms; OAuth makes 0 HTTP calls
      clock = T0 + 2_000;
      await ingestClaudeStatusLine({
        stateDir,
        now: () => clock,
        payload: {
          observed_at_ms: T0 - 4_000_000,
          rate_limits: { five_hour: { used_percentage: 30, resets_at: new Date(clock + 3600_000).toISOString() } },
        },
      });
      const dbAfterStale = openQuotaStore(stateDir);
      try {
        const stRow = dbAfterStale.prepare("SELECT * FROM collector_state WHERE provider = 'claude'").get();
        assert.equal(stRow.retry_at_ms, T0 + 120_000, "Stale passive ingest must not erase OAuth retry_at_ms");
      } finally {
        dbAfterStale.close();
      }
      const rStale = await collectQuota({ stateDir, env, now: () => clock, adapters: adapters15f });
      assert.equal(oauthCalls, 1, "Must suppress OAuth probe while retry_at_ms > nowMs");
      assert.equal(rStale.pools[0].raw_status, "unavailable");
      assert.equal(rStale.collectors.claude.retry_at_ms, T0 + 120_000);

      // Step 3: Fresh valid statusLine during active 120s cooldown returns tier2_telemetry ok while preserving retry_at_ms
      clock = T0 + 5_000;
      await ingestClaudeStatusLine({
        stateDir,
        now: () => clock,
        payload: {
          rate_limits: {
            five_hour: { used_percentage: 20, resets_at: new Date(T0 + 30_000).toISOString() },
          },
        },
      });
      clock = T0 + 6_000;
      const rFreshPassive = await collectQuota({ stateDir, env, now: () => clock, adapters: adapters15f });
      assert.equal(oauthCalls, 1);
      assert.equal(rFreshPassive.pools[0].source_tier, "tier2_telemetry");
      assert.equal(rFreshPassive.pools[0].raw_status, "ok");
      assert.equal(rFreshPassive.pools[0].w5.rem_pct, 80);
      assert.equal(rFreshPassive.pools[0].cooldown_active, true);
      assert.equal(rFreshPassive.pools[0].retry_at_ms, T0 + 120_000);
      assert.equal(rFreshPassive.collectors.claude.retry_at_ms, T0 + 120_000);

      // Step 4: Passive window expires before T0 + 120_000 -> OAuth fallback stays suppressed (0 calls)
      clock = T0 + 35_000;
      const rExpiredBeforeCooldown = await collectQuota({ stateDir, env, now: () => clock, adapters: adapters15f });
      assert.equal(oauthCalls, 1, "OAuth probe must remain suppressed after passive expiry during active cooldown");
      assert.equal(rExpiredBeforeCooldown.pools[0].raw_status, "unavailable");
      assert.equal(rExpiredBeforeCooldown.pools[0].w5, null);
      assert.equal(rExpiredBeforeCooldown.pools[0].cooldown_active, true);
      assert.equal(rExpiredBeforeCooldown.pools[0].retry_at_ms, T0 + 120_000);
      assert.equal(rExpiredBeforeCooldown.collectors.claude.retry_at_ms, T0 + 120_000);

      // Step 5: Once nowMs >= retry_at_ms, OAuth probe runs and 200 OK clears cooldown
      clock = T0 + 120_000;
      const rCleared = await collectQuota({ stateDir, env, now: () => clock, adapters: adapters15f });
      assert.equal(oauthCalls, 2);
      assert.equal(rCleared.pools[0].source_tier, "tier3_oauth_optin");
      assert.equal(rCleared.pools[0].raw_status, "ok");
      assert.equal(rCleared.pools[0].w5.rem_pct, 90);
      assert.equal(rCleared.pools[0].cooldown_active, false);
      assert.equal(rCleared.pools[0].retry_at_ms, 0);
      assert.equal(rCleared.collectors.claude.retry_at_ms, 0);
      assert.equal(rCleared.collectors.claude.consecutive_failures, 0);
    });
  });

  // 16. Phase 3 HTTP server security, /mcp privacy boundary, recommendations_matrix, & quota serve
  await runTest("http: loopback default, non-loopback token, Host/Origin 403, /mcp privacy boundary, matrix, and zero-balance defer", async () => {
    assert.equal(DEFAULT_QUOTA_HOST, "127.0.0.1");

    // 16a. Non-loopback host rejected without >=16 char authToken (never echoes token)
    await withSandbox(async ({ stateDir, env }) => {
      assert.throws(
        () => createHttpServer({ stateDir, host: "0.0.0.0", env }),
        /Refusing non-loopback bind/i
      );
      const shortSecret = "short_secret_9";
      assert.throws(
        () => createHttpServer({ stateDir, host: "0.0.0.0", authToken: shortSecret, env }),
        (err) => /at least 16 characters/i.test(err.message) && !err.message.includes(shortSecret)
      );

      // CLI `quota serve --host 0.0.0.0` without token fails non-zero
      await assert.rejects(
        () => execFileAsync(QUOTA_BIN, ["serve", "--host", "0.0.0.0", "--port", "0"], { env }),
        (err) => err.code === 2
      );
    });

    // 16b. Authenticated non-loopback bind + Host/Origin/Bearer checks
    await withSandbox(async ({ stateDir, env }) => {
      const secretToken = "quota_http_bearer_secret_token_2026";
      const { server: authSrv, port: authPort, close: closeAuth } = await runHttpServer({
        stateDir,
        port: 0,
        host: "0.0.0.0",
        authToken: secretToken,
        allowedHosts: ["custom-host.internal"],
        env,
        installSignalHandlers: false,
      });
      const authBase = `http://127.0.0.1:${authPort}`;
      try {
        // /health works unauthenticated with valid Host, blocks untrusted Host (403)
        assert.equal((await fetch(`${authBase}/health`)).status, 200);

        const rawReqStatus = (hostHdr, pathStr = "/health", method = "GET", headers = {}, bodyStr = null) =>
          new Promise((resolve, reject) => {
            const r = http.request(
              {
                host: "127.0.0.1",
                port: authPort,
                path: pathStr,
                method,
                headers: { Host: hostHdr, ...headers },
              },
              (res) => {
                res.resume();
                res.on("end", () => resolve({ status: res.statusCode, headers: res.headers }));
              }
            );
            r.on("error", reject);
            if (bodyStr !== null) r.write(bodyStr);
            r.end();
          });

        assert.equal((await rawReqStatus("evil-rebind.example:" + authPort)).status, 403);
        assert.equal((await rawReqStatus("custom-host.internal:" + authPort)).status, 200);

        // Raw HTTP/1.0 request missing Host header -> 403
        const rawMissingHostResp = await new Promise((resolve, reject) => {
          const sock = net.connect({ host: "127.0.0.1", port: authPort }, () => {
            sock.write("GET /health HTTP/1.0\r\n\r\n");
          });
          let data = "";
          sock.on("data", (chunk) => {
            data += chunk.toString("utf8");
          });
          sock.on("end", () => resolve(data));
          sock.on("error", reject);
        });
        assert.match(rawMissingHostResp, /^HTTP\/1\.[01] 403 /);

        // Missing or wrong Bearer token -> 401 + WWW-Authenticate: Bearer on /, /api/state, /mcp
        for (const ep of [
          { path: "/", method: "GET" },
          { path: "/api/state", method: "GET" },
          {
            path: "/mcp",
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
          },
        ]) {
          const unauth = await fetch(`${authBase}${ep.path}`, {
            method: ep.method,
            headers: ep.headers,
            body: ep.body,
          });
          assert.equal(unauth.status, 401, `Expected 401 on unauthenticated ${ep.path}`);
          assert.equal(unauth.headers.get("www-authenticate"), "Bearer");

          const badTok = await fetch(`${authBase}${ep.path}`, {
            method: ep.method,
            headers: { ...ep.headers, Authorization: "Bearer wrong_token_value" },
            body: ep.body,
          });
          assert.equal(badTok.status, 401);
        }

        // Valid Bearer token succeeds on GET /, mints HttpOnly SameSite=Strict session cookie (never embedding token),
        // cookie works ONLY for read-only GET / & GET /api/state (rejected on POST /mcp & POST /statusline/claude), and can be revoked
        const authedState = await fetch(`${authBase}/api/state`, {
          headers: { Authorization: `Bearer ${secretToken}` },
        });
        assert.equal(authedState.status, 200);

        const authedHtmlRes = await fetch(`${authBase}/`, {
          headers: { Authorization: `Bearer ${secretToken}` },
        });
        assert.equal(authedHtmlRes.status, 200);
        const setCookieHdr = authedHtmlRes.headers.get("set-cookie") || "";
        assert.match(setCookieHdr, /^quota_session=[A-Za-z0-9_-]{32,128};/);
        assert.match(setCookieHdr, /HttpOnly/i);
        assert.match(setCookieHdr, /SameSite=Strict/i);
        assert.match(setCookieHdr, /Path=\//i);
        assert.match(setCookieHdr, /Max-Age=\d+/i);
        assert.equal(setCookieHdr.includes(secretToken), false, "Session cookie must never contain raw Bearer token");
        const authedHtmlText = await authedHtmlRes.text();
        assert.equal(authedHtmlText.includes(secretToken), false, "Dashboard HTML must never embed raw Bearer token");

        const sessionCookiePair = setCookieHdr.split(";")[0];
        const cookieStateRes = await fetch(`${authBase}/api/state?fresh=1`, {
          headers: { Cookie: sessionCookiePair },
        });
        assert.equal(cookieStateRes.status, 200);
        const cookieHtmlRes = await fetch(`${authBase}/`, {
          headers: { Cookie: sessionCookiePair },
        });
        assert.equal(cookieHtmlRes.status, 200);

        const cookieMcpRes = await fetch(`${authBase}/mcp`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: sessionCookiePair },
          body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
        });
        assert.equal(cookieMcpRes.status, 401, "POST /mcp must reject cookie-only auth with 401");
        assert.equal(cookieMcpRes.headers.get("www-authenticate"), "Bearer");

        // HTTPS / X-Forwarded-Proto: https from loopback adds Secure attribute
        const httpsRootRes = await fetch(`${authBase}/`, {
          headers: { Authorization: `Bearer ${secretToken}`, "X-Forwarded-Proto": "https" },
        });
        assert.equal(httpsRootRes.status, 200);
        assert.match(httpsRootRes.headers.get("set-cookie") || "", /;\s*Secure\b/i);

        // Revoked session cookie returns 401
        authSrv.clearSessions();
        const revokedStateRes = await fetch(`${authBase}/api/state?fresh=1`, {
          headers: { Cookie: sessionCookiePair },
        });
        assert.equal(revokedStateRes.status, 401);
        assert.equal(revokedStateRes.headers.get("www-authenticate"), "Bearer");

        // Loopback POST /statusline/claude succeeds without Bearer when Origin is omitted,
        // but rejects ANY browser Origin (even same-origin) with 403
        const slSameOrigin = await fetch(`${authBase}/statusline/claude`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: authBase },
          body: JSON.stringify({ rate_limits: { five_hour: { used_percentage: 10, resets_at: "2026-12-30T00:00:00Z" } } }),
        });
        assert.equal(slSameOrigin.status, 403);

        const slHookLoopback = await fetch(`${authBase}/statusline/claude`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ rate_limits: { five_hour: { used_percentage: 10, resets_at: "2026-12-30T00:00:00Z" } } }),
        });
        assert.equal(slHookLoopback.status, 200);

        // Non-loopback remoteAddress enforces Bearer 401 (even with valid cookie) and allows valid Bearer -> 200 on /statusline/claude
        const reqList = authSrv.listeners("request");
        assert.equal(reqList.length, 1);
        const invokeAuthListener = async ({ headers, body = null, remoteAddress = "192.168.1.55" }) => {
          const mockReq = new PassThrough();
          mockReq.method = "POST";
          mockReq.url = "/statusline/claude";
          mockReq.headers = {
            host: `127.0.0.1:${authPort}`,
            "content-type": "application/json",
            ...headers,
          };
          mockReq.socket = { remoteAddress };
          let statusCode = 0;
          let resHeaders = {};
          let resBody = "";
          const done = new Promise((resolve) => {
            const mockRes = {
              writeHead(code, hdrs = {}) {
                statusCode = code;
                resHeaders = Object.fromEntries(
                  Object.entries(hdrs).map(([k, v]) => [k.toLowerCase(), v])
                );
              },
              end(chunk = "") {
                if (chunk) resBody += String(chunk);
                resolve({ statusCode, headers: resHeaders, body: resBody });
              },
            };
            reqList[0](mockReq, mockRes);
          });
          if (body !== null) {
            mockReq.end(body);
          } else {
            mockReq.end();
          }
          return done;
        };

        const nonLoopNoTok = await invokeAuthListener({ headers: {} });
        assert.equal(nonLoopNoTok.statusCode, 401);
        assert.equal(nonLoopNoTok.headers["www-authenticate"], "Bearer");

        const nonLoopCookieOnly = await invokeAuthListener({ headers: { cookie: sessionCookiePair } });
        assert.equal(nonLoopCookieOnly.statusCode, 401);

        const nonLoopWithTok = await invokeAuthListener({
          headers: { authorization: `Bearer ${secretToken}` },
          body: JSON.stringify({
            rate_limits: { five_hour: { used_percentage: 15, resets_at: "2026-12-30T00:00:00Z" } },
          }),
        });
        assert.equal(nonLoopWithTok.statusCode, 200);
        assert.deepEqual(JSON.parse(nonLoopWithTok.body), { ok: true });
      } finally {
        await closeAuth();
      }
    });

    // 16c. Loopback server: routes, HTTP /mcp sanitization across ALL 4 tools (success + error), matrix & zero-balance defer
    await withSandbox(async ({ stateDir, env }) => {
      const T0 = Date.parse("2026-12-06T02:30:00Z");
      const emailCanary = "private.user@leakcheck.example";
      const loginCanary = "copilot_login_canary_88";
      const pathCanary = `${stateDir}/internal/auth-store.json`;
      let antigravityCalls = 0;
      const mockAdapters = {
        antigravity: async () => {
          antigravityCalls++;
          return {
            provider: "antigravity",
            status: "ok",
            error: null,
            retryAtMs: 0,
            retryReason: null,
            snapshots: [
              {
                provider: "antigravity",
                pool_id: "antigravity:gemini",
                pool_label: `Gemini (${emailCanary})`,
                account_label: emailCanary,
                source_tier: "tier1_native",
                precision: "exact",
                w5: { rem_pct: 84, reset_at_ms: T0 + 2 * 3600_000, window_mins: 300, inactive: 0 },
                w7: { rem_pct: 61, reset_at_ms: T0 + 48 * 3600_000, window_mins: 10080, inactive: 0 },
                raw_status: "ok",
              },
            ],
          };
        },
        codex: async () => ({
          provider: "codex",
          status: "ok",
          error: null,
          retryAtMs: 0,
          retryReason: null,
          snapshots: [
            {
              provider: "codex",
              pool_id: "codex:default",
              pool_label: "Codex (Pro)",
              source_tier: "tier1_native",
              precision: "exact",
              w5: { rem_pct: 72, reset_at_ms: T0 + 3 * 3600_000, window_mins: 300, inactive: 0 },
              w7: { rem_pct: 91, reset_at_ms: T0 + 96 * 3600_000, window_mins: 10080, inactive: 0 },
              raw_status: "ok",
            },
          ],
        }),
        copilot: async () => ({
          provider: "copilot",
          status: "rate_limited",
          error: `Contact ${emailCanary} ${pathCanary} bearer Bearer secret_copilot_99`,
          retryAtMs: T0 + 120_000,
          retryReason: "http_429",
          snapshots: [
            {
              provider: "copilot",
              pool_id: "copilot:premium",
              pool_label: "Copilot Premium",
              account_label: loginCanary,
              source_tier: "tier1_native",
              precision: "exact",
              raw_status: "rate_limited",
              error_message: `Contact ${emailCanary} ${pathCanary} Bearer secret_copilot_99`,
            },
          ],
        }),
        deepseek: async () => ({ provider: "deepseek", skipped: true, status: "skipped", snapshots: [] }),
        kimi: async () => ({ provider: "kimi", skipped: true, status: "skipped", snapshots: [] }),
        openrouter: async () => ({ provider: "openrouter", skipped: true, status: "skipped", snapshots: [] }),
      };

      const { port, close } = await runHttpServer({
        stateDir,
        port: 0,
        host: "127.0.0.1",
        env,
        now: () => T0,
        adapters: mockAdapters,
        installSignalHandlers: false,
      });
      const baseUrl = `http://127.0.0.1:${port}`;

      try {
        // Stdio MCP contract remains unchanged (includes state_dir / account_label)
        const stdioReply = await handleMcpMessage(
          { jsonrpc: "2.0", id: 101, method: "tools/call", params: { name: "quota_status", arguments: { fresh: true } } },
          { stateDir, env, now: () => T0, adapters: mockAdapters }
        );
        const stdioPayload = JSON.parse(stdioReply.result.content[0].text);
        assert.equal(stdioPayload.state_dir, stateDir, "Stdio MCP contract must stay untouched");

        // GET /
        const htmlRes = await fetch(`${baseUrl}/?size=L&role=audit`);
        assert.equal(htmlRes.status, 200);
        assert.match(htmlRes.headers.get("content-type") || "", /^text\/html/);
        assert.equal(htmlRes.headers.get("x-content-type-options"), "nosniff");
        assert.equal(htmlRes.headers.get("referrer-policy"), "no-referrer");
        assert.equal(htmlRes.headers.get("access-control-allow-origin"), null);
        assert.ok(htmlRes.headers.get("content-security-policy"));
        const html = await htmlRes.text();
        assert.match(html, /ORCA DEVCONTAINER/);
        for (const forbidden of [emailCanary, loginCanary, stateDir, "secret_copilot_99", ...DECOY_SECRETS]) {
          assert.equal(html.includes(forbidden), false, `HTML leaked '${forbidden}'`);
        }

        // GET /health
        const health = await fetch(`${baseUrl}/health`).then((r) => r.json());
        assert.equal(health.ok, true);
        assert.equal(health.service, "quota-mcp");
        assert.equal(health.version, QUOTA_VERSION);
        assert.ok(health.pools >= 2);

        // GET /api/state?fresh=0 and ?fresh=1 + canonical recommendations_matrix
        const stateCached = await fetch(`${baseUrl}/api/state?fresh=0`).then((r) => r.json());
        assert.equal(antigravityCalls, 1);
        assert.ok(Array.isArray(stateCached.pools));
        assert.ok(stateCached.calibrations["antigravity:gemini"].M);
        assert.ok(stateCached.recommendation);
        assert.ok(stateCached.recommendations_matrix?.M?.coding);
        assert.ok(stateCached.recommendations_matrix?.XL?.design);
        assert.equal(
          JSON.stringify(stateCached.recommendation),
          JSON.stringify(stateCached.recommendations_matrix.M.coding)
        );
        const stateText = JSON.stringify(stateCached);
        for (const forbidden of [emailCanary, loginCanary, stateDir, "secret_copilot_99"]) {
          assert.equal(stateText.includes(forbidden), false, `/api/state leaked '${forbidden}'`);
        }

        const stateFresh = await fetch(`${baseUrl}/api/state?fresh=1`).then((r) => r.json());
        assert.equal(antigravityCalls, 2);
        const copilotPool = stateFresh.pools.find((p) => p.pool_id === "copilot:premium");
        assert.equal(copilotPool.cooldown_active, true);
        assert.equal(copilotPool.retry_at_ms, T0 + 120_000);
        assert.equal(copilotPool.account_label, undefined);

        const badQuery = await fetch(`${baseUrl}/api/state?size=INVALID`);
        assert.equal(badQuery.status, 400);

        // Origin & Host enforcement
        const evilState = await fetch(`${baseUrl}/api/state`, {
          headers: { Origin: "https://evil.example" },
        });
        assert.equal(evilState.status, 403);

        // POST /mcp Streamable HTTP
        const initRes = await fetch(`${baseUrl}/mcp`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { protocolVersion: "2025-11-25" },
          }),
        });
        assert.equal(initRes.status, 200);
        const initJson = await initRes.json();
        assert.equal(initJson.result.serverInfo.version, QUOTA_VERSION);

        const notifRes = await fetch(`${baseUrl}/mcp`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
        });
        assert.equal(notifRes.status, 202);

        const toolsList = await fetch(`${baseUrl}/mcp`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
        }).then((r) => r.json());
        assert.deepEqual(
          toolsList.result.tools.map((t) => t.name),
          ["quota_status", "quota_recommend", "quota_record_run", "quota_history"]
        );

        // Success envelopes across ALL 4 HTTP MCP tools: zero state_dir/account_label/email/path/secret leaks
        for (const call of [
          { id: 3, name: "quota_status", args: {} },
          { id: 4, name: "quota_recommend", args: { task_size: "M", task_role: "coding" } },
          {
            id: 5,
            name: "quota_record_run",
            args: {
              phase: "start",
              run_id: `run-${emailCanary}`,
              task_size: "M",
              task_role: "coding",
              pool_id: "antigravity:gemini",
              model_id: "gemini-2.5-pro",
              caller: emailCanary,
            },
          },
          {
            id: 6,
            name: "quota_record_run",
            args: { phase: "finish", run_id: `run-${emailCanary}`, outcome: "success", total_tokens: 15000 },
          },
          { id: 7, name: "quota_history", args: { days: 30, group_by: "model" } },
        ]) {
          const r = await fetch(`${baseUrl}/mcp`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: call.id,
              method: "tools/call",
              params: { name: call.name, arguments: call.args },
            }),
          }).then((res) => res.json());
          assert.ok(!r.error && !r.result?.isError, `HTTP MCP ${call.name} failed`);
          const replyText = JSON.stringify(r);
          for (const secret of [emailCanary, loginCanary, stateDir, "secret_copilot_99", ...DECOY_SECRETS]) {
            assert.equal(replyText.includes(secret), false, `HTTP MCP ${call.name} leaked '${secret}'`);
          }
          assert.equal(replyText.includes("state_dir"), false, `HTTP MCP ${call.name} must strip state_dir`);
          assert.equal(replyText.includes("account_label"), false, `HTTP MCP ${call.name} must strip account_label`);
        }

        // Error envelopes across ALL 4 HTTP MCP tools (isError: true + JSON-RPC error) never echo canaries/paths
        for (const errCall of [
          { id: 81, name: "quota_status", args: { provider: pathCanary } },
          { id: 82, name: "quota_recommend", args: { task_size: emailCanary, task_role: "coding" } },
          { id: 83, name: "quota_record_run", args: { phase: "finish", run_id: pathCanary, outcome: "success" } },
          { id: 84, name: "quota_history", args: { days: 30, group_by: loginCanary } },
        ]) {
          const r = await fetch(`${baseUrl}/mcp`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: errCall.id,
              method: "tools/call",
              params: { name: errCall.name, arguments: errCall.args },
            }),
          }).then((res) => res.json());
          assert.equal(r.result?.isError, true);
          assert.equal(r.result.content[0].text, "Tool execution failed");
          const txt = JSON.stringify(r);
          for (const secret of [emailCanary, loginCanary, pathCanary, stateDir]) {
            assert.equal(txt.includes(secret), false, `Error envelope leaked '${secret}'`);
          }
        }

        const unknownToolRpc = await fetch(`${baseUrl}/mcp`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 85,
            method: "tools/call",
            params: { name: `tool_${pathCanary}_${emailCanary}`, arguments: {} },
          }),
        }).then((r) => r.json());
        assert.equal(unknownToolRpc.error.code, -32601);
        assert.equal(unknownToolRpc.error.message, "Method not found");

        // Direct unit check on sanitizeHttpMcpReply across BOTH structuredContent and content[].text for all 4 tools
        const syntheticTools = [
          {
            name: "quota_status",
            payload: {
              collected_at_ms: T0,
              ttl_ms: 60_000,
              fresh: true,
              state_dir: stateDir,
              db_path: pathCanary,
              account_label: loginCanary,
              pools: [
                {
                  provider: "codex",
                  pool_id: "codex:default",
                  pool_label: `Codex (${emailCanary})`,
                  account_label: loginCanary,
                  source_tier: "tier1_native",
                  precision: "exact",
                  raw_status: "ok",
                  error_message: `Leak ${pathCanary}`,
                },
              ],
              collectors: {
                codex: { last_status: "ok", consecutive_failures: 0, retry_at_ms: 0, error: pathCanary },
              },
            },
          },
          {
            name: "quota_recommend",
            payload: {
              action: "proceed",
              degrade_level: 0,
              task_size: "M",
              task_role: "coding",
              caller: emailCanary,
              preferred_agent: "codex",
              preferred_agent_honored: true,
              state_dir: stateDir,
              db_path: pathCanary,
              account_label: loginCanary,
              candidates: [
                {
                  provider: "codex",
                  pool_id: "codex:default",
                  pool_label: `Codex (${emailCanary})`,
                  account_label: loginCanary,
                  model: "gpt-5.4",
                  effort: "high",
                  score: 88,
                },
              ],
              rejected: [
                {
                  provider: "copilot",
                  pool_id: "copilot:premium",
                  pool_label: `Copilot (${emailCanary})`,
                  account_label: loginCanary,
                  gate1_status: "unavailable",
                  failing_windows: ["w30"],
                  reasons: [`secret path ${pathCanary} ${loginCanary}`],
                },
              ],
              evaluated_at_ms: T0,
            },
          },
          {
            name: "quota_record_run",
            payload: {
              phase: "finish",
              snapshot_captured: true,
              snapshot_status: "ok",
              window_crossed: 0,
              state_dir: stateDir,
              db_path: pathCanary,
              account_label: loginCanary,
              run: {
                task_id: "unit-rec-1",
                size_class: "M",
                role: "coding",
                provider: "codex",
                pool_id: "codex:default",
                model: "gpt-5.4",
                caller: `agent@${pathCanary}`,
                account_label: loginCanary,
                secret_diag: pathCanary,
              },
            },
          },
          {
            name: "quota_history",
            payload: {
              days: 30,
              group_by: "model",
              since_ms: T0 - 86400_000,
              state_dir: stateDir,
              db_path: pathCanary,
              account_label: loginCanary,
              totals: { runs: 1 },
              groups: [{ key: `model_${emailCanary}`, runs: 1, account_label: loginCanary, diag: pathCanary }],
              recent_runs: [
                {
                  task_id: "hist-1",
                  provider: "codex",
                  pool_id: "codex:default",
                  model: "gpt-5.4",
                  caller: emailCanary,
                  account_label: loginCanary,
                  diag: pathCanary,
                },
              ],
            },
          },
        ];
        for (const stCase of syntheticTools) {
          const sanitized = sanitizeHttpMcpReply(
            { jsonrpc: "2.0", id: 90, method: "tools/call", params: { name: stCase.name } },
            {
              jsonrpc: "2.0",
              id: 90,
              result: {
                structuredContent: stCase.payload,
                content: [{ type: "text", text: JSON.stringify(stCase.payload) }],
              },
            }
          );
          const scText = JSON.stringify(sanitized.result.structuredContent);
          const contentText = sanitized.result.content[0].text;
          assert.deepEqual(
            JSON.parse(contentText),
            sanitized.result.structuredContent,
            `structuredContent and content[0].text must match after sanitization for ${stCase.name}`
          );
          for (const channel of [scText, contentText]) {
            for (const keyName of ['"state_dir"', '"db_path"', '"account_label"', emailCanary, pathCanary, loginCanary]) {
              assert.equal(
                channel.includes(keyName),
                false,
                `sanitizeHttpMcpReply(${stCase.name}) leaked ${keyName}`
              );
            }
          }
        }

        // Stored-run canary regression (Finding 3): free-form pool_id deriving email/path/login provider,
        // unknown model, and run_id leak ZERO substrings through HTTP POST /mcp quota_record_run & quota_history
        const rogueCanaryEmail = "alice.canary@example.test";
        const rogueCanaryPath = "/tmp/canary-secret-dir";
        const rogueCanaryModel = "alice_login_canary";
        const rogueCanaryRunId = "run-octo_login_canary-/tmp/canary-secret-dir";
        const rogueCanaries = ["alice.canary", "example.test", "canary-secret-dir", rogueCanaryModel, "octo_login_canary"];

        const rogueStart = await fetch(`${baseUrl}/mcp`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 91,
            method: "tools/call",
            params: {
              name: "quota_record_run",
              arguments: {
                phase: "start",
                run_id: rogueCanaryRunId,
                task_size: "M",
                task_role: "coding",
                pool_id: `${rogueCanaryEmail}:${rogueCanaryPath}`,
                model_id: rogueCanaryModel,
                caller: rogueCanaryModel,
              },
            },
          }),
        }).then((r) => r.json());
        const rogueStartPayload = JSON.parse(rogueStart.result.content[0].text);
        assert.equal(rogueStartPayload.run.provider, "unknown");
        assert.equal(rogueStartPayload.run.pool_id, "unknown:unknown");
        assert.equal(rogueStartPayload.run.model, "unknown");
        assert.equal(rogueStartPayload.run.caller, null);
        for (const c of rogueCanaries) {
          assert.equal(JSON.stringify(rogueStart).includes(c), false, `HTTP quota_record_run start leaked '${c}'`);
        }

        const rogueFinish = await fetch(`${baseUrl}/mcp`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 92,
            method: "tools/call",
            params: {
              name: "quota_record_run",
              arguments: {
                phase: "finish",
                run_id: rogueCanaryRunId,
                outcome: "success",
                total_tokens: 1000,
              },
            },
          }),
        }).then((r) => r.json());
        const rogueFinishPayload = JSON.parse(rogueFinish.result.content[0].text);
        assert.equal(rogueFinishPayload.run.provider, "unknown");
        assert.equal(rogueFinishPayload.run.pool_id, "unknown:unknown");
        assert.equal(rogueFinishPayload.run.model, "unknown");
        for (const c of rogueCanaries) {
          assert.equal(JSON.stringify(rogueFinish).includes(c), false, `HTTP quota_record_run finish leaked '${c}'`);
        }

        for (const grp of ["model", "task_size", "day"]) {
          const histRes = await fetch(`${baseUrl}/mcp`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 93,
              method: "tools/call",
              params: {
                name: "quota_history",
                arguments: { days: 30, group_by: grp },
              },
            }),
          }).then((r) => r.json());
          const histRaw = JSON.stringify(histRes);
          for (const c of rogueCanaries) {
            assert.equal(histRaw.includes(c), false, `HTTP quota_history(group_by=${grp}) leaked '${c}'`);
          }
          const histParsed = JSON.parse(histRes.result.content[0].text);
          if (grp === "model") {
            assert.ok(histParsed.groups.some((g) => g.key === "unknown"));
          }
          assert.ok(histParsed.recent_runs.every((r) => r.provider === "unknown" || ["antigravity", "claude", "codex", "copilot", "deepseek", "kimi", "openrouter"].includes(r.provider)));
        }

        // Stdio MCP quota_history continues returning raw internal stored values untouched
        const stdioHist = await handleMcpMessage(
          { jsonrpc: "2.0", id: 94, method: "tools/call", params: { name: "quota_history", arguments: { days: 30, group_by: "model" } } },
          { stateDir, env, now: () => T0 }
        );
        const stdioHistText = stdioHist.result.content[0].text;
        assert.equal(stdioHistText.includes(rogueCanaryModel), true, "Stdio MCP contract must remain unchanged");

        // /mcp HTTP method, Origin, Content-Type, malformed JSON -32700, & 413 body cap checks
        assert.equal((await fetch(`${baseUrl}/mcp`)).status, 405);
        assert.equal((await fetch(`${baseUrl}/mcp`, { method: "DELETE" })).status, 200);
        assert.equal(
          (
            await fetch(`${baseUrl}/mcp`, {
              method: "POST",
              headers: { "Content-Type": "text/plain" },
              body: "{}",
            })
          ).status,
          415
        );
        assert.equal(
          (
            await fetch(`${baseUrl}/mcp`, {
              method: "POST",
              headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
              body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "ping" }),
            })
          ).status,
          403
        );
        const mcpBadJson = await fetch(`${baseUrl}/mcp`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: '{"bad": "MCP_CANARY_LEAK_777',
        });
        assert.equal(mcpBadJson.status, 400);
        const mcpBadBody = await mcpBadJson.text();
        assert.equal(mcpBadBody.includes("MCP_CANARY_LEAK_777"), false);
        assert.equal(JSON.parse(mcpBadBody).error.code, -32700);

        const oversizedMcp = await fetch(`${baseUrl}/mcp`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 10, method: "ping", pad: "x".repeat(MAX_MCP_HTTP_BODY_BYTES + 256) }),
        });
        assert.equal(oversizedMcp.status, 413);

        // POST /statusline/claude
        const slPost = await fetch(`${baseUrl}/statusline/claude`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            transcript: "HTTP_SL_TRANSCRIPT_CANARY",
            rate_limits: {
              five_hour: { used_percentage: 40, resets_at: "2026-12-06T06:00:00Z" },
              seven_day: { used_percentage: 10, resets_at: "2026-12-11T00:00:00Z" },
            },
          }),
        });
        assert.equal(slPost.status, 200);
        assert.deepEqual(await slPost.json(), { ok: true });

        const stateWithClaude = await fetch(`${baseUrl}/api/state?fresh=0`).then((r) => r.json());
        const claudePool = stateWithClaude.pools.find((p) => p.pool_id === "claude:default");
        assert.ok(claudePool);
        assert.equal(claudePool.w5.rem_pct, 60);
        assert.equal(claudePool.source_tier, "tier2_telemetry");
        assertDbFreeOfStrings(stateDir, ["HTTP_SL_TRANSCRIPT_CANARY", ...DECOY_SECRETS]);

        const slBad = await fetch(`${baseUrl}/statusline/claude`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: '{"bad": "SL_JSON_CANARY_888',
        });
        assert.equal(slBad.status, 400);
        assert.equal((await slBad.text()).includes("SL_JSON_CANARY_888"), false);

        const slUnusable = await fetch(`${baseUrl}/statusline/claude`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ session_id: "empty" }),
        });
        assert.equal(slUnusable.status, 400);

        const slTooBig = await fetch(`${baseUrl}/statusline/claude`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ pad: "y".repeat(MAX_STATUSLINE_BODY_BYTES + 128) }),
        });
        assert.equal(slTooBig.status, 413);

        // 404 & 405
        assert.equal((await fetch(`${baseUrl}/nonexistent`)).status, 404);
        assert.equal((await fetch(`${baseUrl}/health`, { method: "POST" })).status, 405);
      } finally {
        await close();
      }
    });

    // 16d. Zero-balance DeepSeek + overflow_api.enabled=true -> canonical matrix returns defer
    await withSandbox(async ({ stateDir, env }) => {
      setQuotaConfigValue(stateDir, "overflow_api.enabled", "true");
      setQuotaConfigValue(stateDir, "overflow_api.providers", "deepseek");
      const T0 = Date.parse("2026-12-06T03:30:00Z");
      const zeroBalAdapters = {
        antigravity: async () => ({
          provider: "antigravity",
          status: "ok",
          snapshots: [
            {
              provider: "antigravity",
              pool_id: "antigravity:gemini",
              pool_label: "Gemini",
              source_tier: "tier1_native",
              precision: "exact",
              w5: { rem_pct: 1, reset_at_ms: T0 + 2 * 3600_000, window_mins: 300, inactive: 0 },
              w7: { rem_pct: 1, reset_at_ms: T0 + 48 * 3600_000, window_mins: 10080, inactive: 0 },
              raw_status: "ok",
            },
          ],
        }),
        codex: async () => ({ provider: "codex", skipped: true, status: "skipped", snapshots: [] }),
        copilot: async () => ({ provider: "copilot", skipped: true, status: "skipped", snapshots: [] }),
        claude: async () => ({ provider: "claude", skipped: true, status: "skipped", snapshots: [] }),
        deepseek: async () => ({
          provider: "deepseek",
          status: "ok",
          snapshots: [
            {
              provider: "deepseek",
              pool_id: "deepseek:api",
              pool_label: "DeepSeek API",
              source_tier: "manual_budget",
              precision: "estimated",
              w30: { rem_pct: 0, reset_at_ms: T0 + 10 * 86400_000, window_mins: 43200, inactive: 0 },
              balance_amount: 0,
              balance_currency: "USD",
              raw_status: "ok",
            },
          ],
        }),
        kimi: async () => ({ provider: "kimi", skipped: true, status: "skipped", snapshots: [] }),
        openrouter: async () => ({ provider: "openrouter", skipped: true, status: "skipped", snapshots: [] }),
      };

      const { port, close } = await runHttpServer({
        stateDir,
        port: 0,
        host: "127.0.0.1",
        env,
        now: () => T0,
        adapters: zeroBalAdapters,
        installSignalHandlers: false,
      });
      try {
        const st = await fetch(`http://127.0.0.1:${port}/api/state?fresh=1&size=M&role=coding`).then((r) => r.json());
        assert.equal(st.overflow_enabled, true);
        assert.equal(st.recommendation.action, "defer");
        assert.equal(st.recommendations_matrix.M.coding.action, "defer");
        assert.equal(st.recommendation.selected, null);
      } finally {
        await close();
      }
    });

    // CLI `quota serve` startup & SIGTERM graceful shutdown
    await withSandbox(async ({ env }) => {
      const probe = net.createServer();
      await new Promise((r) => probe.listen(0, "127.0.0.1", r));
      const freePort = probe.address().port;
      await new Promise((r) => probe.close(r));

      const child = spawn(QUOTA_BIN, ["serve", "--port", String(freePort), "--host", "127.0.0.1"], {
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      try {
        let ready = false;
        for (let i = 0; i < 40; i++) {
          try {
            const h = await fetch(`http://127.0.0.1:${freePort}/health`);
            if (h.status === 200) {
              ready = true;
              break;
            }
          } catch {
            // Wait for server bind.
          }
          await new Promise((r) => setTimeout(r, 50));
        }
        assert.equal(ready, true, "quota serve CLI must listen on requested port");
        child.kill("SIGTERM");
        const exitCode = await new Promise((resolve) => child.on("close", resolve));
        assert.equal(exitCode, 0);
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
      }
    });
  });

  // 17. Phase 3 Claude atomic flock hook, proxy immunity, setup.mjs proj web relocation conflict, & strict hook ownership
  await runTest("setup: Claude atomic flock hook, pre-transport filter, proxy immunity, and safe port relocation", async () => {
    // 17a. Claude statusLine hook wiring, concurrency lock, stamp fail-closed, pre-filtering, proxy immunity
    await withSandbox(async ({ sandbox, homeDir, stateDir, sysBin, env }) => {
      const claudeSettingsPath = path.join(homeDir, ".claude", "settings.json");
      fs.writeFileSync(
        claudeSettingsPath,
        JSON.stringify({ theme: "dark", unrelatedFlag: 42 }, null, 2) + "\n",
        { encoding: "utf8", mode: 0o600 }
      );

      let postCount = 0;
      const receivedBodies = [];
      const receivedAuthHeaders = [];
      const srv = http.createServer((req, res) => {
        if (req.method === "POST" && req.url === "/statusline/claude") {
          receivedAuthHeaders.push(req.headers.authorization || null);
          const chunks = [];
          req.on("data", (c) => chunks.push(c));
          req.on("end", () => {
            postCount++;
            const rawText = Buffer.concat(chunks).toString("utf8");
            receivedBodies.push(rawText);
            void ingestClaudeStatusLine({
              stateDir,
              payload: JSON.parse(rawText),
            }).then(
              () => {
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end('{"ok":true}');
              },
              () => {
                res.writeHead(400);
                res.end();
              }
            );
          });
          return;
        }
        res.writeHead(404);
        res.end();
      });
      await new Promise((r) => srv.listen(0, "127.0.0.1", r));
      const hookPort = srv.address().port;

      // Trap proxy server that MUST receive 0 requests even with proxy env vars & .curlrc set
      let proxyHits = 0;
      const proxySrv = http.createServer((_req, res) => {
        proxyHits++;
        res.writeHead(500);
        res.end();
      });
      await new Promise((r) => proxySrv.listen(0, "127.0.0.1", r));
      const proxyPort = proxySrv.address().port;

      try {
        const res1 = runSetup({ stateDir, skipWeb: true, port: hookPort, homeDir, sysBin, env });
        assert.equal(res1.claudeStatusLine.status, "configured");
        assert.equal(fs.statSync(claudeSettingsPath).mode & 0o777, 0o600);
        const cfg1 = JSON.parse(fs.readFileSync(claudeSettingsPath, "utf8"));
        assert.equal(cfg1.theme, "dark");
        assert.equal(cfg1.unrelatedFlag, 42);
        assert.equal(cfg1.statusLine.type, "command");
        assert.match(cfg1.statusLine.command, new RegExp(`claude-statusline-hook\\.sh.*--port ${hookPort}`));

        const res2 = runSetup({ stateDir, skipWeb: true, port: hookPort, homeDir, sysBin, env });
        assert.equal(res2.claudeStatusLine.status, "already configured");

        const res3 = runSetup({ stateDir, skipWeb: true, port: hookPort + 1, homeDir, sysBin, env });
        assert.equal(res3.claudeStatusLine.status, "updated");

        // Strict canonical ownership rejects custom wrappers / command chains mentioning claude-statusline-hook.sh
        const hookScript = path.join(QUOTA_DIR, "bin", "claude-statusline-hook.sh");
        for (const customWrapper of [
          "echo custom-prompt",
          `echo pre && '${hookScript}' --port ${hookPort}`,
          `'${hookScript}' --port ${hookPort}; echo post`,
          `my-wrapper '${hookScript}' --port ${hookPort}`,
          "/tmp/other/claude-statusline-hook.sh --port 6771",
        ]) {
          assert.equal(
            isQuotaManagedStatusLine({ type: "command", command: customWrapper }, hookScript),
            false,
            `Must reject non-canonical wrapper: ${customWrapper}`
          );
          fs.writeFileSync(
            claudeSettingsPath,
            JSON.stringify({ statusLine: { type: "command", command: customWrapper } }, null, 2),
            { encoding: "utf8", mode: 0o600 }
          );
          const resCustom = runSetup({ stateDir, skipWeb: true, port: hookPort, homeDir, sysBin, env });
          assert.equal(resCustom.claudeStatusLine.status, "skipped (custom statusLine preserved)");
          assert.equal(
            JSON.parse(fs.readFileSync(claudeSettingsPath, "utf8")).statusLine.command,
            customWrapper
          );
        }

        const runHookAsync = (scriptPath, args, childEnv, inputText, timeoutMs = 10_000) =>
          new Promise((resolve, reject) => {
            const child = spawn("bash", [scriptPath, ...args], {
              env: childEnv,
              stdio: ["pipe", "pipe", "pipe"],
            });
            let stderr = "";
            let settled = false;
            let forceKillTimer = null;
            const timer = setTimeout(() => {
              if (settled) return;
              settled = true;
              try {
                child.kill("SIGTERM");
              } catch { /* best-effort process cleanup */ }
              forceKillTimer = setTimeout(() => {
                try {
                  if (child.exitCode === null) child.kill("SIGKILL");
                } catch { /* best-effort process cleanup */ }
              }, 500);
              reject(new Error(`Hook timed out after ${timeoutMs}ms`));
            }, timeoutMs);
            const cleanupTimers = () => {
              clearTimeout(timer);
              if (forceKillTimer) clearTimeout(forceKillTimer);
            };
            child.stderr.on("data", (c) => {
              stderr += c.toString("utf8");
            });
            child.on("error", (err) => {
              if (settled) return;
              settled = true;
              cleanupTimers();
              reject(err);
            });
            child.on("close", (code) => {
              if (settled) return;
              settled = true;
              cleanupTimers();
              if (code === 0) resolve({ code, stderr });
              else reject(new Error(`Hook exited ${code}: ${stderr}`));
            });
            child.stdin.end(inputText);
          });

        // Pre-transport filtering + proxy/.curlrc immunity + 5 concurrent invocations -> postCount === 1
        const curlHome = path.join(sandbox, "curl-home");
        fs.mkdirSync(curlHome, { recursive: true });
        fs.writeFileSync(path.join(curlHome, ".curlrc"), `proxy = "http://127.0.0.1:${proxyPort}"\n`, "utf8");
        const proxyUrl = `http://127.0.0.1:${proxyPort}`;
        const hookEnvWithProxy = {
          ...env,
          http_proxy: proxyUrl,
          https_proxy: proxyUrl,
          all_proxy: proxyUrl,
          HTTP_PROXY: proxyUrl,
          HTTPS_PROXY: proxyUrl,
          ALL_PROXY: proxyUrl,
          NO_PROXY: "",
          CURL_HOME: curlHome,
        };

        const hookTranscriptCanary = "HOOK_PRE_FILTER_TRANSCRIPT_SECRET";
        const hookEmailCanary = "hook.owner@secret.example";
        const hookTokenCanary = "sk-ant-hook-token-999";
        const sampleInput = JSON.stringify({
          session_id: "sess-hook-9",
          cwd: "/workspace/secret-project",
          email: hookEmailCanary,
          token: hookTokenCanary,
          transcript: hookTranscriptCanary,
          messages: [{ role: "user", content: hookTranscriptCanary }],
          plan_tier: "max_5x",
          rate_limits: {
            five_hour: { used_percentage: 19, resets_at: "2026-12-06T07:00:00Z" },
            seven_day: { used_percentage: 12, resets_at: "2026-12-11T00:00:00Z" },
          },
        });

        await Promise.all(
          Array.from({ length: 6 }, () =>
            runHookAsync(hookScript, ["--port", String(hookPort)], hookEnvWithProxy, sampleInput)
          )
        );
        assert.equal(postCount, 1, "Atomic flock throttle must emit exactly 1 post across concurrent runs");
        assert.equal(proxyHits, 0, "Hook must bypass proxies and .curlrc cleanly");
        assert.ok(fs.existsSync(path.join(stateDir, CLAUDE_STATUSLINE_FILENAME)));

        // Raw HTTP body sent over loopback must ALREADY have non-rate-limit fields stripped pre-transport
        assert.equal(receivedBodies.length, 1);
        for (const forbidden of [hookTranscriptCanary, hookEmailCanary, hookTokenCanary, "sess-hook-9", "/workspace/secret-project"]) {
          assert.equal(receivedBodies[0].includes(forbidden), false, `Raw hook body leaked '${forbidden}'`);
        }

        // Immediate follow-up throttled
        await runHookAsync(hookScript, ["--port", String(hookPort)], hookEnvWithProxy, sampleInput);
        assert.equal(postCount, 1);

        // Failed stamp write (directory blocking stampPath AND chmod 0500 read-only stateDir) -> postCount unchanged & exit 0
        const stampPath = path.join(stateDir, "claude-statusline.last_post");
        fs.unlinkSync(stampPath);
        fs.mkdirSync(stampPath);
        await runHookAsync(hookScript, ["--port", String(hookPort)], env, sampleInput);
        assert.equal(postCount, 1, "Failed stamp write (dir at stampPath) must abort without posting");
        fs.rmdirSync(stampPath);

        fs.chmodSync(stateDir, 0o500);
        try {
          await runHookAsync(hookScript, ["--port", String(hookPort)], env, sampleInput);
        } finally {
          fs.chmodSync(stateDir, 0o700);
        }
        assert.equal(postCount, 1, "Failed stamp write (read-only 0500 stateDir) must abort without posting");

        // Unreachable dynamic ephemeral port writes 0600 stamp and exits 0 cleanly without stalling
        const closedProbe = net.createServer();
        await new Promise((r) => closedProbe.listen(0, "127.0.0.1", r));
        const unreachablePort = closedProbe.address().port;
        await new Promise((r) => closedProbe.close(r));
        const tStart = Date.now();
        await runHookAsync(hookScript, ["--port", String(unreachablePort)], env, sampleInput);
        assert.ok(Date.now() - tStart < 2500, "Unreachable server hook must exit fast");
        assert.equal(postCount, 1);
        assert.equal(fs.statSync(stampPath).mode & 0o777, 0o600);
        fs.unlinkSync(stampPath);

        // `windows` allowlist key passes pre-transport filtering while stripping secrets/transcript
        const windowsInput = JSON.stringify({
          transcript: hookTranscriptCanary,
          email: hookEmailCanary,
          token: hookTokenCanary,
          windows: {
            "5h": { used_percentage: 25, resets_at: "2026-12-06T08:00:00Z" },
          },
        });
        await runHookAsync(hookScript, ["--port", String(hookPort)], env, windowsInput);
        assert.equal(postCount, 2, "windows payload must pass hook pre-filter and ingest");
        assert.equal(receivedBodies[1].includes(hookTranscriptCanary), false);
        assert.equal(receivedBodies[1].includes(hookEmailCanary), false);
        assert.equal(receivedBodies[1].includes(hookTokenCanary), false);
        assert.ok(receivedBodies[1].includes('"windows"'));
        assert.equal(readClaudeStatusLineCache(stateDir).record.five_hour.rem_pct, 75);
        fs.unlinkSync(stampPath);

        // Millisecond-precision 15000ms throttle: 14900ms & legacy 10-digit sec stay throttled, >=15000ms posts ms stamp
        fs.writeFileSync(stampPath, `${Date.now() - 14900}\n`, { encoding: "utf8", mode: 0o600 });
        await runHookAsync(hookScript, ["--port", String(hookPort)], env, sampleInput);
        assert.equal(postCount, 2, "14900ms elapsed must remain throttled");

        fs.writeFileSync(stampPath, `${Math.floor(Date.now() / 1000) - 5}\n`, { encoding: "utf8", mode: 0o600 });
        await runHookAsync(hookScript, ["--port", String(hookPort)], env, sampleInput);
        assert.equal(postCount, 2, "Legacy 10-digit seconds stamp (<15s ago) must stay throttled");

        fs.writeFileSync(stampPath, `${Date.now() - 15050}\n`, { encoding: "utf8", mode: 0o600 });
        await runHookAsync(hookScript, ["--port", String(hookPort)], env, sampleInput);
        assert.equal(postCount, 3, ">=15000ms elapsed must post immediately");
        const writtenStampVal = Number(fs.readFileSync(stampPath, "utf8").trim());
        assert.ok(writtenStampVal >= 1e12, `Expected epoch millisecond stamp >= 1e12, got ${writtenStampVal}`);
        fs.unlinkSync(stampPath);

        // Symlinked last_post stamp file exits 0 without writing target
        const outsideStamp = path.join(sandbox, "outside-stamp");
        fs.symlinkSync(outsideStamp, stampPath);
        await runHookAsync(hookScript, ["--port", String(hookPort)], env, sampleInput);
        assert.equal(fs.existsSync(outsideStamp), false);
        assert.equal(postCount, 3);
        fs.unlinkSync(stampPath);

        // Symlinked settings.json fails closed
        fs.unlinkSync(claudeSettingsPath);
        fs.symlinkSync(path.join(sandbox, "outside.json"), claudeSettingsPath);
        assert.throws(
          () => runSetup({ stateDir, skipWeb: true, port: hookPort, homeDir, sysBin, env }),
          /symlinked/i
        );
        fs.unlinkSync(claudeSettingsPath);

        // Absent .claude directory and absent claude binary skips cleanly
        fs.rmSync(path.join(homeDir, ".claude"), { recursive: true, force: true });
        const noClaudeRes = runSetup({
          stateDir,
          skipWeb: true,
          port: hookPort,
          homeDir,
          sysBin,
          env,
        });
        assert.equal(noClaudeRes.claudeStatusLine.status, "skipped (claude not found)");

        // Hook attaches Authorization: Bearer from QUOTA_HTTP_TOKEN in env (never argv) and ignores malformed tokens
        const hookAuthSecret = "hook_bearer_secret_token_2026";
        await runHookAsync(
          hookScript,
          ["--port", String(hookPort)],
          { ...env, QUOTA_HTTP_TOKEN: hookAuthSecret },
          sampleInput
        );
        assert.equal(postCount, 4);
        assert.equal(receivedAuthHeaders[3], `Bearer ${hookAuthSecret}`);
        assert.equal(
          fs.readFileSync(path.join(stateDir, CLAUDE_STATUSLINE_FILENAME), "utf8").includes(hookAuthSecret),
          false,
          "StatusLine cache must never store QUOTA_HTTP_TOKEN"
        );
        fs.unlinkSync(stampPath);

        await runHookAsync(
          hookScript,
          ["--port", String(hookPort)],
          { ...env, QUOTA_HTTP_TOKEN: "bad token\nwith-newline" },
          sampleInput
        );
        assert.equal(postCount, 5);
        assert.equal(receivedAuthHeaders[4], null);
        fs.unlinkSync(stampPath);
      } finally {
        await new Promise((r) => srv.close(r));
        await new Promise((r) => proxySrv.close(r));
      }
    });

    // 17b. Hermetic proj web lifecycle, non-destructive port-conflict, & relocation conflict safety
    await withSandbox(async ({ homeDir, stateDir, sysBin, env }) => {
      const repoProj = path.resolve(QUOTA_DIR, "..", "proj", "proj");

      const allocPort = async () => {
        const s = net.createServer();
        await new Promise((r) => s.listen(0, "127.0.0.1", r));
        const p = s.address().port;
        await new Promise((r) => s.close(r));
        return p;
      };

      const portA = await allocPort();
      const conflictSrv = net.createServer();
      await new Promise((r) => conflictSrv.listen(0, "127.0.0.1", r));
      const portB = conflictSrv.address().port;

      try {
        const s1 = runSetup({ stateDir, skipWeb: false, port: portA, homeDir, sysBin, env });
        assert.equal(s1.web.status, "started");
        assert.equal(s1.web.port, portA);

        const reg1 = JSON.parse(
          execFileSync(repoProj, ["web", "registered", "--json"], { env, encoding: "utf8" })
        );
        const quotaReg = reg1.find((e) => e.name === "quota-mcp");
        assert.match(
          quotaReg.command,
          new RegExp(
            `--port ${portA} --host 127\\.0\\.0\\.1 --state-dir ${fs
              .realpathSync(stateDir)
              .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`
          )
        );

        const health = await fetch(`http://127.0.0.1:${portA}/health`).then((r) => r.json());
        assert.equal(health.ok, true);
        assert.equal(health.service, "quota-mcp");

        const st = JSON.parse(
          execFileSync(repoProj, ["web", "status", "quota-mcp", "--json"], {
            env,
            encoding: "utf8",
          })
        );
        assert.equal(st.status, "running");
        const firstPid = Number(st.pid);
        assert.ok(firstPid > 1);

        // Moving running quota-mcp from Port A -> occupied Port B must fail with port-conflict
        // AND keep Port A registration and running PID alive!
        assert.throws(
          () => runSetup({ stateDir, skipWeb: false, port: portB, homeDir, sysBin, env }),
          /port-conflict/i
        );
        assert.equal(conflictSrv.listening, true, "Must never kill unrelated listener on Port B");
        const stAfterConflict = JSON.parse(
          execFileSync(repoProj, ["web", "status", "quota-mcp", "--json"], {
            env,
            encoding: "utf8",
          })
        );
        assert.equal(stAfterConflict.status, "running", "Healthy Port A service must stay running");
        assert.equal(Number(stAfterConflict.port), portA);
        assert.equal(Number(stAfterConflict.pid), firstPid);
        const healthAfter = await fetch(`http://127.0.0.1:${portA}/health`).then((r) => r.json());
        assert.equal(healthAfter.ok, true);

        const s2 = runSetup({ stateDir, skipWeb: false, port: portA, homeDir, sysBin, env });
        assert.equal(s2.web.status, "running");
        assert.equal(s2.web.port, portA);
      } finally {
        await new Promise((r) => conflictSrv.close(r));
        try {
          execFileSync(repoProj, ["web", "rm", "quota-mcp", "--yes"], {
            env,
            stdio: "ignore",
          });
        } catch {
          // Best-effort cleanup of test daemon.
        }
      }
    });
  });

  // 18. Phase 3 v8.4 EduView HTML/CSS/JS invariants & safe serialization
  await runTest("ui: v8.4 EduView HTML/CSS/JS invariants, official 7-provider SVGs, and XSS escaping", async () => {
    await withSandbox(async ({ sandbox }) => {
      const xssCanary = "</script><img src=x onerror=alert(1)>";
      const html = renderDashboardHtml({
        service: "quota-mcp",
        version: QUOTA_VERSION,
        active_size: "M",
        active_role: "coding",
        pools: [
          {
            provider: "antigravity",
            pool_id: "antigravity:gemini",
            pool_label: xssCanary,
            source_tier: "tier1_native",
            precision: "exact",
            w5: { rem_pct: 100, reset_at_ms: null, window_mins: 300, inactive: 1 },
            w7: { rem_pct: 82, reset_at_ms: Date.now() + 86400_000, window_mins: 10080, inactive: 0 },
            raw_status: "ok",
          },
        ],
        calibrations: {},
        ledger_summary: { runs: 2, completed_runs: 2, telemetry_rows: 5 },
      });

      assert.ok(Buffer.byteLength(html, "utf8") < 512 * 1024, "HTML must be under 512 KB");
      assert.equal(html.includes(xssCanary), false, "Inline JSON must escape </script>");
      assert.equal(serializeSafeJson({ x: "<>&" }).includes("<"), false);

      // Strict negative invariants
      assert.equal(html.includes(":root"), false, "Must never declare :root");
      assert.equal(html.includes("100vh"), false, "Must never use 100vh");
      assert.equal(html.includes("monospace"), false, "Must never use monospace");
      assert.equal(html.includes(".ev-stage"), false, "Must never include .ev-stage");
      assert.equal(
        /#(?:7c3aed|6d28d9|8b5cf6|a855f7|9333ea|581c87|4c1d95|c084fc|d8b4fe|e9d5ff|f3e8ff)\b/i.test(html),
        false,
        "Must never include purple backdrop hex codes"
      );
      assert.equal(/https?:\/\//i.test(html), false, "Must make zero external URL/CDN references");
      assert.equal(/\bxmlns\b/i.test(html), false, "Must embed zero xmlns HTTP URLs");
      assert.equal(/\p{Extended_Pictographic}/u.test(html), false, "Zero Unicode emojis");
      assert.equal(/[\u2190-\u21FF]/u.test(html), false, "Zero Unicode arrows");
      assert.equal(/[\u2600-\u27BF\u2300-\u23FF]/u.test(html), false, "Zero Unicode dingbats/misc symbols");

      // Positive invariants (v8.4 EduView 1:1 parity + official 7-provider SVGs)
      for (const token of [
        "ORCA DEVCONTAINER",
        "flex-wrap: nowrap",
        "id=\"ev-tier-pill-btn\"",
        "id=\"ev-tier-popover\"",
        ".ev-tier-popover",
        "id=\"ev-hero-card\"",
        "id=\"ev-hero-title\"",
        "id=\"ev-hero-desc\"",
        "id=\"ev-verdict-card\"",
        "class=\"ev-dark-card\"",
        "class=\"ev-rating-pill\"",
        "id=\"ev-rat-title\"",
        "id=\"ev-rat-sub\"",
        "防浪费配额焦点",
        "Burn Priority Focus",
        "优先消化。",
        "Burn early.",
        "#ff6b35",
        "#c86382",
        "#6366f1",
        "#4f8ff7",
        "#38bdf8",
        "min-height: var(--cap-sz)",
        "aspect-ratio: 1 / 1",
        "border-radius: 50%",
        ".ev-violet-art",
        "5px 6px 0 #343642",
        ".ev-kpi-ear",
        ".ev-role-pill",
        "#31333D",
        "#DE7A31",
        "#FDB67E",
        ".ev-orange-big",
        "repeat(6, minmax(0, 1fr))",
        "#8E542B",
        "#543118",
        "#EAEBED",
        ".ev-list-item",
        ".ev-cal-tile",
        ".ev-curtain",
        ".ev-step-cap",
        ".ev-shield-banner",
        ".ev-poster.sand",
        "#F4E1C8",
        ".ev-poster.sky",
        "#3B95EC",
        "#ev-g-gem-0",
        "M9.205 8.658",
        "#1783FF",
        "M21.846 0a1.923",
        "M7.998 15.035",
        "M23.748 4.482",
        "M4.709 15.955",
        "M16.778 1.844",
        "\"kimi:default\"",
      ]) {
        assert.ok(html.includes(token), `Missing expected UI token: ${token}`);
      }

      // Retired v8.3 wrappers must stay absent in v8.4
      assert.equal(html.includes(".ev-priority-card"), false, "Un-nested v8.4 rows must not use .ev-priority-card");
      assert.equal(html.includes(".ev-reset-card-wrap"), false, "Un-boxed v8.4 reset heading must not use .ev-reset-card-wrap");
      assert.equal(html.includes(".ev-cap-logo"), false, "Orange v8.4 card must not add white .ev-cap-logo boxes");
      assert.match(html, /\.ev-shield-banner\s*\{[^}]*background:\s*#7C82EB/i);

      // v8.3 Hero Card persistent inner DOM, single-line h2, and 3-line height lock
      assert.match(
        html,
        /<div id="ev-hero-card" class="ev-violet-card">\s*<div>\s*<h2 id="ev-hero-title">[^<]*<\/h2>\s*<p id="ev-hero-desc">/
      );
      const violetH2Css = html.match(/\.ev-violet-card h2\s*\{[^}]+\}/)?.[0] || "";
      assert.ok(violetH2Css.includes("white-space: nowrap"), ".ev-violet-card h2 must enforce white-space: nowrap");
      assert.ok(violetH2Css.includes("max-width: 100%"), ".ev-violet-card h2 must enforce max-width: 100%");
      assert.ok(violetH2Css.includes("text-overflow: ellipsis"), ".ev-violet-card h2 must enforce ellipsis");

      const violetPCss = html.match(/\.ev-violet-card p\s*\{[^}]+\}/)?.[0] || "";
      assert.ok(violetPCss.includes("min-height: calc(12px * 1.45 * 3)"));
      assert.ok(violetPCss.includes("max-height: calc(12px * 1.45 * 3)"));
      assert.ok(violetPCss.includes("max-width: calc(100% - 76px)"));

      assert.match(
        html,
        /@media\s*\(max-width:\s*440px\)\s*\{[\s\S]*?\.ev-violet-card\s*\{[^}]*min-height:\s*152px/
      );
      assert.match(
        html,
        /@media\s*\(max-width:\s*440px\)\s*\{[\s\S]*?\.ev-violet-card h2\s*\{[^}]*font-size:\s*16\.5px/
      );
      assert.match(
        html,
        /@media\s*\(max-width:\s*440px\)\s*\{[\s\S]*?\.ev-violet-card p\s*\{[^}]*max-height:\s*calc\(11\.5px \* 1\.45 \* 3\)/
      );

      // v8.3 Sibling Card Heading & Height-Lock CSS invariants
      const darkTitleCss = html.match(/\.ev-dark-title\s*\{[^}]+\}/)?.[0] || "";
      assert.ok(darkTitleCss.includes("white-space: nowrap"));
      assert.ok(darkTitleCss.includes("max-width: 100%"));
      const darkDescCss = html.match(/\.ev-dark-desc\s*\{[^}]+\}/)?.[0] || "";
      assert.ok(darkDescCss.includes("min-height: calc(12px * 1.5 * 2)"));
      assert.ok(darkDescCss.includes("max-width: 86%"));
      assert.match(html, /\.ev-kpi-lbl\s*\{[^}]*white-space:\s*nowrap/);
      assert.match(html, /\.ev-island-hd h2\s*\{[^}]*white-space:\s*nowrap/);
      assert.match(html, /\.ev-r-title h3\s*\{[^}]*white-space:\s*nowrap/);
      assert.match(html, /\.ev-r-sub\s*\{[^}]*min-width:\s*0/);
      assert.match(html, /\.ev-perf-hd h4\s*\{[^}]*white-space:\s*nowrap/);
      assert.match(html, /\.ev-shield-banner strong[\s\S]*?white-space:\s*nowrap/);
      assert.match(html, /\.ev-poster strong\s*\{[^}]*white-space:\s*nowrap/);
      const postersHtml = html.match(/id="ev-posters"[\s\S]*?<\/div>/)?.[0] || "";
      const postersJsSnippet = html.match(/ev-poster sand[\s\S]{0,600}ev-ledger-meta/)?.[0] || "";
      assert.equal(/<br\s*\/?>/i.test(postersHtml + postersJsSnippet), false, ".ev-poster must not contain <br>");

      // Role grid responsiveness (2x2 desktop, 1x4 <=960px, 2x2 <=540px)
      assert.match(html, /\.ev-role-row\s*\{[^}]*repeat\(2,\s*minmax\(0,\s*1fr\)\)/);
      assert.match(html, /@media\s*\(max-width:\s*960px\)\s*\{[\s\S]*?\.ev-role-row\s*\{[^}]*repeat\(4,\s*minmax\(0,\s*1fr\)\)/);
      assert.match(html, /@media\s*\(max-width:\s*540px\)\s*\{[\s\S]*?\.ev-role-row\s*\{[^}]*repeat\(2,\s*minmax\(0,\s*1fr\)\)/);

      // Zero non-square 26px oval cap bug
      const capHeadCss = html.match(/\.ev-cap-head\s*\{[^}]+\}/)?.[0] || "";
      assert.ok(capHeadCss.includes("aspect-ratio: 1 / 1"));
      assert.equal(/height:\s*26px/.test(capHeadCss), false);

      // Mobile <=400px keeps 30x30 action buttons and v8.4 curtain card footer updates .ev-pf-val (not .ev-pf-dot)
      const mobile400Block = html.match(/@media\s*\(max-width:\s*400px\)\s*\{[\s\S]*?\n\}/)?.[0] || "";
      assert.match(mobile400Block, /\.ev-act-btn\s*\{\s*width:\s*30px;\s*height:\s*30px;\s*\}/);
      assert.equal(/\.ev-act-btn\s*\{[^}]*28px/.test(mobile400Block), false);
      assert.match(html, /\.ev-perf-card\s*\{[^}]*padding:\s*15px/);
      assert.match(html, /\.ev-perf-bars\s*\{[^}]*height:\s*84px/);
      assert.ok(html.includes('footItem.querySelector(".ev-pf-val").textContent'));
      assert.equal(html.includes('footItem.querySelector("span").textContent'), false);

      // Persistent DOM reconciliation (never wipe innerHTML of #ev-hero-card / #ev-cap-grid / #ev-perf-bars / #ev-cal-grid)
      assert.equal(/ev-hero-card[\s\S]{0,60}innerHTML\s*=/.test(html), false);
      assert.equal(/capGrid\.innerHTML\s*=/.test(html), false);
      assert.equal(/(?:perfGrid|perfBars)\.innerHTML\s*=/.test(html), false);
      assert.equal(/calGrid\.innerHTML\s*=/.test(html), false);

      // Extract client <script> and validate syntax with `node --check`
      const scripts = [...html.matchAll(/<script(?:\s+[^>]*)?>([\s\S]*?)<\/script>/gi)];
      const jsScripts = scripts.filter((m) => !/type="application\/json"/i.test(m[0]));
      assert.equal(jsScripts.length, 1);
      const jsCheckPath = path.join(sandbox, "dashboard-client.js");
      fs.writeFileSync(jsCheckPath, jsScripts[0][1], "utf8");
      execFileSync(process.execPath, ["--check", jsCheckPath], { encoding: "utf8" });

      // SIGN OUT button hidden when authEnabled is false, shown only when authEnabled is true (never leaks token)
      assert.equal(html.includes('id="ev-signout-btn"'), false);
      assert.equal(html.includes('class="ev-signout-btn"'), false);

      const canaryDashboardToken = "dashboard_secret_canary_never_embed_2026";
      const authedDashboardHtml = renderDashboardHtml(
        {
          service: "quota-mcp",
          version: QUOTA_VERSION,
          active_size: "M",
          active_role: "coding",
          token: canaryDashboardToken,
          authToken: canaryDashboardToken,
          pools: [],
          calibrations: {},
          ledger_summary: { runs: 0, completed_runs: 0, telemetry_rows: 0 },
        },
        { authEnabled: true }
      );
      assert.ok(authedDashboardHtml.includes('id="ev-signout-btn"'));
      assert.ok(authedDashboardHtml.includes("SIGN OUT"));
      assert.ok(authedDashboardHtml.includes("/auth/logout"));
      assert.ok(authedDashboardHtml.includes("r.status === 401"));
      assert.ok(authedDashboardHtml.includes("Your session may still be active; retry sign out."));
      assert.ok(authedDashboardHtml.includes("appState.signOutError = { status: code }"));
      assert.ok(authedDashboardHtml.includes("signOutBtnEl.disabled = false"));
      assert.match(
        authedDashboardHtml,
        /fetch\("\/auth\/logout"[\s\S]*?if\s*\(!r\.ok\)[\s\S]*?window\.location\.assign\("\/"\)/
      );
      assert.equal(
        /fetch\("\/auth\/logout"[\s\S]{0,400}\.finally\(/.test(authedDashboardHtml),
        false,
        "Logout must not blindly reload on .finally when /auth/logout fails"
      );
      assert.equal(authedDashboardHtml.includes(canaryDashboardToken), false);
      assert.equal(authedDashboardHtml.includes(":root"), false);
      assert.equal(authedDashboardHtml.includes("100vh"), false);
      assert.equal(authedDashboardHtml.includes("monospace"), false);
      assert.equal(authedDashboardHtml.includes(".ev-stage"), false);
      assert.equal(/https?:\/\//i.test(authedDashboardHtml), false);
      assert.equal(/\p{Extended_Pictographic}/u.test(authedDashboardHtml), false);
      assert.equal(/[\u2190-\u21FF]/u.test(authedDashboardHtml), false);
      assert.equal(/[\u2600-\u27BF\u2300-\u23FF]/u.test(authedDashboardHtml), false);
      const authedScripts = [
        ...authedDashboardHtml.matchAll(/<script(?:\s+[^>]*)?>([\s\S]*?)<\/script>/gi),
      ].filter((m) => !/type="application\/json"/i.test(m[0]));
      assert.equal(authedScripts.length, 1);
      const authedJsPath = path.join(sandbox, "dashboard-authed-client.js");
      fs.writeFileSync(authedJsPath, authedScripts[0][1], "utf8");
      execFileSync(process.execPath, ["--check", authedJsPath], { encoding: "utf8" });

      // Token Sign-In page invariants, XSS escaping, and client script syntax
      const loginXssCanary = "</script><img src=x onerror=alert(1)>";
      const loginHtml = renderLoginHtml({ error: loginXssCanary });
      assert.ok(Buffer.byteLength(loginHtml, "utf8") < 128 * 1024);
      assert.equal(loginHtml.includes(loginXssCanary), false);
      assert.ok(loginHtml.includes("&lt;/script&gt;&lt;img src=x onerror=alert(1)&gt;"));
      assert.ok(loginHtml.includes('type="password"'));
      assert.ok(loginHtml.includes('minlength="16"'));
      assert.ok(loginHtml.includes('autocomplete="current-password"'));
      assert.ok(loginHtml.includes('action="/auth/login"'));
      assert.ok(loginHtml.includes("Token Sign-In"));
      assert.equal(loginHtml.includes(":root"), false);
      assert.equal(loginHtml.includes("100vh"), false);
      assert.equal(loginHtml.includes("monospace"), false);
      assert.equal(loginHtml.includes(".ev-stage"), false);
      assert.equal(
        /#(?:7c3aed|6d28d9|8b5cf6|a855f7|9333ea|581c87|4c1d95|c084fc|d8b4fe|e9d5ff|f3e8ff)\b/i.test(
          loginHtml
        ),
        false
      );
      assert.equal(/https?:\/\//i.test(loginHtml), false);
      assert.equal(/\p{Extended_Pictographic}/u.test(loginHtml), false);
      assert.equal(/[\u2190-\u21FF]/u.test(loginHtml), false);
      assert.equal(/[\u2600-\u27BF\u2300-\u23FF]/u.test(loginHtml), false);
      const loginScripts = [
        ...loginHtml.matchAll(/<script(?:\s+[^>]*)?>([\s\S]*?)<\/script>/gi),
      ].filter((m) => !/type="application\/json"/i.test(m[0]));
      assert.equal(loginScripts.length, 1);
      const loginJsPath = path.join(sandbox, "login-client.js");
      fs.writeFileSync(loginJsPath, loginScripts[0][1], "utf8");
      execFileSync(process.execPath, ["--check", loginJsPath], { encoding: "utf8" });
    });
  });

  // 19. Tailscale Token Sign-In gate, fail-closed loopback QUOTA_ALLOWED_HOSTS, rate limiting, & hardened endpoints
  await runTest("http: fail-closed loopback allowed hosts, browser Token Sign-In/logout, deterministic 429, and hardened /mcp & /statusline/claude", async () => {
    const tailnetHost = "example-node.tailnet.ts.net";
    const sendRawHttp = (portNum, { method = "GET", path: reqPath = "/", headers = {}, body = null } = {}) =>
      new Promise((resolve, reject) => {
        const req = http.request(
          {
            host: "127.0.0.1",
            port: portNum,
            path: reqPath,
            method,
            headers,
          },
          (res) => {
            const chunks = [];
            res.on("data", (c) => chunks.push(c));
            res.on("end", () =>
              resolve({
                status: res.statusCode,
                headers: res.headers,
                body: Buffer.concat(chunks).toString("utf8"),
              })
            );
          }
        );
        req.on("error", reject);
        if (body !== null) req.write(body);
        req.end();
      });

    // 19a. Direct unit checks for isAllowedHostHeader fail-closed loopback behavior
    assert.equal(
      isAllowedHostHeader(
        { headers: { host: "127.0.0.1:6771" } },
        { bindHost: "127.0.0.1", boundPort: 6771, allowedHosts: [tailnetHost], authEnabled: false }
      ),
      true
    );
    assert.equal(
      isAllowedHostHeader(
        { headers: { host: `${tailnetHost}:6771` } },
        { bindHost: "127.0.0.1", boundPort: 6771, allowedHosts: [tailnetHost], authEnabled: false }
      ),
      false,
      "Loopback bind without auth MUST reject QUOTA_ALLOWED_HOSTS"
    );
    assert.equal(
      isAllowedHostHeader(
        { headers: { host: `${tailnetHost}:6771` } },
        { bindHost: "127.0.0.1", boundPort: 6771, allowedHosts: [tailnetHost], authEnabled: true }
      ),
      true
    );
    assert.equal(
      isAllowedHostHeader(
        { headers: { host: `${tailnetHost}:9999` } },
        { bindHost: "127.0.0.1", boundPort: 6771, allowedHosts: [tailnetHost], authEnabled: true }
      ),
      false
    );
    assert.equal(
      isAllowedHostHeader(
        { headers: { host: tailnetHost } },
        { bindHost: "127.0.0.1", boundPort: 6771, allowedHosts: [tailnetHost], authEnabled: true }
      ),
      false
    );
    assert.equal(
      isAllowedHostHeader(
        { headers: { host: "other-node.tailnet.ts.net:6771" } },
        { bindHost: "127.0.0.1", boundPort: 6771, allowedHosts: [tailnetHost], authEnabled: true }
      ),
      false
    );

    // 19b. Loopback server WITHOUT auth token fails closed on QUOTA_ALLOWED_HOSTS and returns 404 for /auth/login & /auth/logout
    await withSandbox(async ({ stateDir, env }) => {
      const noAuthEnv = { ...env, QUOTA_ALLOWED_HOSTS: tailnetHost };
      const { port, close } = await runHttpServer({
        stateDir,
        port: 0,
        host: "127.0.0.1",
        env: noAuthEnv,
        installSignalHandlers: false,
      });
      try {
        const deniedHostRes = await sendRawHttp(port, {
          path: "/",
          headers: { Host: `${tailnetHost}:${port}`, Accept: "text/html" },
        });
        assert.equal(deniedHostRes.status, 403);

        const deniedHealth = await sendRawHttp(port, {
          path: "/health",
          headers: { Host: `${tailnetHost}:${port}` },
        });
        assert.equal(deniedHealth.status, 403);

        const okLoopback = await sendRawHttp(port, {
          path: "/",
          headers: { Host: `127.0.0.1:${port}`, Accept: "text/html" },
        });
        assert.equal(okLoopback.status, 200);
        assert.equal(okLoopback.body.includes('id="ev-signout-btn"'), false);
        assert.equal(okLoopback.body.includes('class="ev-signout-btn"'), false);

        // Auth-disabled: ?token=... unconditionally rejected (401), and quota_session cookies rejected on /mcp & /statusline/claude
        const noAuthTokenQueryRoot = await sendRawHttp(port, {
          path: "/?token=leaked_query_canary_no_auth",
          headers: { Host: `127.0.0.1:${port}`, Accept: "text/html" },
        });
        assert.equal(noAuthTokenQueryRoot.status, 401);
        assert.equal(noAuthTokenQueryRoot.headers["cache-control"], "no-store");
        assert.equal(noAuthTokenQueryRoot.headers["set-cookie"], undefined);
        assert.equal(noAuthTokenQueryRoot.body.includes("leaked_query_canary_no_auth"), false);
        assert.deepEqual(JSON.parse(noAuthTokenQueryRoot.body), {
          error: "Query parameter tokens are not allowed",
        });

        const noAuthTokenQueryState = await sendRawHttp(port, {
          path: "/api/state?TOKEN=leaked_query_canary_no_auth",
          headers: { Host: `127.0.0.1:${port}`, Accept: "application/json" },
        });
        assert.equal(noAuthTokenQueryState.status, 401);
        assert.equal(noAuthTokenQueryState.headers["cache-control"], "no-store");
        assert.equal(noAuthTokenQueryState.headers["set-cookie"], undefined);
        assert.equal(noAuthTokenQueryState.body.includes("leaked_query_canary_no_auth"), false);

        for (const mcpMethod of ["POST", "DELETE"]) {
          const noAuthCookieMcp = await sendRawHttp(port, {
            method: mcpMethod,
            path: "/mcp",
            headers: {
              Host: `127.0.0.1:${port}`,
              Cookie: "quota_session=spoofed_cookie_value_12345678901234567890",
              ...(mcpMethod === "POST" ? { "Content-Type": "application/json" } : {}),
            },
            body:
              mcpMethod === "POST"
                ? JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })
                : null,
          });
          assert.equal(noAuthCookieMcp.status, 401);
        }

        const noAuthCookieSl = await sendRawHttp(port, {
          method: "POST",
          path: "/statusline/claude",
          headers: {
            Host: `127.0.0.1:${port}`,
            Cookie: "quota_session=spoofed_cookie_value_12345678901234567890",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            rate_limits: { five_hour: { used_percentage: 10, resets_at: "2026-12-30T00:00:00Z" } },
          }),
        });
        assert.equal(noAuthCookieSl.status, 401);

        // Cookie-free local loopback POST /statusline/claude still succeeds (200) when auth is disabled
        const noAuthLoopbackSl = await sendRawHttp(port, {
          method: "POST",
          path: "/statusline/claude",
          headers: {
            Host: `127.0.0.1:${port}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            rate_limits: { five_hour: { used_percentage: 10, resets_at: "2026-12-30T00:00:00Z" } },
          }),
        });
        assert.equal(noAuthLoopbackSl.status, 200);

        for (const authPath of ["/auth/login", "/auth/logout"]) {
          assert.equal(
            (await sendRawHttp(port, { method: "GET", path: authPath, headers: { Host: `127.0.0.1:${port}` } })).status,
            404
          );
          assert.equal(
            (
              await sendRawHttp(port, {
                method: "POST",
                path: authPath,
                headers: { Host: `127.0.0.1:${port}`, "Content-Type": "application/json" },
                body: "{}",
              })
            ).status,
            404
          );
        }
      } finally {
        await close();
      }
    });

    // 19c. Loopback server WITH auth token + QUOTA_ALLOWED_HOSTS + deterministic clock
    await withSandbox(async ({ stateDir, env }) => {
      const secretToken = "tailnet_gate_secret_token_2026";
      const T0 = Date.parse("2026-12-06T14:00:00Z");
      let clockMs = T0;
      const authEnv = {
        ...env,
        QUOTA_HTTP_TOKEN: secretToken,
        QUOTA_ALLOWED_HOSTS: tailnetHost,
      };
      const { port, close } = await runHttpServer({
        stateDir,
        port: 0,
        host: "127.0.0.1",
        env: authEnv,
        now: () => clockMs,
        installSignalHandlers: false,
      });
      const tailnetHostPort = `${tailnetHost}:${port}`;
      const tailnetOrigin = `http://${tailnetHostPort}`;
      const tailnetHttpsOrigin = `https://${tailnetHostPort}`;

      try {
        // Allowed Tailnet host works on /health; unlisted host or wrong port -> 403
        assert.equal(
          (await sendRawHttp(port, { path: "/health", headers: { Host: tailnetHostPort } })).status,
          200
        );
        assert.equal(
          (await sendRawHttp(port, { path: "/health", headers: { Host: `unlisted.tailnet.ts.net:${port}` } })).status,
          403
        );
        assert.equal(
          (await sendRawHttp(port, { path: "/health", headers: { Host: `${tailnetHost}:9999` } })).status,
          403
        );
        assert.equal(
          (await sendRawHttp(port, { path: "/health", headers: { Host: tailnetHost } })).status,
          403
        );

        // Unauthenticated GET / content negotiation & ?token=... rejection
        const loginPageRes = await sendRawHttp(port, {
          path: "/",
          headers: {
            Host: tailnetHostPort,
            Accept: "text/html,application/xhtml+xml,*/*;q=0.8",
          },
        });
        assert.equal(loginPageRes.status, 401);
        assert.equal(loginPageRes.headers["www-authenticate"], "Bearer");
        assert.equal(loginPageRes.headers["cache-control"], "no-store");
        assert.equal(loginPageRes.headers["x-content-type-options"], "nosniff");
        assert.equal(loginPageRes.headers["referrer-policy"], "no-referrer");
        assert.equal(loginPageRes.headers["x-frame-options"], "DENY");
        assert.match(loginPageRes.headers["content-type"] || "", /^text\/html/);
        assert.match(loginPageRes.headers["content-security-policy"] || "", /form-action 'self'/);
        assert.ok(loginPageRes.body.includes("Token Sign-In"));
        assert.ok(loginPageRes.body.includes('type="password"'));
        assert.ok(loginPageRes.body.includes('minlength="16"'));
        assert.ok(loginPageRes.body.includes('autocomplete="current-password"'));
        assert.ok(loginPageRes.body.includes('action="/auth/login"'));
        assert.equal(loginPageRes.body.includes(secretToken), false);

        for (const nonHtmlAccept of ["*/*", "application/json", "text/html;q=0"]) {
          const jsonUnauth = await sendRawHttp(port, {
            path: "/",
            headers: { Host: tailnetHostPort, Accept: nonHtmlAccept },
          });
          assert.equal(jsonUnauth.status, 401);
          assert.equal(jsonUnauth.headers["www-authenticate"], "Bearer");
          assert.deepEqual(JSON.parse(jsonUnauth.body), { error: "Unauthorized" });
        }

        for (const qReq of [
          { path: `/?token=${encodeURIComponent(secretToken)}`, accept: "text/html" },
          { path: `/?TOKEN=${encodeURIComponent(secretToken)}`, accept: "text/html" },
          { path: `/?token=${encodeURIComponent(secretToken)}`, accept: "application/json" },
          { path: `/api/state?token=${encodeURIComponent(secretToken)}`, accept: "application/json" },
          {
            path: `/?token=${encodeURIComponent(secretToken)}`,
            accept: "text/html",
            extraHeaders: { Authorization: `Bearer ${secretToken}` },
          },
          {
            path: `/api/state?token=${encodeURIComponent(secretToken)}`,
            accept: "application/json",
            extraHeaders: { Authorization: `Bearer ${secretToken}` },
          },
        ]) {
          const qRes = await sendRawHttp(port, {
            path: qReq.path,
            headers: {
              Host: tailnetHostPort,
              Accept: qReq.accept,
              ...qReq.extraHeaders,
            },
          });
          assert.equal(qRes.status, 401, `Query param token must be rejected on ${qReq.path}`);
          assert.equal(qRes.headers["cache-control"], "no-store");
          assert.equal(qRes.headers["www-authenticate"], "Bearer");
          assert.equal(qRes.headers["set-cookie"], undefined);
          assert.equal(qRes.body.includes(secretToken), false);
          assert.deepEqual(JSON.parse(qRes.body), {
            error: "Query parameter tokens are not allowed",
          });
        }

        // Canonical scheme+host+port Origin checks (including scheme mismatches on plain HTTP & loopback X-Forwarded-Proto: https)
        assert.equal(
          isAllowedOrigin(
            { headers: { host: tailnetHostPort, origin: tailnetHttpsOrigin }, socket: { remoteAddress: "127.0.0.1" } },
            { hostContext: { bindHost: "127.0.0.1", boundPort: port, allowedHosts: [tailnetHost], authEnabled: true } }
          ),
          false,
          "https:// Origin must be rejected on plain HTTP request"
        );
        assert.equal(
          isAllowedOrigin(
            {
              headers: {
                host: tailnetHostPort,
                origin: tailnetOrigin,
                "x-forwarded-proto": "https",
              },
              socket: { remoteAddress: "127.0.0.1" },
            },
            { hostContext: { bindHost: "127.0.0.1", boundPort: port, allowedHosts: [tailnetHost], authEnabled: true } }
          ),
          false,
          "http:// Origin must be rejected when loopback X-Forwarded-Proto is https"
        );
        assert.equal(
          isAllowedOrigin(
            {
              headers: {
                host: tailnetHostPort,
                origin: tailnetHttpsOrigin,
                "x-forwarded-proto": "https",
              },
              socket: { remoteAddress: "127.0.0.1" },
            },
            { hostContext: { bindHost: "127.0.0.1", boundPort: port, allowedHosts: [tailnetHost], authEnabled: true } }
          ),
          true
        );

        for (const schemeEndpoint of [
          { method: "GET", path: "/", headers: { Authorization: `Bearer ${secretToken}` } },
          { method: "GET", path: "/api/state", headers: { Authorization: `Bearer ${secretToken}` } },
          {
            method: "POST",
            path: "/mcp",
            headers: {
              Authorization: `Bearer ${secretToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ jsonrpc: "2.0", id: 91, method: "ping" }),
          },
          {
            method: "POST",
            path: "/auth/login",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ token: secretToken }),
          },
          {
            method: "POST",
            path: "/auth/logout",
            headers: { "Content-Type": "application/json" },
            body: "{}",
          },
        ]) {
          // Plain HTTP with https:// Origin -> 403
          const plainHttpsOrigin = await sendRawHttp(port, {
            method: schemeEndpoint.method,
            path: schemeEndpoint.path,
            headers: {
              Host: tailnetHostPort,
              Origin: tailnetHttpsOrigin,
              ...schemeEndpoint.headers,
            },
            body: schemeEndpoint.body ?? null,
          });
          assert.equal(
            plainHttpsOrigin.status,
            403,
            `Expected 403 for https:// Origin on plain HTTP ${schemeEndpoint.method} ${schemeEndpoint.path}`
          );

          // Loopback X-Forwarded-Proto: https with http:// Origin -> 403
          const xfProtoHttpOrigin = await sendRawHttp(port, {
            method: schemeEndpoint.method,
            path: schemeEndpoint.path,
            headers: {
              Host: tailnetHostPort,
              Origin: tailnetOrigin,
              "X-Forwarded-Proto": "https",
              ...schemeEndpoint.headers,
            },
            body: schemeEndpoint.body ?? null,
          });
          assert.equal(
            xfProtoHttpOrigin.status,
            403,
            `Expected 403 for http:// Origin when X-Forwarded-Proto=https on ${schemeEndpoint.method} ${schemeEndpoint.path}`
          );
        }

        // Explicit absent-Origin CSRF policy on POST /auth/login & POST /auth/logout (Referer & Sec-Fetch-Site)
        for (const authEndpoint of [
          { path: "/auth/login", body: JSON.stringify({ token: secretToken }) },
          { path: "/auth/logout", body: "{}" },
        ]) {
          // Bad Referer scheme/host -> 403
          for (const badReferer of [
            `${tailnetHttpsOrigin}/login`,
            "https://evil.example/login",
            `http://127.0.0.1:${port}/login`,
            "not-a-valid-url",
          ]) {
            const badRefRes = await sendRawHttp(port, {
              method: "POST",
              path: authEndpoint.path,
              headers: {
                Host: tailnetHostPort,
                Referer: badReferer,
                "Content-Type": "application/json",
              },
              body: authEndpoint.body,
            });
            assert.equal(
              badRefRes.status,
              403,
              `Expected 403 for absent Origin + bad Referer '${badReferer}' on ${authEndpoint.path}`
            );
          }

          // Absent Origin + non-same-origin Sec-Fetch-Site -> 403
          for (const badFetchSite of ["cross-site", "same-site", "none", ""]) {
            const badSiteRes = await sendRawHttp(port, {
              method: "POST",
              path: authEndpoint.path,
              headers: {
                Host: tailnetHostPort,
                "Sec-Fetch-Site": badFetchSite,
                "Content-Type": "application/json",
              },
              body: authEndpoint.body,
            });
            assert.equal(
              badSiteRes.status,
              403,
              `Expected 403 for absent Origin + Sec-Fetch-Site='${badFetchSite}' on ${authEndpoint.path}`
            );
          }

          // Absent Origin + matching Referer + Sec-Fetch-Site: same-origin -> 200
          const goodAbsentOriginRes = await sendRawHttp(port, {
            method: "POST",
            path: authEndpoint.path,
            headers: {
              Host: tailnetHostPort,
              Referer: `${tailnetOrigin}/`,
              "Sec-Fetch-Site": "same-origin",
              "Content-Type": "application/json",
            },
            body: authEndpoint.body,
          });
          assert.equal(goodAbsentOriginRes.status, 200);

          // Non-browser CLI/API client omitting Origin, Referer, and Sec-Fetch-Site -> 200
          const cliClientRes = await sendRawHttp(port, {
            method: "POST",
            path: authEndpoint.path,
            headers: {
              Host: tailnetHostPort,
              "Content-Type": "application/json",
            },
            body: authEndpoint.body,
          });
          assert.equal(cliClientRes.status, 200);
        }

        // POST /auth/login method, CSRF, content-type, size limit, and malformed JSON checks
        const loginGetRes = await sendRawHttp(port, {
          method: "GET",
          path: "/auth/login",
          headers: { Host: tailnetHostPort },
        });
        assert.equal(loginGetRes.status, 405);
        assert.equal(loginGetRes.headers.allow, "POST");

        assert.equal(
          (
            await sendRawHttp(port, {
              method: "POST",
              path: "/auth/login",
              headers: {
                Host: tailnetHostPort,
                Origin: "https://evil.example",
                "Content-Type": "application/json",
              },
              body: JSON.stringify({ token: secretToken }),
            })
          ).status,
          403
        );
        assert.equal(
          (
            await sendRawHttp(port, {
              method: "POST",
              path: "/auth/login",
              headers: {
                Host: tailnetHostPort,
                Origin: `http://127.0.0.1:${port}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({ token: secretToken }),
            })
          ).status,
          403
        );
        assert.equal(
          (
            await sendRawHttp(port, {
              method: "POST",
              path: "/auth/login",
              headers: {
                Host: tailnetHostPort,
                Origin: "null",
                "Content-Type": "application/json",
              },
              body: JSON.stringify({ token: secretToken }),
            })
          ).status,
          403
        );
        assert.equal(
          (
            await sendRawHttp(port, {
              method: "POST",
              path: "/auth/login",
              headers: {
                Host: tailnetHostPort,
                Origin: tailnetOrigin,
                "Sec-Fetch-Site": "cross-site",
                "Content-Type": "application/json",
              },
              body: JSON.stringify({ token: secretToken }),
            })
          ).status,
          403
        );
        assert.equal(
          (
            await sendRawHttp(port, {
              method: "POST",
              path: "/auth/login",
              headers: {
                Host: tailnetHostPort,
                Origin: tailnetOrigin,
                "Content-Type": "text/plain",
              },
              body: secretToken,
            })
          ).status,
          415
        );
        assert.equal(
          (
            await sendRawHttp(port, {
              method: "POST",
              path: "/auth/login",
              headers: {
                Host: tailnetHostPort,
                Origin: tailnetOrigin,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({ token: "x".repeat(MAX_AUTH_LOGIN_BODY_BYTES + 128) }),
            })
          ).status,
          413
        );
        const badLoginJson = await sendRawHttp(port, {
          method: "POST",
          path: "/auth/login",
          headers: {
            Host: tailnetHostPort,
            Origin: tailnetOrigin,
            "Content-Type": "application/json",
          },
          body: '{"token":"CANARY_BAD_LOGIN_JSON',
        });
        assert.equal(badLoginJson.status, 400);
        assert.equal(badLoginJson.body.includes("CANARY_BAD_LOGIN_JSON"), false);

        // Valid JSON login on Tailnet host mints HttpOnly SameSite=Strict cookie & unlocks GET / and GET /api/state
        const jsonLoginOk = await sendRawHttp(port, {
          method: "POST",
          path: "/auth/login",
          headers: {
            Host: tailnetHostPort,
            Origin: tailnetOrigin,
            "Sec-Fetch-Site": "same-origin",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ token: secretToken }),
        });
        assert.equal(jsonLoginOk.status, 200);
        assert.deepEqual(JSON.parse(jsonLoginOk.body), { ok: true });
        const loginSetCookie = String(jsonLoginOk.headers["set-cookie"]?.[0] || "");
        assert.match(loginSetCookie, /^quota_session=[A-Za-z0-9_-]{32,128};/);
        assert.match(loginSetCookie, /HttpOnly/i);
        assert.match(loginSetCookie, /SameSite=Strict/i);
        assert.match(loginSetCookie, /Path=\//i);
        assert.equal(loginSetCookie.includes(secretToken), false);
        const sessionCookie = loginSetCookie.split(";")[0];

        const authedDash = await sendRawHttp(port, {
          path: "/",
          headers: { Host: tailnetHostPort, Cookie: sessionCookie, Accept: "text/html" },
        });
        assert.equal(authedDash.status, 200);
        assert.ok(authedDash.body.includes('id="ev-signout-btn"'));
        assert.ok(authedDash.body.includes("SIGN OUT"));
        assert.equal(authedDash.body.includes(secretToken), false);

        const authedState = await sendRawHttp(port, {
          path: "/api/state",
          headers: { Host: tailnetHostPort, Cookie: sessionCookie },
        });
        assert.equal(authedState.status, 200);

        // Session cookie also cannot bypass unconditional ?token=... rejection on GET / or GET /api/state
        for (const cookieQPath of [
          `/?token=${encodeURIComponent(secretToken)}`,
          `/api/state?token=${encodeURIComponent(secretToken)}`,
        ]) {
          const cookieQRes = await sendRawHttp(port, {
            path: cookieQPath,
            headers: { Host: tailnetHostPort, Cookie: sessionCookie, Accept: "text/html" },
          });
          assert.equal(cookieQRes.status, 401);
          assert.equal(cookieQRes.headers["set-cookie"], undefined);
          assert.equal(cookieQRes.body.includes(secretToken), false);
        }

        // Hardened /mcp rejects session cookie (both cookie-only AND cookie+valid Bearer) on loopback & Tailnet hosts
        for (const h of [`127.0.0.1:${port}`, tailnetHostPort]) {
          for (const m of ["POST", "DELETE"]) {
            const cookieMcp = await sendRawHttp(port, {
              method: m,
              path: "/mcp",
              headers: {
                Host: h,
                Cookie: sessionCookie,
                ...(m === "POST" ? { "Content-Type": "application/json" } : {}),
              },
              body: m === "POST" ? JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) : null,
            });
            assert.equal(cookieMcp.status, 401, `/mcp ${m} on ${h} must reject cookie auth`);
            assert.equal(cookieMcp.headers["www-authenticate"], "Bearer");

            const cookiePlusBearerMcp = await sendRawHttp(port, {
              method: m,
              path: "/mcp",
              headers: {
                Host: h,
                Cookie: sessionCookie,
                Authorization: `Bearer ${secretToken}`,
                ...(m === "POST" ? { "Content-Type": "application/json" } : {}),
              },
              body: m === "POST" ? JSON.stringify({ jsonrpc: "2.0", id: 11, method: "ping" }) : null,
            });
            assert.equal(
              cookiePlusBearerMcp.status,
              401,
              `/mcp ${m} on ${h} must reject cookie even alongside valid Bearer`
            );
            assert.equal(cookiePlusBearerMcp.headers["www-authenticate"], "Bearer");
          }
          const bearerMcp = await sendRawHttp(port, {
            method: "POST",
            path: "/mcp",
            headers: {
              Host: h,
              Authorization: `Bearer ${secretToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
          });
          assert.equal(bearerMcp.status, 200);
        }

        // Hardened /statusline/claude rejects quota_session cookie unconditionally (loopback/Tailnet, cookie+Bearer, invalid cookie)
        // while preserving cookie-free local loopback POST /statusline/claude
        const slBody = JSON.stringify({
          rate_limits: { five_hour: { used_percentage: 20, resets_at: "2026-12-30T00:00:00Z" } },
        });
        for (const slHost of [`127.0.0.1:${port}`, tailnetHostPort]) {
          for (const cookieVal of [sessionCookie, "quota_session=invalid"]) {
            const slCookieOnly = await sendRawHttp(port, {
              method: "POST",
              path: "/statusline/claude",
              headers: {
                Host: slHost,
                Cookie: cookieVal,
                "Content-Type": "application/json",
              },
              body: slBody,
            });
            assert.equal(slCookieOnly.status, 401);
            assert.equal(slCookieOnly.headers["www-authenticate"], "Bearer");

            const slCookieWithBearer = await sendRawHttp(port, {
              method: "POST",
              path: "/statusline/claude",
              headers: {
                Host: slHost,
                Cookie: cookieVal,
                Authorization: `Bearer ${secretToken}`,
                "Content-Type": "application/json",
              },
              body: slBody,
            });
            assert.equal(slCookieWithBearer.status, 401);
            assert.equal(slCookieWithBearer.headers["www-authenticate"], "Bearer");
          }
        }

        const slLoopbackClean = await sendRawHttp(port, {
          method: "POST",
          path: "/statusline/claude",
          headers: { Host: `127.0.0.1:${port}`, "Content-Type": "application/json" },
          body: slBody,
        });
        assert.equal(slLoopbackClean.status, 200);

        const slTailnetNoAuth = await sendRawHttp(port, {
          method: "POST",
          path: "/statusline/claude",
          headers: { Host: tailnetHostPort, "Content-Type": "application/json" },
          body: slBody,
        });
        assert.equal(slTailnetNoAuth.status, 401);
        assert.equal(slTailnetNoAuth.headers["www-authenticate"], "Bearer");

        const slTailnetBearer = await sendRawHttp(port, {
          method: "POST",
          path: "/statusline/claude",
          headers: {
            Host: tailnetHostPort,
            Authorization: `Bearer ${secretToken}`,
            "Content-Type": "application/json",
          },
          body: slBody,
        });
        assert.equal(slTailnetBearer.status, 200);

        // POST /auth/logout checks, session invalidation, and form 303 + Secure handling
        const logoutGet = await sendRawHttp(port, {
          method: "GET",
          path: "/auth/logout",
          headers: { Host: tailnetHostPort },
        });
        assert.equal(logoutGet.status, 405);
        assert.equal(logoutGet.headers.allow, "POST");

        assert.equal(
          (
            await sendRawHttp(port, {
              method: "POST",
              path: "/auth/logout",
              headers: { Host: tailnetHostPort, Origin: "https://evil.example" },
            })
          ).status,
          403
        );
        assert.equal(
          (
            await sendRawHttp(port, {
              method: "POST",
              path: "/auth/logout",
              headers: {
                Host: tailnetHostPort,
                Origin: tailnetOrigin,
                "Sec-Fetch-Site": "cross-site",
              },
            })
          ).status,
          403
        );

        const logoutJson = await sendRawHttp(port, {
          method: "POST",
          path: "/auth/logout",
          headers: {
            Host: tailnetHostPort,
            Origin: tailnetOrigin,
            "Sec-Fetch-Site": "same-origin",
            Cookie: sessionCookie,
          },
        });
        assert.equal(logoutJson.status, 200);
        assert.deepEqual(JSON.parse(logoutJson.body), { ok: true });
        const clearedCookieHdr = String(logoutJson.headers["set-cookie"]?.[0] || "");
        assert.match(clearedCookieHdr, /^quota_session=;/);
        assert.match(clearedCookieHdr, /Max-Age=0/i);

        // Old cookie is rejected after logout
        assert.equal(
          (
            await sendRawHttp(port, {
              path: "/",
              headers: { Host: tailnetHostPort, Cookie: sessionCookie, Accept: "text/html" },
            })
          ).status,
          401
        );
        assert.equal(
          (
            await sendRawHttp(port, {
              path: "/api/state",
              headers: { Host: tailnetHostPort, Cookie: sessionCookie },
            })
          ).status,
          401
        );

        // Form-urlencoded login + X-Forwarded-Proto: https -> 303 Location: / + Secure cookie, followed by form logout 303
        const formLogin = await sendRawHttp(port, {
          method: "POST",
          path: "/auth/login",
          headers: {
            Host: tailnetHostPort,
            Origin: tailnetHttpsOrigin,
            "X-Forwarded-Proto": "https",
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: `token=${encodeURIComponent(secretToken)}`,
        });
        assert.equal(formLogin.status, 303);
        assert.equal(formLogin.headers.location, "/");
        const formCookieHdr = String(formLogin.headers["set-cookie"]?.[0] || "");
        assert.match(formCookieHdr, /;\s*Secure\b/i);
        const formCookie = formCookieHdr.split(";")[0];

        const formLogout = await sendRawHttp(port, {
          method: "POST",
          path: "/auth/logout",
          headers: {
            Host: tailnetHostPort,
            Origin: tailnetHttpsOrigin,
            "X-Forwarded-Proto": "https",
            "Content-Type": "application/x-www-form-urlencoded",
            Cookie: formCookie,
          },
          body: "",
        });
        assert.equal(formLogout.status, 303);
        assert.equal(formLogout.headers.location, "/");
        const formLogoutCookie = String(formLogout.headers["set-cookie"]?.[0] || "");
        assert.match(formLogoutCookie, /Max-Age=0/i);
        assert.match(formLogoutCookie, /;\s*Secure\b/i);

        // Deterministic brute-force rate limiter (5 failures in 60s -> 429 + Retry-After, reset on expiry & success)
        for (let attempt = 1; attempt <= AUTH_RATE_LIMIT_MAX_FAILURES; attempt++) {
          const wrongToken = `wrong_canary_attempt_${attempt}_secret`;
          const failRes = await sendRawHttp(port, {
            method: "POST",
            path: "/auth/login",
            headers: {
              Host: tailnetHostPort,
              Origin: tailnetOrigin,
              "Content-Type":
                attempt === AUTH_RATE_LIMIT_MAX_FAILURES
                  ? "application/x-www-form-urlencoded"
                  : "application/json",
              Accept: "text/html",
            },
            body:
              attempt === AUTH_RATE_LIMIT_MAX_FAILURES
                ? `token=${encodeURIComponent(wrongToken)}`
                : JSON.stringify({ token: wrongToken }),
          });
          assert.equal(failRes.status, 401);
          assert.equal(failRes.headers["www-authenticate"], "Bearer");
          assert.equal(failRes.body.includes(wrongToken), false);
          assert.equal(failRes.body.includes(secretToken), false);
        }

        // 6th attempt locked out even with valid token and spoofed X-Forwarded-For
        const lockedRes = await sendRawHttp(port, {
          method: "POST",
          path: "/auth/login",
          headers: {
            Host: tailnetHostPort,
            Origin: tailnetOrigin,
            "X-Forwarded-For": "203.0.113.99",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ token: secretToken }),
        });
        assert.equal(lockedRes.status, 429);
        assert.equal(lockedRes.headers["retry-after"], "60");

        // Advance deterministic clock by 25s -> Retry-After: 35 (and test HTML 429 response)
        clockMs += 25_000;
        const lockedHtmlRes = await sendRawHttp(port, {
          method: "POST",
          path: "/auth/login",
          headers: {
            Host: tailnetHostPort,
            Origin: tailnetOrigin,
            "Content-Type": "application/x-www-form-urlencoded",
            Accept: "text/html",
          },
          body: `token=${encodeURIComponent(secretToken)}`,
        });
        assert.equal(lockedHtmlRes.status, 429);
        assert.equal(lockedHtmlRes.headers["retry-after"], "35");
        assert.match(lockedHtmlRes.headers["content-type"] || "", /^text\/html/);
        assert.ok(lockedHtmlRes.body.includes("Try again in 35s."));

        // Advance past 60s window expiry -> valid login succeeds and clears counter
        clockMs = T0 + AUTH_RATE_LIMIT_WINDOW_MS;
        const unlockedRes = await sendRawHttp(port, {
          method: "POST",
          path: "/auth/login",
          headers: {
            Host: tailnetHostPort,
            Origin: tailnetOrigin,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ token: secretToken }),
        });
        assert.equal(unlockedRes.status, 200);

        // Reset on success: 3 failures -> 1 success -> 5 more failures allowed before 6th locks out
        for (let i = 0; i < 3; i++) {
          const r = await sendRawHttp(port, {
            method: "POST",
            path: "/auth/login",
            headers: {
              Host: tailnetHostPort,
              Origin: tailnetOrigin,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ token: "wrong_before_success_reset_token" }),
          });
          assert.equal(r.status, 401);
        }
        const resetSuccess = await sendRawHttp(port, {
          method: "POST",
          path: "/auth/login",
          headers: {
            Host: tailnetHostPort,
            Origin: tailnetOrigin,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ token: secretToken }),
        });
        assert.equal(resetSuccess.status, 200);

        for (let i = 0; i < AUTH_RATE_LIMIT_MAX_FAILURES; i++) {
          const r = await sendRawHttp(port, {
            method: "POST",
            path: "/auth/login",
            headers: {
              Host: tailnetHostPort,
              Origin: tailnetOrigin,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ token: "wrong_after_success_reset_token" }),
          });
          assert.equal(r.status, 401);
        }
        const sixthAfterReset = await sendRawHttp(port, {
          method: "POST",
          path: "/auth/login",
          headers: {
            Host: tailnetHostPort,
            Origin: tailnetOrigin,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ token: secretToken }),
        });
        assert.equal(sixthAfterReset.status, 429);
      } finally {
        await close();
      }
    });

    // 19d. Bounded rate-limiter map size prevents unbounded memory growth across distinct peer addresses
    await withSandbox(async ({ stateDir, env }) => {
      const secretToken = "bounded_map_secret_token_2026";
      const srv = createHttpServer({
        stateDir,
        port: 6771,
        host: "127.0.0.1",
        authToken: secretToken,
        maxAuthRateLimitKeys: 3,
        env,
      });
      const listener = srv.listeners("request")[0];
      const invokeLogin = (remoteAddress, token = "wrong_bounded_test_token") =>
        new Promise((resolve) => {
          const mockReq = new PassThrough();
          mockReq.method = "POST";
          mockReq.url = "/auth/login";
          mockReq.headers = {
            host: "127.0.0.1:6771",
            "content-type": "application/json",
          };
          mockReq.socket = { remoteAddress };
          let statusCode = 0;
          const mockRes = {
            writeHead(code) {
              statusCode = code;
            },
            end() {
              resolve(statusCode);
            },
          };
          listener(mockReq, mockRes);
          mockReq.end(JSON.stringify({ token }));
        });

      for (let i = 1; i <= 5; i++) {
        const st = await invokeLogin(`100.64.0.${i}`);
        assert.equal(st, 401);
      }
      assert.equal(srv.getLoginFailuresSize(), 3);
    });

    // 19e. Concurrency-safe login rate limiter (concurrent PassThrough streams + live TCP concurrent burst)
    await withSandbox(async ({ stateDir, env }) => {
      const secretToken = "concurrent_rate_limit_secret_2026";
      let clockMs = Date.parse("2026-12-06T15:00:00Z");
      const srv = createHttpServer({
        stateDir,
        port: 6771,
        host: "127.0.0.1",
        authToken: secretToken,
        now: () => clockMs,
        env,
      });
      const listener = srv.listeners("request")[0];

      // Start 8 concurrent POST /auth/login requests BEFORE any body finishes
      const pending = [];
      for (let i = 0; i < 8; i++) {
        const mockReq = new PassThrough();
        mockReq.method = "POST";
        mockReq.url = "/auth/login";
        mockReq.headers = {
          host: "127.0.0.1:6771",
          "content-type": "application/json",
        };
        mockReq.socket = { remoteAddress: "127.0.0.1" };
        let statusCode = 0;
        let resHeaders = {};
        const done = new Promise((resolve) => {
          const mockRes = {
            writeHead(code, hdrs = {}) {
              statusCode = code;
              resHeaders = Object.fromEntries(
                Object.entries(hdrs).map(([k, v]) => [k.toLowerCase(), v])
              );
            },
            end() {
              resolve({ statusCode, headers: resHeaders });
            },
          };
          listener(mockReq, mockRes);
        });
        mockReq.write('{"token":');
        pending.push({ mockReq, done });
      }
      // Flush async microtasks so all 8 handlers pass pre-await check and pause on readBoundedRawBody
      await new Promise((r) => setTimeout(r, 20));

      for (let i = 0; i < 7; i++) {
        pending[i].mockReq.end(`"concurrent_wrong_${i}"}`);
      }
      pending[7].mockReq.end(`${JSON.stringify(secretToken)}}`);

      const results = await Promise.all(pending.map((p) => p.done));
      const unauthorizedCount = results.filter((r) => r.statusCode === 401).length;
      const rateLimited = results.filter((r) => r.statusCode === 429);
      assert.equal(unauthorizedCount, AUTH_RATE_LIMIT_MAX_FAILURES);
      assert.equal(rateLimited.length, 3);
      for (const rl of rateLimited) {
        assert.equal(rl.headers["retry-after"], "60");
      }

      // Live TCP concurrent burst where >5 sockets start streaming before any completes
      const { port: livePort, close: closeLive } = await runHttpServer({
        stateDir,
        port: 0,
        host: "127.0.0.1",
        authToken: secretToken,
        now: () => clockMs,
        installSignalHandlers: false,
        env,
      });
      try {
        const liveStreams = Array.from({ length: 8 }, (_, idx) => {
          const fullBody = JSON.stringify({ token: `tcp_burst_wrong_${idx}` });
          const req = http.request({
            host: "127.0.0.1",
            port: livePort,
            path: "/auth/login",
            method: "POST",
            headers: {
              Host: `127.0.0.1:${livePort}`,
              "Content-Type": "application/json",
              "Content-Length": Buffer.byteLength(fullBody),
            },
          });
          const resPromise = new Promise((resolve, reject) => {
            req.on("response", (res) => {
              res.resume();
              res.on("end", () =>
                resolve({ status: res.statusCode, headers: res.headers })
              );
            });
            req.on("error", reject);
          });
          req.write(fullBody.slice(0, 10));
          return { req, fullBody, resPromise };
        });

        await new Promise((r) => setTimeout(r, 30));
        for (const item of liveStreams) {
          item.req.end(item.fullBody.slice(10));
        }

        const tcpResults = await Promise.all(liveStreams.map((s) => s.resPromise));
        assert.equal(tcpResults.filter((r) => r.status === 401).length, 5);
        const tcpLimited = tcpResults.filter((r) => r.status === 429);
        assert.equal(tcpLimited.length, 3);
        for (const rl of tcpLimited) {
          assert.equal(rl.headers["retry-after"], "60");
        }

        // Valid token immediately after concurrent burst is also rejected with 429
        const validAfterBurst = await sendRawHttp(livePort, {
          method: "POST",
          path: "/auth/login",
          headers: {
            Host: `127.0.0.1:${livePort}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ token: secretToken }),
        });
        assert.equal(validAfterBurst.status, 429);
        assert.equal(validAfterBurst.headers["retry-after"], "60");
      } finally {
        await closeLive();
      }
    });
  });

  // 20. Kimi Code (`kimi:default`) collector, --min-expiry 1m delegation, PII stripping, & 429 cooldown
  await runTest("kimi: CLI-delegated pi auth (--min-expiry 1m), window mapping, booster_wallet PII strip, and Retry-After", async () => {
    // 20a. Window unit conversion & schema mapping unit checks
    assert.equal(kimiWindowToMinutes({ duration: 300, timeUnit: "TIME_UNIT_MINUTE" }), 300);
    assert.equal(kimiWindowToMinutes({ duration: 5, timeUnit: "HOUR" }), 300);
    assert.equal(kimiWindowToMinutes({ duration: 7, timeUnit: "DAY" }), 10080);
    assert.equal(kimiWindowToMinutes({ duration: 18000, timeUnit: "SECOND" }), 300);
    assert.equal(kimiWindowToMinutes({ duration: 0, timeUnit: "MINUTE" }), null);
    assert.equal(kimiWindowToMinutes({ duration: -5, timeUnit: "MINUTE" }), null);
    assert.equal(kimiWindowToMinutes({ duration: Number.NaN, timeUnit: "MINUTE" }), null);
    assert.equal(kimiWindowToMinutes({ duration: 300 }), null);
    assert.equal(kimiWindowToMinutes({ duration: 300, timeUnit: "UNKNOWN" }), null);
    assert.equal(kimiWindowToMinutes({ duration: 1, timeUnit: "WEEK" }), null);
    assert.equal(kimiWindowToMinutes(null), null);

    // Malformed limits[] rows must be skipped so valid nearby durations win cleanly
    const skippedMalformedLimits = mapKimiUsagePayload({
      limits: [
        { window: { duration: 300, timeUnit: "UNKNOWN_UNIT" }, detail: { limit: 100, remaining: 5 } },
        { window: { duration: 4, timeUnit: "HOUR" }, detail: { limit: 100, remaining: 70, resetTime: "2026-12-06T19:00:00Z" } },
      ],
    });
    assert.equal(skippedMalformedLimits.w5.rem_pct, 70);
    assert.equal(skippedMalformedLimits.w5.window_mins, 240);

    // Invalid limits[] rows fall back cleanly to usages.limit_5h
    const allMalformedLimitsFallback = mapKimiUsagePayload({
      limits: [
        { window: { timeUnit: "MINUTE" }, detail: { limit: 100, remaining: 5 } },
        { window: { duration: 300, timeUnit: "MYSTERY" }, detail: { limit: 100, remaining: 10 } },
      ],
      usages: {
        limit_5h: { used_ratio: 0.4, reset_time: "2026-12-06T19:30:00Z" },
      },
    });
    assert.equal(allMalformedLimitsFallback.w5.rem_pct, 60);
    assert.equal(allMalformedLimitsFallback.w5.window_mins, 300);

    const mappedLimits = mapKimiUsagePayload({
      usage: { limit: 1000, remaining: 750, resetTime: "2026-12-10T00:00:00Z" },
      limits: [
        { window: { duration: 1, timeUnit: "HOUR" }, detail: { limit: 10, remaining: 5, resetAt: "2026-12-06T18:00:00Z" } },
        { window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" }, detail: { limit: 200, used: 40, resetTime: "2026-12-06T20:00:00Z" } },
      ],
      usages: { limit_month_total: { used_ratio: 0.25, reset_time: "2027-01-01T00:00:00Z" } },
      booster_wallet: { userId: "usr_secret_unit", id: "id_secret_unit", subscriptionId: "sub_secret_unit" },
    });
    assert.equal(mappedLimits.w5.rem_pct, 80);
    assert.equal(mappedLimits.w7.rem_pct, 75);
    assert.equal(mappedLimits.w30.rem_pct, 75);
    assert.equal(mappedLimits.w30.window_mins, 43200);
    assert.equal(JSON.stringify(mappedLimits).includes("usr_secret_unit"), false);

    const mappedFallback = mapKimiUsagePayload({
      limits: [{ window: { duration: 300, timeUnit: "MINUTE" }, detail: { limit: 0, remaining: 0 } }],
      usages: {
        limit_5h: { used_ratio: 0.35, reset_time: "2026-12-06T19:00:00Z" },
        limit_7d: { used_ratio: 0.1, reset_time: "2026-12-12T00:00:00Z" },
      },
    });
    assert.equal(mappedFallback.w5.rem_pct, 65);
    assert.equal(mappedFallback.w7.rem_pct, 90);
    assert.equal(mappedFallback.w30, null);

    // 20b. OAuth (--min-expiry 1m verified), api_key, env override, missing pi, PII stripping, 429 cooldown, 401/403
    await withSandbox(async ({ stateDir, env }) => {
      const T0 = Date.parse("2026-12-06T16:00:00Z");
      let clock = T0;
      const calls = [];
      const fetchRequests = [];
      const oauthTokenCanary = "kimi_oauth_bearer_secret_001";
      const piiUser = "usr_secret";
      const piiId = "id_secret";
      const piiSub = "sub_secret";

      const oauthRes = await collectKimi({
        env,
        now: () => clock,
        execCommand: async (cmd, args) => {
          calls.push([cmd, ...args]);
          if (args[1] === "check") {
            return {
              code: 0,
              stdout: JSON.stringify({ status: "ready", authType: "oauth" }),
              stderr: "",
              timedOut: false,
              stdoutOverflow: false,
              spawnError: null,
            };
          }
          if (args[1] === "print-bearer-token") {
            assert.ok(args.includes("--min-expiry"), "Must pass --min-expiry for 15m Kimi OAuth TTL");
            assert.equal(args[args.indexOf("--min-expiry") + 1], "1m");
            return {
              code: 0,
              stdout: `${oauthTokenCanary}\n`,
              stderr: "",
              timedOut: false,
              stdoutOverflow: false,
              spawnError: null,
            };
          }
          throw new Error(`Unexpected command: ${cmd} ${args.join(" ")}`);
        },
        fetchImpl: async (url, init) => {
          fetchRequests.push({ url, headers: init.headers });
          return new Response(
            JSON.stringify({
              usage: { limit: 100, remaining: 82, resetTime: "2026-12-11T00:00:00Z" },
              limits: [
                {
                  window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
                  detail: { limit: 100, remaining: 64, resetTime: "2026-12-06T19:30:00Z" },
                },
              ],
              usages: {
                limit_month_total: { used_ratio: 0.12, reset_time: "2027-01-01T00:00:00Z" },
              },
              booster_wallet: {
                userId: piiUser,
                id: piiId,
                subscriptionId: piiSub,
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        },
      });

      assert.equal(calls.length, 2);
      assert.deepEqual(calls[0], ["pi", ...KIMI_AUTH_CHECK_ARGS]);
      assert.deepEqual(calls[1], ["pi", ...KIMI_BEARER_TOKEN_ARGS]);
      assert.equal(fetchRequests[0].url, "https://api.kimi.com/coding/v1/usages");
      assert.equal(fetchRequests[0].headers.Authorization, `Bearer ${oauthTokenCanary}`);
      assert.equal(oauthRes.status, "ok");
      assert.equal(oauthRes.snapshots.length, 1);
      assert.equal(oauthRes.snapshots[0].pool_id, "kimi:default");
      assert.equal(oauthRes.snapshots[0].pool_label, "Kimi Code");
      assert.equal(oauthRes.snapshots[0].account_label, null);
      assert.equal(oauthRes.snapshots[0].w5.rem_pct, 64);
      assert.equal(oauthRes.snapshots[0].w7.rem_pct, 82);
      assert.equal(oauthRes.snapshots[0].w30.rem_pct, 88);
      assert.deepEqual(oauthRes.snapshots[0].extra, { has_positive_booster: false });

      const rawSnap = JSON.stringify(oauthRes);
      for (const secret of [oauthTokenCanary, piiUser, piiId, piiSub, "booster_wallet", ...DECOY_SECRETS]) {
        assert.equal(rawSnap.includes(secret), false, `Kimi snapshot leaked '${secret}'`);
      }

      // Persist through collectQuota + verify SQLite & /api/state strip PII
      const kimiOnlyAdapters = {
        antigravity: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        claude: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        codex: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        copilot: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        deepseek: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        openrouter: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        kimi: async () => oauthRes,
      };
      await collectQuota({ stateDir, fresh: true, env, now: () => clock, adapters: kimiOnlyAdapters });
      assertDbFreeOfStrings(stateDir, [oauthTokenCanary, piiUser, piiId, piiSub, "booster_wallet", ...DECOY_SECRETS]);

      const { port, close } = await runHttpServer({
        stateDir,
        port: 0,
        host: "127.0.0.1",
        env,
        now: () => clock,
        adapters: kimiOnlyAdapters,
        installSignalHandlers: false,
      });
      try {
        const apiState = await fetch(`http://127.0.0.1:${port}/api/state`).then((r) => r.json());
        const apiText = JSON.stringify(apiState);
        for (const secret of [oauthTokenCanary, piiUser, piiId, piiSub, "booster_wallet", ...DECOY_SECRETS]) {
          assert.equal(apiText.includes(secret), false, `/api/state leaked '${secret}'`);
        }
        const kimiPool = apiState.pools.find((p) => p.pool_id === "kimi:default");
        assert.ok(kimiPool);
        assert.equal(kimiPool.w5.rem_pct, 64);
        assert.equal(kimiPool.w7.rem_pct, 82);
        assert.ok(apiState.calibrations["kimi:default"], "buildDashboardState must calibrate kimi:default");
      } finally {
        await close();
      }

      // api_key mode via pi auth print-api-key
      const apiKeyCalls = [];
      const apiKeyRes = await collectKimi({
        env,
        now: () => clock,
        execCommand: async (cmd, args) => {
          apiKeyCalls.push([cmd, ...args]);
          if (args[1] === "check") {
            return {
              code: 0,
              stdout: JSON.stringify({ status: "ready", authType: "api_key" }),
              stderr: "",
              timedOut: false,
              stdoutOverflow: false,
              spawnError: null,
            };
          }
          return {
            code: 0,
            stdout: "sk-kimi-api-key-002",
            stderr: "",
            timedOut: false,
            stdoutOverflow: false,
            spawnError: null,
          };
        },
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              usage: { limit: 50, remaining: 40, resetTime: "2026-12-11T00:00:00Z" },
            }),
            { status: 200 }
          ),
      });
      assert.deepEqual(apiKeyCalls[1], ["pi", ...KIMI_API_KEY_ARGS]);
      assert.equal(apiKeyRes.status, "ok");
      assert.equal(apiKeyRes.snapshots[0].w7.rem_pct, 80);

      // KIMI_CODE_API_KEY + KIMI_CODE_BASE_URL override skips pi entirely
      let envExecCount = 0;
      let envUrl = "";
      const envRes = await collectKimi({
        env: { ...env, KIMI_CODE_API_KEY: "  sk-kimi-env-003  ", KIMI_CODE_BASE_URL: "https://kimi.example.test/v1/" },
        now: () => clock,
        execCommand: async () => {
          envExecCount++;
          throw new Error("Should not invoke pi when KIMI_CODE_API_KEY is set");
        },
        fetchImpl: async (url, init) => {
          envUrl = url;
          assert.equal(init.headers.Authorization, "Bearer sk-kimi-env-003");
          return new Response(
            JSON.stringify({
              usages: { limit_5h: { used_ratio: 0.2, reset_time: "2026-12-06T20:00:00Z" } },
            }),
            { status: 200 }
          );
        },
      });
      assert.equal(envExecCount, 0);
      assert.equal(envUrl, "https://kimi.example.test/v1/usages");
      assert.equal(envRes.snapshots[0].w5.rem_pct, 80);

      // ENOENT and status !== "ready" -> unavailable, retryAtMs: 0
      const missingPi = await collectKimi({
        env,
        now: () => clock,
        execCommand: async () => ({
          code: null,
          stdout: "",
          stderr: "",
          timedOut: false,
          stdoutOverflow: false,
          spawnError: Object.assign(new Error("spawn pi ENOENT"), { code: "ENOENT" }),
        }),
      });
      assert.equal(missingPi.status, "unavailable");
      assert.equal(missingPi.retryAtMs, 0);
      assert.equal(missingPi.snapshots[0].raw_status, "unavailable");

      const notReadyPi = await collectKimi({
        env,
        now: () => clock,
        execCommand: async () => ({
          code: 1,
          stdout: JSON.stringify({ status: "not_ready" }),
          stderr: "",
          timedOut: false,
          stdoutOverflow: false,
          spawnError: null,
        }),
      });
      assert.equal(notReadyPi.status, "unavailable");
      assert.equal(notReadyPi.retryAtMs, 0);

      // 401 -> unavailable without token echo
      const unauthRes = await collectKimi({
        env: { ...env, KIMI_CODE_API_KEY: "secret_kimi_401_token" },
        now: () => clock,
        fetchImpl: async () => new Response("Bearer secret_kimi_401_token unauthorized", { status: 401 }),
      });
      assert.equal(unauthRes.status, "unavailable");
      assert.equal(unauthRes.retryAtMs, 0);
      assert.match(unauthRes.error, /pi auth login kimi-coding/);
      assert.equal(JSON.stringify(unauthRes).includes("secret_kimi_401_token"), false);

      // 429 + Retry-After sets collector_state.retry_at_ms cooldown without retry storm
      let rateLimitFetches = 0;
      const rlAdapters = {
        ...kimiOnlyAdapters,
        kimi: (ctx) =>
          collectKimi({
            env: { ...ctx.env, KIMI_CODE_API_KEY: "secret_kimi_429_token" },
            now: ctx.now,
            previousFailures: ctx.previousFailures,
            fetchImpl: async () => {
              rateLimitFetches++;
              clock += 3_000;
              return new Response("slow down", {
                status: 429,
                headers: { "Retry-After": "90" },
              });
            },
          }),
      };
      const rlFirst = await collectQuota({
        stateDir,
        fresh: true,
        provider: "kimi",
        env,
        now: () => clock,
        adapters: rlAdapters,
      });
      assert.equal(rateLimitFetches, 1);
      assert.equal(rlFirst.collectors.kimi.last_status, "rate_limited");
      assert.equal(rlFirst.collectors.kimi.retry_at_ms, T0 + 93_000);
      assert.equal(rlFirst.collectors.kimi.cooldown_active, true);

      clock = T0 + 30_000;
      const rlDuringCooldown = await collectQuota({
        stateDir,
        fresh: true,
        provider: "kimi",
        env,
        now: () => clock,
        adapters: rlAdapters,
      });
      assert.equal(rateLimitFetches, 1, "Cooldown must prevent 429 retry storm even under --fresh");
      assert.equal(rlDuringCooldown.pools[0].cooldown_active, true);
      assertDbFreeOfStrings(stateDir, ["secret_kimi_429_token", ...DECOY_SECRETS]);

      // 20c. Loopback HTTP 200 mid-body stall timeout & truncated JSON persist cooldown under --fresh
      await withSandbox(async ({ stateDir: stallStateDir, env: stallEnv }) => {
        let stallClock = T0;
        let stallRequests = 0;
        let mode = "stall";
        const openSockets = new Set();
        const stallSrv = http.createServer((req, res) => {
          stallRequests++;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.write('{"usage":');
          if (mode === "invalid_json") {
            res.end();
          }
        });
        stallSrv.on("connection", (sock) => {
          openSockets.add(sock);
          sock.on("close", () => openSockets.delete(sock));
        });
        await new Promise((r) => stallSrv.listen(0, "127.0.0.1", r));
        const stallPort = stallSrv.address().port;
        const baseKimiAdapters = {
          antigravity: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
          claude: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
          codex: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
          copilot: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
          deepseek: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
          openrouter: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
          kimi: (ctx) =>
            collectKimi({
              env: {
                ...ctx.env,
                KIMI_CODE_API_KEY: "test_stall_key",
                KIMI_CODE_BASE_URL: `http://127.0.0.1:${stallPort}`,
              },
              now: () => {
                stallClock += 150;
                return stallClock;
              },
              previousFailures: ctx.previousFailures,
              apiTimeoutMs: 120,
            }),
        };
        try {
          const stallFirst = await collectQuota({
            stateDir: stallStateDir,
            fresh: true,
            provider: "kimi",
            env: stallEnv,
            now: () => stallClock,
            adapters: baseKimiAdapters,
          });
          assert.equal(stallRequests, 1);
          assert.equal(stallFirst.collectors.kimi.last_status, "error");
          assert.equal(stallFirst.collectors.kimi.retry_reason, "body_timeout");
          assert.ok(stallFirst.collectors.kimi.retry_at_ms > T0 + 150);
          assert.equal(stallFirst.collectors.kimi.cooldown_active, true);

          await withQuotaStore(stallStateDir, (db) => {
            const row = db
              .prepare("SELECT last_status, retry_at_ms, retry_reason FROM collector_state WHERE provider = 'kimi'")
              .get();
            assert.equal(row.last_status, "error");
            assert.equal(row.retry_reason, "body_timeout");
            assert.ok(row.retry_at_ms > T0 + 150);
          });

          stallClock += 5_000;
          const stallSecond = await collectQuota({
            stateDir: stallStateDir,
            fresh: true,
            provider: "kimi",
            env: stallEnv,
            now: () => stallClock,
            adapters: baseKimiAdapters,
          });
          assert.equal(stallRequests, 1, "Mid-body stall cooldown must suppress immediate --fresh re-probe");
          assert.equal(stallSecond.pools[0].cooldown_active, true);

          // Advance past cooldown and send truncated/invalid JSON -> must also enter cooldown
          mode = "invalid_json";
          stallClock += 120_000;
          const badJsonFirst = await collectQuota({
            stateDir: stallStateDir,
            fresh: true,
            provider: "kimi",
            env: stallEnv,
            now: () => stallClock,
            adapters: baseKimiAdapters,
          });
          assert.equal(stallRequests, 2);
          assert.equal(badJsonFirst.collectors.kimi.last_status, "error");
          assert.equal(badJsonFirst.collectors.kimi.retry_reason, "invalid_json");
          assert.equal(badJsonFirst.collectors.kimi.cooldown_active, true);

          stallClock += 5_000;
          const badJsonCooldown = await collectQuota({
            stateDir: stallStateDir,
            fresh: true,
            provider: "kimi",
            env: stallEnv,
            now: () => stallClock,
            adapters: baseKimiAdapters,
          });
          assert.equal(stallRequests, 2, "Truncated/malformed JSON cooldown must suppress --fresh re-probe");
          assert.equal(badJsonCooldown.pools[0].cooldown_active, true);
        } finally {
          for (const sock of openSockets) sock.destroy();
          await new Promise((r) => stallSrv.close(r));
        }
      });

      // 20d. Failure-path privacy: strictly allowlisted diagnostics never leak sentinels
      await withSandbox(async ({ stateDir: privStateDir, env: privEnv }) => {
        const SENTINELS = [
          "usr_leak_check_999",
          "sub_leak_check_888",
          "sk-kimi-secret-fragment-777",
          "acct-email@example.invalid",
        ];
        const joined = SENTINELS.join(" ");
        const cases = [
          {
            label: "pi check stderr",
            execCommand: async () => ({
              code: 1,
              stdout: `not json ${joined}`,
              stderr: `stderr ${joined}`,
              timedOut: false,
              stdoutOverflow: false,
              spawnError: null,
            }),
          },
          {
            label: "pi check not ready status",
            execCommand: async () => ({
              code: 1,
              stdout: JSON.stringify({ status: `bad_${joined}` }),
              stderr: joined,
              timedOut: false,
              stdoutOverflow: false,
              spawnError: null,
            }),
          },
          {
            label: "pi check unsupported authType",
            execCommand: async () => ({
              code: 0,
              stdout: JSON.stringify({ status: "ready", authType: `weird_${joined}` }),
              stderr: joined,
              timedOut: false,
              stdoutOverflow: false,
              spawnError: null,
            }),
          },
          {
            label: "pi check spawnError",
            execCommand: async () => ({
              code: null,
              stdout: "",
              stderr: "",
              timedOut: false,
              stdoutOverflow: false,
              spawnError: Object.assign(new Error(`spawn fail ${joined}`), { code: "EACCES" }),
            }),
          },
          {
            label: "pi print-bearer-token stderr/stdout",
            execCommand: async (_cmd, args) =>
              args[1] === "check"
                ? {
                    code: 0,
                    stdout: JSON.stringify({ status: "ready", authType: "oauth" }),
                    stderr: "",
                    timedOut: false,
                    stdoutOverflow: false,
                    spawnError: null,
                  }
                : {
                    code: 1,
                    stdout: `tok_${SENTINELS[2]}`,
                    stderr: `lookup failed ${joined}`,
                    timedOut: false,
                    stdoutOverflow: false,
                    spawnError: null,
                  },
          },
          {
            label: "pi print-api-key spawnError",
            execCommand: async (_cmd, args) =>
              args[1] === "check"
                ? {
                    code: 0,
                    stdout: JSON.stringify({ status: "ready", authType: "api_key" }),
                    stderr: "",
                    timedOut: false,
                    stdoutOverflow: false,
                    spawnError: null,
                  }
                : {
                    code: null,
                    stdout: "",
                    stderr: joined,
                    timedOut: false,
                    stdoutOverflow: false,
                    spawnError: Object.assign(new Error(`cred err ${joined}`), { code: "EPERM" }),
                  },
          },
          {
            label: "HTTP 401/403/429/500 & malformed 200",
            runHttpCases: true,
          },
        ];

        const resultsToPersist = [];
        for (const c of cases) {
          if (!c.runHttpCases) {
            const res = await collectKimi({ env: privEnv, now: () => T0, execCommand: c.execCommand });
            const raw = JSON.stringify(res);
            for (const s of SENTINELS) {
              assert.equal(raw.includes(s), false, `${c.label} leaked sentinel '${s}'`);
            }
            resultsToPersist.push(res);
            continue;
          }

          for (const st of [401, 403, 429, 500]) {
            const res = await collectKimi({
              env: { ...privEnv, KIMI_CODE_API_KEY: SENTINELS[2] },
              now: () => T0,
              fetchImpl: async () =>
                new Response(`body ${joined}`, {
                  status: st,
                  statusText: `status ${joined}`,
                  headers: { "x-debug": joined },
                }),
            });
            const raw = JSON.stringify(res);
            for (const s of SENTINELS) {
              assert.equal(raw.includes(s), false, `HTTP ${st} leaked sentinel '${s}'`);
            }
            resultsToPersist.push(res);
          }

          const fetchErrRes = await collectKimi({
            env: { ...privEnv, KIMI_CODE_API_KEY: SENTINELS[2] },
            now: () => T0,
            fetchImpl: async () => {
              throw new Error(`socket err ${joined}`);
            },
          });
          for (const s of SENTINELS) {
            assert.equal(JSON.stringify(fetchErrRes).includes(s), false, `fetch rejection leaked '${s}'`);
          }
          resultsToPersist.push(fetchErrRes);

          const badJsonRes = await collectKimi({
            env: { ...privEnv, KIMI_CODE_API_KEY: SENTINELS[2] },
            now: () => T0,
            fetchImpl: async () => new Response(`{bad_json ${joined}`, { status: 200 }),
          });
          for (const s of SENTINELS) {
            assert.equal(JSON.stringify(badJsonRes).includes(s), false, `malformed JSON leaked '${s}'`);
          }
          resultsToPersist.push(badJsonRes);

          const bodyErrRes = await collectKimi({
            env: { ...privEnv, KIMI_CODE_API_KEY: SENTINELS[2] },
            now: () => T0,
            fetchImpl: async () => ({
              ok: true,
              status: 200,
              body: null,
              text: async () => {
                throw new Error(`stream err ${joined}`);
              },
            }),
          });
          for (const s of SENTINELS) {
            assert.equal(JSON.stringify(bodyErrRes).includes(s), false, `body rejection leaked '${s}'`);
          }
          resultsToPersist.push(bodyErrRes);
        }

        let privClock = T0;
        for (const res of resultsToPersist) {
          privClock += 24 * 3_600_000;
          await collectQuota({
            stateDir: privStateDir,
            fresh: true,
            provider: "kimi",
            env: privEnv,
            now: () => privClock,
            adapters: {
              antigravity: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
              claude: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
              codex: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
              copilot: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
              deepseek: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
              openrouter: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
              kimi: async () => res,
            },
          });
        }

        await withQuotaStore(privStateDir, (db) => {
          const snapErrs = db.prepare("SELECT error_message FROM quota_snapshots").all();
          const colErrs = db.prepare("SELECT last_error FROM collector_state").all();
          const combined = JSON.stringify({ snapErrs, colErrs });
          for (const s of SENTINELS) {
            assert.equal(combined.includes(s), false, `SQLite columns leaked '${s}'`);
          }
        });
        assertDbFreeOfStrings(privStateDir, SENTINELS);

        const lastAdapters = {
          antigravity: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
          claude: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
          codex: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
          copilot: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
          deepseek: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
          openrouter: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
          kimi: async () => resultsToPersist[resultsToPersist.length - 1],
        };
        const { port: privPort, close: closePriv } = await runHttpServer({
          stateDir: privStateDir,
          port: 0,
          host: "127.0.0.1",
          env: privEnv,
          now: () => privClock,
          adapters: lastAdapters,
          installSignalHandlers: false,
        });
        try {
          const st = await fetch(`http://127.0.0.1:${privPort}/api/state`).then((r) => r.json());
          const stJson = JSON.stringify(st);
          for (const s of SENTINELS) {
            assert.equal(stJson.includes(s), false, `/api/state leaked '${s}'`);
          }
        } finally {
          await closePriv();
        }
      });
    });
  });

  // 21. Kimi Code cross-module routing, store config, session logs, HTTP MCP sanitization, & CLI
  await runTest("kimi wiring: preferred_agent aliases, downgrade, session-logs, config set, and HTTP/MCP sanitization", async () => {
    await withSandbox(async ({ stateDir, homeDir, binDir, env }) => {
      const T0 = Date.parse("2026-12-06T16:30:00Z");

      // Store config preferred_agent = kimi / kimi:default / kimi-coding / moonshot
      for (const alias of ["kimi", "kimi:default", "kimi-coding", "moonshot"]) {
        const cfgOut = JSON.parse(
          execFileSync(QUOTA_BIN, ["config", "set", "preferred_agent", alias, "--json"], {
            env,
            encoding: "utf8",
          })
        );
        assert.equal(cfgOut.value, alias);
      }
      execFileSync(QUOTA_BIN, ["config", "set", "preferred_agent", "null", "--json"], { env });

      // Session logs attribution for kimi-coding / kimi-for-coding / k2* / k3*
      const piLogDir = path.join(homeDir, ".pi", "agent", "sessions", "kimi-proj");
      fs.mkdirSync(piLogDir, { recursive: true });
      fs.writeFileSync(
        path.join(piLogDir, "kimi.jsonl"),
        [
          JSON.stringify({
            type: "message",
            timestamp: "2026-12-06T15:00:00Z",
            message: {
              role: "assistant",
              provider: "kimi-coding",
              model: "kimi-for-coding",
              content: "KIMI_PROMPT_CANARY_404",
              usage: { input: 1000, output: 200, cacheRead: 500, cacheWrite: 0 },
            },
          }),
          JSON.stringify({
            type: "message",
            timestamp: "2026-12-06T15:05:00Z",
            message: {
              role: "assistant",
              model: "kimi-k2-turbo-preview",
              content: "KIMI_PROMPT_CANARY_405",
              usage: { input: 500, output: 100 },
            },
          }),
          JSON.stringify({
            type: "message",
            timestamp: "2026-12-06T15:10:00Z",
            message: {
              role: "assistant",
              provider: "moonshot",
              model: "k3-preview",
              usage: { input: 300, output: 50 },
            },
          }),
        ].join("\n") + "\n",
        "utf8"
      );
      await withQuotaStore(stateDir, (db) => {
        const syncRes = syncSessionLogs({ db, homeDir, env, now: () => T0 });
        assert.equal(syncRes.rows_added, 3);
        const rows = db.prepare("SELECT provider, pool_id, model FROM session_telemetry ORDER BY id ASC").all();
        assert.equal(rows.length, 3);
        for (const row of rows) {
          assert.equal(row.provider, "kimi");
          assert.equal(row.pool_id, "kimi:default");
        }
      });
      assertDbFreeOfStrings(stateDir, ["KIMI_PROMPT_CANARY_404", "KIMI_PROMPT_CANARY_405", ...DECOY_SECRETS]);

      // Router recommendation & stress downgrade for kimi:default
      const pools = [
        {
          provider: "kimi",
          pool_id: "kimi:default",
          pool_label: "Kimi Code",
          source_tier: "tier1_native",
          precision: "exact",
          w5: { rem_pct: 60, reset_at_ms: T0 + 2 * 3600_000, window_mins: 300, inactive: 0 },
          w7: { rem_pct: 80, reset_at_ms: T0 + 48 * 3600_000, window_mins: 10080, inactive: 0 },
          w30: null,
          raw_status: "ok",
        },
        {
          provider: "codex",
          pool_id: "codex:default",
          pool_label: "Codex",
          source_tier: "tier1_native",
          precision: "exact",
          w5: { rem_pct: 95, reset_at_ms: T0 + 4 * 3600_000, window_mins: 300, inactive: 0 },
          w7: { rem_pct: 90, reset_at_ms: T0 + 96 * 3600_000, window_mins: 10080, inactive: 0 },
          w30: null,
          raw_status: "ok",
        },
      ];
      const prefRec = evaluateRecommendation({
        pools,
        task_size: "M",
        task_role: "coding",
        preferred_agent: "kimi",
        nowMs: T0,
      });
      assert.equal(prefRec.action, "proceed");
      assert.equal(prefRec.preferred_agent_honored, true);
      assert.equal(prefRec.selected.pool_id, "kimi:default");
      assert.equal(prefRec.selected.model, "kimi-for-coding");

      // Tight headroom triggers downgrade to kimi-k2-turbo-preview
      const tightPools = [
        {
          ...pools[0],
          w5: { rem_pct: 16, reset_at_ms: T0 + 2 * 3600_000, window_mins: 300, inactive: 0 },
        },
      ];
      const degRec = evaluateRecommendation({
        pools: tightPools,
        task_size: "L",
        task_role: "coding",
        allow_degrade: true,
        nowMs: T0,
      });
      assert.equal(degRec.action, "downgrade");
      assert.equal(degRec.selected.pool_id, "kimi:default");
      assert.equal(degRec.selected.model, "kimi-k2-turbo-preview");
      assert.equal(degRec.selected.effort, "low");

      // CLI `quota recommend --preferred-agent kimi --json` with mock `pi` binary
      writeExecutable(
        path.join(binDir, "pi"),
        `#!/usr/bin/env bash
if [ "\${1:-}" = "auth" ] && [ "\${2:-}" = "check" ]; then
  echo '{"status":"ready","authType":"oauth"}'
  exit 0
fi
if [ "\${1:-}" = "auth" ] && [ "\${2:-}" = "print-bearer-token" ]; then
  echo "mock-kimi-cli-token"
  exit 0
fi
exit 1
`
      );
      const mockUsageSrv = http.createServer((req, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          booster_wallet: { userId: "SECRET_BOILER_UID", id: "SECRET_BOILER_ID", subscriptionId: "SECRET_SUB_ID" },
          usage: { limit: 100, remaining: 90, resetTime: new Date(Date.now() + 5 * 86400_000).toISOString() },
          limits: [{ window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" }, detail: { limit: 100, remaining: 88, resetTime: new Date(Date.now() + 3 * 3600_000).toISOString() } }],
        }));
      });
      await new Promise((r) => mockUsageSrv.listen(0, "127.0.0.1", r));
      const mockUsagePort = mockUsageSrv.address().port;
      try {
        const cliEnv = { ...env, KIMI_CODE_BASE_URL: `http://127.0.0.1:${mockUsagePort}` };
        const { stdout: cliRecOut } = await execFileAsync(
          QUOTA_BIN,
          ["recommend", "--size", "M", "--role", "audit", "--preferred-agent", "kimi", "--fresh", "--json"],
          {
            env: cliEnv,
            encoding: "utf8",
          }
        );
        const cliRec = JSON.parse(cliRecOut);
        assert.equal(cliRec.action, "proceed");
        assert.equal(cliRec.selected.pool_id, "kimi:default");
        assert.equal(cliRec.selected.model, "kimi-for-coding");
      } finally {
        await new Promise((r) => mockUsageSrv.close(r));
      }

      // HTTP /mcp sanitization allows kimi, kimi:default, kimi-coding, kimi-for-coding, kimi-k2*, k3*
      const kimiHttpAdapters = {
        antigravity: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        claude: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        codex: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        copilot: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        deepseek: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        openrouter: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        kimi: async () => ({
          provider: "kimi",
          status: "ok",
          snapshots: [pools[0]],
        }),
      };
      const { port, close } = await runHttpServer({
        stateDir,
        port: 0,
        host: "127.0.0.1",
        env,
        now: () => T0,
        adapters: kimiHttpAdapters,
        installSignalHandlers: false,
      });
      try {
        const statePayload = await fetch(`http://127.0.0.1:${port}/api/state`).then((r) => r.json());
        assert.ok(Array.isArray(statePayload.pools));
        assert.equal(statePayload.pools.some((p) => p.pool_id === "kimi:default"), true);
        const stateJson = JSON.stringify(statePayload);
        assert.equal(stateJson.includes("booster_wallet"), false);
        assert.equal(stateJson.includes("userId"), false);
        assert.equal(stateJson.includes("subscriptionId"), false);

        const mcpRec = await fetch(`http://127.0.0.1:${port}/mcp`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 71,
            method: "tools/call",
            params: { name: "quota_recommend", arguments: { task_size: "M", task_role: "coding", preferred_agent: "kimi" } },
          }),
        }).then((r) => r.json());
        const recPayload = JSON.parse(mcpRec.result.content[0].text);
        assert.equal(recPayload.selected.provider, "kimi");
        assert.equal(recPayload.selected.pool_id, "kimi:default");
        assert.equal(recPayload.selected.model, "kimi-for-coding");

        const mcpStart = await fetch(`http://127.0.0.1:${port}/mcp`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 72,
            method: "tools/call",
            params: {
              name: "quota_record_run",
              arguments: {
                phase: "start",
                run_id: "kimi-run-1",
                task_size: "S",
                task_role: "coding",
                pool_id: "kimi:default",
                model_id: "kimi-k2-turbo-preview",
                caller: "kimi-coding",
              },
            },
          }),
        }).then((r) => r.json());
        const startPayload = JSON.parse(mcpStart.result.content[0].text);
        assert.equal(startPayload.run.provider, "kimi");
        assert.equal(startPayload.run.pool_id, "kimi:default");
        assert.equal(startPayload.run.model, "kimi-k2-turbo-preview");
        assert.equal(startPayload.run.caller, "kimi-coding");
      } finally {
        await close();
      }
    });
  });

  // 22. Schema v2 -> v3 migration, one-time cursor reset, zero-PII enum validation, & latch/activity CRUD
  await runTest("store v3: schema migration, one-time log_cursors reset, zero-PII enforcement, and CRUD", async () => {
    await withSandbox(async ({ stateDir }) => {
      const dbPath = path.join(stateDir, "quota.sqlite");
      const v2Db = new DatabaseSync(dbPath);
      v2Db.exec(`
        CREATE TABLE quota_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        INSERT INTO quota_meta (key, value) VALUES ('schema_version', '2');
        CREATE TABLE session_telemetry (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          source TEXT NOT NULL, file_hash TEXT NOT NULL, line_offset INTEGER NOT NULL,
          timestamp_ms INTEGER NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL,
          pool_id TEXT NOT NULL, turns INTEGER NOT NULL DEFAULT 1,
          input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
          cache_read_tokens INTEGER NOT NULL DEFAULT 0, cache_write_tokens INTEGER NOT NULL DEFAULT 0,
          estimated_usd REAL NOT NULL DEFAULT 0,
          UNIQUE(file_hash, line_offset)
        );
        INSERT INTO session_telemetry (
          source, file_hash, line_offset, timestamp_ms, provider, model, pool_id, input_tokens, output_tokens
        ) VALUES ('pi', 'hash1', 0, 1764000000000, 'kimi', 'kimi-for-coding', 'kimi:default', 100, 50);
        CREATE TABLE log_cursors (
          file_path TEXT PRIMARY KEY, source TEXT NOT NULL, mtime_ms INTEGER NOT NULL,
          file_size INTEGER NOT NULL DEFAULT 0, byte_offset INTEGER NOT NULL DEFAULT 0,
          state_json TEXT, updated_at_ms INTEGER NOT NULL
        );
        INSERT INTO log_cursors (
          file_path, source, mtime_ms, file_size, byte_offset, state_json, updated_at_ms
        ) VALUES ('/tmp/old.jsonl', 'pi', 1000, 500, 500, null, 1000);
      `);
      v2Db.close();

      await withQuotaStore(stateDir, (db) => {
        assert.equal(getQuotaMeta(db, "schema_version"), SCHEMA_VERSION);
        assert.equal(SCHEMA_VERSION, "3");
        // One-time cursor reset on v2 -> v3 upgrade while preserving session_telemetry
        const cursorCnt = db.prepare("SELECT COUNT(*) AS cnt FROM log_cursors").get().cnt;
        assert.equal(cursorCnt, 0);
        assert.equal(countTelemetryRows(db), 1);

        // Insert new v3 cursor and verify repeat opens do NOT reset log_cursors
        db.prepare(
          "INSERT INTO log_cursors (file_path, source, mtime_ms, file_size, byte_offset, state_json, updated_at_ms) VALUES ('/tmp/v3.jsonl', 'pi', 2000, 300, 300, null, 2000)"
        ).run();
      });

      await withQuotaStore(stateDir, (db) => {
        const cursorCnt = db.prepare("SELECT COUNT(*) AS cnt FROM log_cursors").get().cnt;
        assert.equal(cursorCnt, 1, "Repeat opens of v3 DB must NOT reset log_cursors");

        // Strict allowlist / zero-PII enforcement
        assert.throws(
          () =>
            upsertPoolLatch(db, {
              pool_id: "kimi:default",
              window_kind: "w99",
              reason_code: "monthly_quota_exhausted",
              source: "session_log",
              latched_at_ms: 1765000000000,
            }),
          (err) => err?.isUsageError === true
        );
        assert.throws(
          () =>
            upsertPoolLatch(db, {
              pool_id: "kimi:default",
              window_kind: "w30",
              reason_code: "raw stderr secret message",
              source: "session_log",
              latched_at_ms: 1765000000000,
            }),
          (err) => err?.isUsageError === true
        );
        assert.throws(
          () =>
            upsertPoolLatch(db, {
              pool_id: "https://evil.example/secret",
              window_kind: "w30",
              reason_code: "monthly_quota_exhausted",
              source: "session_log",
              latched_at_ms: 1765000000000,
            }),
          (err) => err?.isUsageError === true
        );
        assert.throws(
          () =>
            upsertPoolLatch(db, {
              pool_id: "kimi:default",
              window_kind: "w30",
              reason_code: "monthly_quota_exhausted",
              source: "upstream_raw",
              latched_at_ms: 1765000000000,
            }),
          (err) => err?.isUsageError === true
        );

        // Preserve first_latched_at_ms = MIN, latched_at_ms = MAX, non-clobbering reset_at_ms
        const T1 = 1765000000000;
        const T2 = T1 + 60_000;
        const R1 = T1 + 86_400_000;
        const l1 = upsertPoolLatch(db, {
          pool_id: "kimi:default",
          window_kind: "w30",
          provider: "kimi",
          reason_code: "monthly_quota_exhausted",
          source: "session_log",
          latched_at_ms: T1,
          reset_at_ms: R1,
          updated_at_ms: T1,
        });
        assert.equal(l1.first_latched_at_ms, T1);
        assert.equal(l1.reset_at_ms, R1);

        const l2 = upsertPoolLatch(db, {
          pool_id: "kimi:default",
          window_kind: "w30",
          provider: "kimi",
          reason_code: "usage_limited_run",
          source: "task_run",
          latched_at_ms: T2,
          reset_at_ms: null,
          updated_at_ms: T2,
        });
        assert.equal(l2.first_latched_at_ms, T1, "first_latched_at_ms must stay pinned to earliest hit");
        assert.equal(l2.latched_at_ms, T2);
        assert.equal(l2.reset_at_ms, R1, "null reset_at_ms must not clobber known reset_at_ms");
        assert.equal(l2.source, "task_run");

        // pool_activity monotonic MAX
        upsertPoolSuccessActivity(db, {
          pool_id: "kimi:default",
          provider: "kimi",
          last_success_at_ms: T2,
          updated_at_ms: T2,
        });
        upsertPoolSuccessActivity(db, {
          pool_id: "kimi:default",
          provider: "kimi",
          last_success_at_ms: T1,
          updated_at_ms: T1,
        });
        assert.equal(getPoolActivityMap(db).get("kimi:default").last_success_at_ms, T2);

        // Non-cooldown unavailable keeps consecutive_failures === 0; cooldown unavailable increments
        const st1 = recordCollectorResult(db, {
          provider: "copilot",
          status: "unavailable",
          error: "Copilot subscription inactive or ended",
          nowMs: T1,
          retryAtMs: 0,
          retryReason: null,
        });
        assert.equal(st1.consecutive_failures, 0);
        assert.equal(st1.retry_at_ms, 0);
        const st2 = recordCollectorResult(db, {
          provider: "copilot",
          status: "unavailable",
          error: "HTTP 403",
          nowMs: T2,
          retryAtMs: T2 + 60_000,
          retryReason: "http_403",
        });
        assert.equal(st2.consecutive_failures, 1);

        assert.equal(listActivePoolLatches(db).length, 1);
        assert.equal(clearPoolLatch(db, "kimi:default", { windowKind: "30d" }), 1);
        assert.equal(listActivePoolLatches(db).length, 0);
      });
    });
  });

  // 23. Passive session-log exhaustion error & recovery detection + zero-PII inspection
  await runTest("session-logs: quota exhaustion classification, transient blip filter, multi-file chronological ordering, and zero-PII DB", async () => {
    await withSandbox(async ({ stateDir, homeDir, env }) => {
      const T0 = Date.parse("2026-12-06T12:00:00Z");
      const rawErrSentinel = "RAW_ERR_SECRET_URL_https://private.internal/wallet/wlt_999";
      const promptCanary = "SECRET_USER_PROMPT_NEVER_STORE_999";

      // Strictly honors explicit homeDir without leaking to ambient PI_CODING_AGENT_DIR
      const ambientDir = path.join(homeDir, "ambient-other");
      fs.mkdirSync(path.join(ambientDir, "sessions"), { recursive: true });
      fs.writeFileSync(path.join(ambientDir, "sessions", "ignore.jsonl"), "{}\n");
      const prevPiDir = process.env.PI_CODING_AGENT_DIR;
      process.env.PI_CODING_AGENT_DIR = ambientDir;
      try {
        assert.equal(discoverSessionFiles(homeDir).length, 0);
      } finally {
        if (prevPiDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = prevPiDir;
      }

      // Classification unit assertions
      assert.deepEqual(
        classifyQuotaErrorText('429 {"type":"exceeded_current_quota_error","message":"You\'ve reached your monthly usage limit for this billing cycle"}'),
        { window_kind: "w30", reason_code: "monthly_quota_exhausted" }
      );
      assert.deepEqual(
        classifyQuotaErrorText("Your weekly usage limit has been reached"),
        { window_kind: "w7", reason_code: "weekly_quota_exhausted" }
      );
      assert.deepEqual(
        classifyQuotaErrorText('{"error":{"code":"usage_limit_reached","message":"5-hour window exceeded"}}'),
        { window_kind: "w5", reason_code: "window_5h_exhausted" }
      );
      assert.deepEqual(
        classifyQuotaErrorText("insufficient_balance on prepaid account"),
        { window_kind: "w30", reason_code: "insufficient_quota" }
      );
      assert.equal(classifyQuotaErrorText("503 Service Unavailable upstream"), null);
      assert.equal(classifyQuotaErrorText("Error: socket hang up ECONNRESET"), null);
      assert.equal(classifyQuotaErrorText("Request timed out after 30000ms"), null);

      // Non-error assistant prose mentioning quota error strings must NOT false-positive
      const proseSig = extractLineSignals(
        "pi",
        JSON.stringify({
          type: "message",
          timestamp: new Date(T0).toISOString(),
          message: {
            role: "assistant",
            provider: "kimi-coding",
            model: "kimi-for-coding",
            stopReason: "stop",
            content: [{ type: "text", text: "We should handle exceeded_current_quota_error cleanly." }],
            usage: { input: 200, output: 45 },
          },
        })
      );
      assert.equal(proseSig.latchEvent, null);
      assert.ok(proseSig.successEvent);
      assert.equal(proseSig.telemetry.output_tokens, 45);

      const piSessDir = path.join(homeDir, ".pi", "agent", "sessions", "s1");
      const claudeSessDir = path.join(homeDir, ".claude", "projects", "p1");
      const codexSessDir = path.join(homeDir, ".codex", "sessions", "2026", "12", "06");
      fs.mkdirSync(piSessDir, { recursive: true });
      fs.mkdirSync(claudeSessDir, { recursive: true });
      fs.mkdirSync(codexSessDir, { recursive: true });

      // Out-of-order alphabetical multi-file scan:
      // File "00-newer-success.jsonl" sorts BEFORE "01-older-error.jsonl", yet has a NEWER timestamp!
      fs.writeFileSync(
        path.join(claudeSessDir, "00-newer-success.jsonl"),
        JSON.stringify({
          type: "assistant",
          timestamp: new Date(T0 + 120_000).toISOString(),
          message: {
            role: "assistant",
            model: "claude-sonnet-4-6",
            content: [{ type: "text", text: promptCanary }],
            usage: { input_tokens: 100, output_tokens: 60 },
          },
        }) + "\n"
      );
      fs.writeFileSync(
        path.join(claudeSessDir, "01-older-error.jsonl"),
        JSON.stringify({
          type: "assistant",
          timestamp: new Date(T0).toISOString(),
          isApiErrorMessage: true,
          message: {
            role: "assistant",
            model: "claude-sonnet-4-6",
            stop_reason: "error",
            content: [{ type: "text", text: `5-hour limit reached ${rawErrSentinel}` }],
            usage: { input_tokens: 0, output_tokens: 0 },
          },
        }) + "\n"
      );

      // Kimi: older success at T0, followed by TWO post-recovery 429 monthly errors + a transient 503 blip
      const kimiFile = path.join(piSessDir, "kimi-errors.jsonl");
      fs.writeFileSync(
        kimiFile,
        [
          JSON.stringify({
            type: "message",
            timestamp: new Date(T0).toISOString(),
            message: {
              role: "assistant",
              provider: "kimi-coding",
              model: "kimi-for-coding",
              stopReason: "stop",
              usage: { input: 300, output: 90 },
            },
          }),
          JSON.stringify({
            type: "message",
            timestamp: new Date(T0 + 30_000).toISOString(),
            message: {
              role: "assistant",
              provider: "kimi-coding",
              model: "kimi-for-coding",
              stopReason: "error",
              errorMessage: `503 upstream gateway timeout ${rawErrSentinel}`,
              usage: { input: 0, output: 0 },
            },
          }),
          JSON.stringify({
            type: "message",
            timestamp: new Date(T0 + 60_000).toISOString(),
            message: {
              role: "assistant",
              provider: "kimi-coding",
              model: "kimi-for-coding",
              stopReason: "error",
              errorMessage: `429 exceeded_current_quota_error ${rawErrSentinel}`,
              usage: { input: 0, output: 0 },
            },
          }),
          JSON.stringify({
            type: "message",
            timestamp: new Date(T0 + 90_000).toISOString(),
            message: {
              role: "assistant",
              provider: "kimi-coding",
              model: "kimi-for-coding",
              stopReason: "error",
              errorMessage: `429 exceeded_current_quota_error retry ${rawErrSentinel}`,
              usage: { input: 0, output: 0 },
            },
          }),
        ].join("\n") + "\n"
      );

      // Codex weekly quota error with zero tokens
      fs.writeFileSync(
        path.join(codexSessDir, "codex-err.jsonl"),
        [
          JSON.stringify({
            type: "turn_context",
            timestamp: new Date(T0).toISOString(),
            payload: { model: "gpt-5.3-codex" },
          }),
          JSON.stringify({
            type: "event_msg",
            timestamp: new Date(T0 + 45_000).toISOString(),
            payload: {
              type: "error",
              message: `Weekly usage limit reached ${rawErrSentinel}`,
            },
          }),
        ].join("\n") + "\n"
      );

      await withQuotaStore(stateDir, (db) => {
        const res = syncSessionLogs({ db, homeDir, env, now: () => T0 + 200_000 });
        // Only the 2 successful turns (claude + kimi) enter session_telemetry; zero-token error rows are excluded!
        assert.equal(res.rows_added, 2);
        const zeroTokRows = db
          .prepare("SELECT COUNT(*) AS cnt FROM session_telemetry WHERE output_tokens = 0")
          .get().cnt;
        assert.equal(zeroTokRows, 0, "Zero-token error rows must never enter session_telemetry");

        const latches = listActivePoolLatches(db);
        assert.equal(latches.some((l) => l.pool_id === "claude:default"), false, "Older error before newer success must not latch");

        const kimiLatch = latches.find((l) => l.pool_id === "kimi:default");
        assert.ok(kimiLatch);
        assert.equal(kimiLatch.window_kind, "w30");
        assert.equal(kimiLatch.reason_code, "monthly_quota_exhausted");
        assert.equal(kimiLatch.source, "session_log");
        assert.equal(kimiLatch.first_latched_at_ms, T0 + 60_000);
        assert.equal(kimiLatch.latched_at_ms, T0 + 90_000);

        const codexLatch = latches.find((l) => l.pool_id === "codex:default");
        assert.ok(codexLatch);
        assert.equal(codexLatch.window_kind, "w7");
        assert.equal(codexLatch.reason_code, "weekly_quota_exhausted");

        // Append a new repeated 429 to kimiFile and verify first_latched_at_ms stays T0 + 60_000
        fs.appendFileSync(
          kimiFile,
          JSON.stringify({
            type: "message",
            timestamp: new Date(T0 + 150_000).toISOString(),
            message: {
              role: "assistant",
              provider: "kimi-coding",
              model: "kimi-for-coding",
              stopReason: "error",
              errorMessage: `429 exceeded_current_quota_error ${rawErrSentinel}`,
              usage: { input: 0, output: 0 },
            },
          }) + "\n"
        );
        syncSessionLogs({ db, homeDir, env, now: () => T0 + 210_000 });
        const kimiLatchAfter = listActivePoolLatches(db, { poolId: "kimi:default" })[0];
        assert.equal(kimiLatchAfter.first_latched_at_ms, T0 + 60_000);
        assert.equal(kimiLatchAfter.latched_at_ms, T0 + 150_000);

        // Append a newer output_tokens > 0 turn -> auto-clears stale Kimi latch
        fs.appendFileSync(
          kimiFile,
          JSON.stringify({
            type: "message",
            timestamp: new Date(T0 + 180_000).toISOString(),
            message: {
              role: "assistant",
              provider: "kimi-coding",
              model: "kimi-for-coding",
              stopReason: "stop",
              usage: { input: 200, output: 30 },
            },
          }) + "\n"
        );
        syncSessionLogs({ db, homeDir, env, now: () => T0 + 220_000 });
        assert.equal(listActivePoolLatches(db, { poolId: "kimi:default" }).length, 0);
        assert.equal(getPoolActivityMap(db).get("kimi:default").last_success_at_ms, T0 + 180_000);
      });

      assertDbFreeOfStrings(stateDir, [rawErrSentinel, promptCanary, "private.internal", "wlt_999", ...DECOY_SECRETS]);
    });
  });

  // 24. Sit-Down Effect E2E, auto syncSessionLogs throttle, clamping, auto-clear, Kimi/Copilot adapter fixes
  await runTest("latch overlay: Kimi Sit-Down Effect E2E, auto syncLogs, clamping, auto-clear, and Copilot subscription_ended", async () => {
    // 24a. Kimi untouched 5h -> win_5h_inactive=1, limit_month_code, boolean has_positive_booster PII-free
    const untouchedKimi = mapKimiUsagePayload({
      usage: { limit: 100, remaining: 100, used: 0, resetTime: "2026-12-13T00:00:00Z" },
      limits: [
        {
          window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
          detail: { limit: 100, remaining: 100, resetTime: "2026-12-06T21:00:00Z" },
        },
      ],
      usages: {
        limit_5h: { used_ratio: 0, reset_time: "2026-12-06T21:00:00Z" },
        limit_month_code: { used_ratio: 0.25, reset_time: "2027-01-01T00:00:00Z" },
      },
      booster_wallet: {
        userId: "usr_secret_booster",
        id: "wlt_secret_booster",
        balance: { amountLeft: 12.5 },
      },
    });
    assert.equal(untouchedKimi.w5.inactive, 1);
    assert.equal(untouchedKimi.w5.reset_at_ms, null);
    assert.equal(untouchedKimi.w30.rem_pct, 75);
    assert.equal(untouchedKimi.hasPositiveBooster, true);
    assert.equal(JSON.stringify(untouchedKimi).includes("usr_secret_booster"), false);

    // 24b. Copilot subscription_ended -> status: unavailable, consecutive_failures === 0
    const subEndedPayload = {
      login: "octo-ended",
      access_type_sku: "subscription_ended",
      copilot_plan: "individual",
    };
    const parsedSubEnded = parseCopilotUserPayload(subEndedPayload);
    assert.equal(parsedSubEnded.ok, false);
    assert.equal(parsedSubEnded.status, "unavailable");
    assert.equal(parsedSubEnded.noCooldown, true);
    assert.equal(parsedSubEnded.error, "Copilot subscription inactive or ended");

    await withSandbox(async ({ stateDir, env }) => {
      const T0 = Date.parse("2026-12-06T16:00:00Z");
      let clock = T0;

      // Test Copilot subscription_ended across repeated --fresh collectQuota polls
      const copilotOnlyAdapters = {
        antigravity: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        claude: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        codex: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        deepseek: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        kimi: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        openrouter: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        copilot: (ctx) =>
          collectCopilotGh({
            env: ctx.env,
            now: ctx.now,
            previousFailures: ctx.previousFailures,
            runCommand: async () => ({
              code: 0,
              stdout: `HTTP/2.0 200 OK\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(subEndedPayload)}`,
              stderr: "",
              timedOut: false,
              stdoutOverflow: false,
              spawnError: null,
            }),
          }),
      };
      for (let i = 0; i < 3; i++) {
        clock += 5_000;
        const copRes = await collectQuota({
          stateDir,
          fresh: true,
          provider: "copilot",
          env,
          now: () => clock,
          adapters: copilotOnlyAdapters,
        });
        assert.equal(copRes.collectors.copilot.last_status, "unavailable");
        assert.equal(copRes.collectors.copilot.consecutive_failures, 0);
        assert.equal(copRes.collectors.copilot.retry_at_ms, 0);
        assert.equal(copRes.collectors.copilot.cooldown_active, false);
      }

      // 24c. Full Kimi Sit-Down Effect E2E using sandbox HOME Pi log + mock Kimi/Codex adapters
      await withSandbox(async ({ stateDir: e2eStateDir, homeDir: e2eHome, env: e2eEnv }) => {
        let e2eClock = T0;
        const piDir = path.join(e2eHome, ".pi", "agent", "sessions", "kimi-sitdown");
        fs.mkdirSync(piDir, { recursive: true });
        const piLog = path.join(piDir, "session.jsonl");
        const errTs = T0 - 60_000;
        fs.writeFileSync(
          piLog,
          JSON.stringify({
            type: "message",
            timestamp: new Date(errTs).toISOString(),
            message: {
              role: "assistant",
              provider: "kimi-coding",
              model: "kimi-for-coding",
              stopReason: "error",
              errorMessage:
                '429 {"error":{"type":"exceeded_current_quota_error","message":"You\'ve reached your monthly usage limit for this billing cycle"}}',
              usage: { input: 0, output: 0 },
            },
          }) + "\n"
        );

        let kimiPollCount = 0;
        const e2eAdapters = {
          antigravity: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
          claude: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
          copilot: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
          deepseek: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
          openrouter: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
          codex: async () => ({
            provider: "codex",
            status: "ok",
            retryAtMs: 0,
            snapshots: [
              {
                provider: "codex",
                pool_id: "codex:default",
                pool_label: "Codex",
                source_tier: "tier1_native",
                precision: "exact",
                w5: { rem_pct: 82, reset_at_ms: e2eClock + 2 * 3600_000, window_mins: 300, inactive: 0 },
                w7: { rem_pct: 90, reset_at_ms: e2eClock + 4 * 86_400_000, window_mins: 10080, inactive: 0 },
                w30: null,
                raw_status: "ok",
              },
            ],
          }),
          kimi: async () => {
            kimiPollCount++;
            return collectKimi({
              env: { ...e2eEnv, KIMI_CODE_API_KEY: "sk-kimi-e2e-test-key" },
              now: () => e2eClock,
              fetchImpl: async () =>
                new Response(
                  JSON.stringify({
                    usage: { limit: 100, remaining: 100, used: 0, resetTime: new Date(e2eClock + 6 * 86_400_000).toISOString() },
                    limits: [
                      {
                        window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
                        detail: { limit: 100, remaining: 100, used: 0, resetTime: new Date(e2eClock + 5 * 3600_000).toISOString() },
                      },
                    ],
                    // Even positive booster_wallet must NOT auto-clear monthly exhaustion without inference recovery
                    booster_wallet: { userId: "usr_e2e_secret", balance: { amountLeft: 5.0 } },
                  }),
                  { status: 200 }
                ),
            });
          },
        };

        // First collect with adapters injected and syncLogs NOT passed -> Hermetic Test Guard skips scanning $HOME!
        const guardedRes = await collectQuota({
          stateDir: e2eStateDir,
          fresh: true,
          env: e2eEnv,
          now: () => e2eClock,
          adapters: e2eAdapters,
        });
        assert.equal(
          guardedRes.pools.find((p) => p.pool_id === "kimi:default").w5.rem_pct,
          100,
          "Injecting mock adapters without syncLogs:true must skip $HOME scanning"
        );
        assert.equal(guardedRes.pools.find((p) => p.pool_id === "kimi:default").win_5h_inactive, 1);

        // Now collect with syncLogs: true, homeDir: e2eHome -> auto-syncs Pi error log & clamps Kimi to 0%!
        const latchedRes = await collectQuota({
          stateDir: e2eStateDir,
          fresh: true,
          env: e2eEnv,
          now: () => e2eClock,
          adapters: e2eAdapters,
          syncLogs: true,
          homeDir: e2eHome,
        });
        const kimiLatched = latchedRes.pools.find((p) => p.pool_id === "kimi:default");
        assert.equal(kimiLatched.w5.rem_pct, 0);
        assert.equal(kimiLatched.w7.rem_pct, 0);
        assert.equal(kimiLatched.w30.rem_pct, 0);
        assert.equal(kimiLatched.win_5h_inactive, 0);
        assert.equal(kimiLatched.exhaustion_latch.active, true);
        assert.equal(kimiLatched.exhaustion_latch.window_kind, "w30");
        assert.equal(kimiLatched.exhaustion_latch.reason_code, "monthly_quota_exhausted");
        assert.equal(kimiLatched.extra.has_positive_booster, true);

        // Repeat fresh: true poll 2 hours later -> Kimi /usages still says 100%/100%/null, latch MUST persist!
        e2eClock += 2 * 3600_000;
        const persistRes = await collectQuota({
          stateDir: e2eStateDir,
          fresh: true,
          env: e2eEnv,
          now: () => e2eClock,
          adapters: e2eAdapters,
          syncLogs: true,
          homeDir: e2eHome,
        });
        assert.equal(kimiPollCount, 3);
        const kimiPersisted = persistRes.pools.find((p) => p.pool_id === "kimi:default");
        assert.equal(kimiPersisted.w5.rem_pct, 0);
        assert.equal(kimiPersisted.w7.rem_pct, 0);
        assert.equal(kimiPersisted.w30.rem_pct, 0);
        assert.equal(kimiPersisted.exhaustion_latch.active, true);

        // Raw quota_snapshots row in SQLite stays uncorrupted (rem_5h_pct === 100, rem_30d_pct === null)
        await withQuotaStore(e2eStateDir, (db) => {
          const rawRow = db
            .prepare("SELECT rem_5h_pct, rem_7d_pct, rem_30d_pct FROM quota_snapshots WHERE pool_id = 'kimi:default' ORDER BY id DESC LIMIT 1")
            .get();
          assert.equal(rawRow.rem_5h_pct, 100);
          assert.equal(rawRow.rem_7d_pct, 100);
          assert.equal(rawRow.rem_30d_pct, null);
        });

        // recommendQuota never picks latched kimi:default even with preferred_agent="kimi" & allow_degrade=true
        const rec = await recommendQuota({
          stateDir: e2eStateDir,
          task_size: "M",
          task_role: "coding",
          preferred_agent: "kimi",
          allow_degrade: true,
          env: e2eEnv,
          now: () => e2eClock,
          adapters: e2eAdapters,
          syncLogs: true,
          homeDir: e2eHome,
        });
        assert.equal(rec.action, "proceed");
        assert.equal(rec.selected.pool_id, "codex:default");
        const kimiRej = rec.rejected.find((r) => r.pool_id === "kimi:default");
        assert.equal(kimiRej.gate1_status, "quota_latched");
        assert.equal(kimiRej.exhaustion_latch.reason_code, "monthly_quota_exhausted");

        // Sole-pool defer uses first_latched_at_ms + 31d
        const soleDefer = evaluateRecommendation({
          pools: [kimiPersisted],
          task_size: "M",
          task_role: "coding",
          nowMs: e2eClock,
        });
        assert.equal(soleDefer.action, "defer");
        assert.equal(soleDefer.next_safe_at_ms, errTs + 31 * 86_400_000);

        // HTTP /api/state and SSR renderDashboardHtml() reflect 0% & exclude kimi:default from Burn Priority Focus & Peak Quota
        const { port, close } = await runHttpServer({
          stateDir: e2eStateDir,
          port: 0,
          host: "127.0.0.1",
          env: e2eEnv,
          now: () => e2eClock,
          adapters: e2eAdapters,
          syncLogs: true,
          homeDir: e2eHome,
          installSignalHandlers: false,
        });
        try {
          const apiState = await fetch(`http://127.0.0.1:${port}/api/state`).then((r) => r.json());
          const apiKimi = apiState.pools.find((p) => p.pool_id === "kimi:default");
          assert.equal(apiKimi.w5.rem_pct, 0);
          assert.equal(apiKimi.w30.rem_pct, 0);
          assert.equal(apiKimi.exhaustion_latch.active, true);
          const apiRej = apiState.recommendation.rejected.find((r) => r.pool_id === "kimi:default");
          assert.equal(apiRej.gate1_status, "quota_latched");
          assert.deepEqual(apiRej.reasons, ["monthly quota exhausted (latched)"]);
          assert.equal(JSON.stringify(apiState).includes("usr_e2e_secret"), false);

          const html = await fetch(`http://127.0.0.1:${port}/`, {
            headers: { Accept: "text/html" },
          }).then((r) => r.text());
          assert.ok(html.includes("quota_latched"));
          assert.ok(html.includes("isPoolLatched"));
        } finally {
          await close();
        }

        // Throttled auto syncSessionLogs (15s throttle, bypassed on fresh: true)
        fs.appendFileSync(
          piLog,
          JSON.stringify({
            type: "message",
            timestamp: new Date(e2eClock + 1_000).toISOString(),
            message: {
              role: "assistant",
              provider: "kimi-coding",
              model: "kimi-for-coding",
              stopReason: "stop",
              usage: { input: 100, output: 25 },
            },
          }) + "\n"
        );
        e2eClock += 5_000; // < 15s throttle; fresh: false must NOT sync logs yet
        const throttledRes = await collectQuota({
          stateDir: e2eStateDir,
          fresh: false,
          env: e2eEnv,
          now: () => e2eClock,
          adapters: e2eAdapters,
          syncLogs: true,
          homeDir: e2eHome,
        });
        assert.equal(throttledRes.pools.find((p) => p.pool_id === "kimi:default").exhaustion_latch.active, true);

        e2eClock += 15_000; // >= 15s throttle; syncSessionLogs runs & clears latch via newer output_tokens > 0
        const unlatchedRes = await collectQuota({
          stateDir: e2eStateDir,
          fresh: false,
          env: e2eEnv,
          now: () => e2eClock,
          adapters: e2eAdapters,
          syncLogs: true,
          homeDir: e2eHome,
        });
        const kimiCleared = unlatchedRes.pools.find((p) => p.pool_id === "kimi:default");
        assert.equal(kimiCleared.exhaustion_latch, undefined);
        assert.equal(kimiCleared.w5.rem_pct, 100);
        assert.equal(kimiCleared.win_5h_inactive, 1);

        // 24e. applyPoolLatches: nested clamping (w7, w5), window expiry, and Tier-1 recovery (w5/w7 only)
        await withQuotaStore(e2eStateDir, (db) => {
          const baseSnap = {
            provider: "codex",
            pool_id: "codex:default",
            pool_label: "Codex",
            source_tier: "tier1_native",
            precision: "exact",
            w5: { rem_pct: 90, reset_at_ms: e2eClock + 3 * 3600_000, window_mins: 300, inactive: 0 },
            w7: { rem_pct: 80, reset_at_ms: e2eClock + 3 * 86_400_000, window_mins: 10080, inactive: 0 },
            w30: { rem_pct: 70, reset_at_ms: e2eClock + 20 * 86_400_000, window_mins: 43200, inactive: 0 },
            raw_status: "ok",
            captured_at_ms: e2eClock,
          };

          // w7 latch clamps w7 & w5 while leaving w30 at 70%
          upsertPoolLatch(db, {
            pool_id: "codex:default",
            window_kind: "w7",
            provider: "codex",
            reason_code: "weekly_quota_exhausted",
            source: "manual",
            latched_at_ms: e2eClock,
            reset_at_ms: e2eClock + 2 * 86_400_000,
            updated_at_ms: e2eClock,
          });
          const clamped7 = applyPoolLatches(db, [baseSnap], e2eClock + 1000)[0];
          assert.equal(clamped7.w5.rem_pct, 0);
          assert.equal(clamped7.w7.rem_pct, 0);
          assert.equal(clamped7.w30.rem_pct, 70);

          // Tier-1 recovery clears w7 when captured > +60s, rem_pct > 0, and reset_at_ms advanced
          const recoveredSnap = {
            ...baseSnap,
            captured_at_ms: e2eClock + 120_000,
            w7: { rem_pct: 100, reset_at_ms: e2eClock + 9 * 86_400_000, window_mins: 10080, inactive: 0 },
          };
          const recovered7 = applyPoolLatches(db, [recoveredSnap], e2eClock + 120_000)[0];
          assert.equal(recovered7.exhaustion_latch, undefined);
          assert.equal(recovered7.w7.rem_pct, 100);

          // Window expiry auto-clear
          upsertPoolLatch(db, {
            pool_id: "codex:default",
            window_kind: "w5",
            provider: "codex",
            reason_code: "window_5h_exhausted",
            source: "manual",
            latched_at_ms: e2eClock,
            reset_at_ms: null,
            updated_at_ms: e2eClock,
          });
          const expired = applyPoolLatches(db, [baseSnap], e2eClock + 5 * 3_600_000 + 1)[0];
          assert.equal(expired.exhaustion_latch, undefined);
        });
      });
    });
  });

  // 25. CLI `quota latch list|clear`, `quota record finish --window|--reset-at`, & MCP `quota_record_run`
  await runTest("cli & mcp latches: quota latch list|clear, record finish --window/--reset-at, and MCP round-trip", async () => {
    await withSandbox(async ({ binDir, env }) => {
      // CLI parsing checks
      assert.equal(parseQuotaArgs(["latch", "list", "--json"]).command, "latch");
      assert.deepEqual(parseQuotaArgs(["latch", "clear", "kimi:default", "--window", "30d", "--json"]), {
        command: "latch",
        flags: { action: "clear", poolId: "kimi:default", windowKind: "w30", json: true },
      });
      assert.throws(() => parseQuotaArgs(["latch", "clear"]), (err) => err?.isUsageError === true);
      assert.throws(() => parseQuotaArgs(["record", "finish", "--run-id", "r1", "--outcome", "usage_limited", "--window", "99d"]), (err) => err?.isUsageError === true);

      // Mock pi + kimi /usages returning w5=100%, w7=100%, w30=null
      writeExecutable(
        path.join(binDir, "pi"),
        `#!/usr/bin/env bash
if [ "\${1:-}" = "auth" ] && [ "\${2:-}" = "check" ]; then
  echo '{"status":"ready","authType":"oauth"}'
  exit 0
fi
if [ "\${1:-}" = "auth" ] && [ "\${2:-}" = "print-bearer-token" ]; then
  echo "mock-kimi-cli-latch-token"
  exit 0
fi
exit 1
`
      );
      const mockSrv = http.createServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            usage: { limit: 100, remaining: 100, resetTime: new Date(Date.now() + 5 * 86_400_000).toISOString() },
            limits: [
              {
                window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
                detail: { limit: 100, remaining: 100, resetTime: new Date(Date.now() + 3 * 3600_000).toISOString() },
              },
            ],
          })
        );
      });
      await new Promise((r) => mockSrv.listen(0, "127.0.0.1", r));
      const mockPort = mockSrv.address().port;
      const cliEnv = { ...env, KIMI_CODE_BASE_URL: `http://127.0.0.1:${mockPort}` };

      try {
        // Start & finish run with --outcome usage_limited (omitting --window -> infers w30 because w5/w7 > 0%)
        await execFileAsync(
          QUOTA_BIN,
          [
            "record",
            "start",
            "--run-id",
            "run-ul-cli-1",
            "--size",
            "M",
            "--role",
            "coding",
            "--pool",
            "kimi:default",
            "--model",
            "kimi-for-coding",
            "--json",
          ],
          { env: cliEnv, encoding: "utf8" }
        );
        const { stdout: finOut } = await execFileAsync(
          QUOTA_BIN,
          [
            "record",
            "finish",
            "--run-id",
            "run-ul-cli-1",
            "--outcome",
            "usage_limited",
            "--reset-at",
            "2027-01-01T00:00:00Z",
            "--json",
          ],
          { env: cliEnv, encoding: "utf8" }
        );
        const finJson = JSON.parse(finOut);
        assert.equal(finJson.latch.window_kind, "w30");
        assert.equal(finJson.latch.reason_code, "usage_limited_run");
        assert.equal(finJson.latch.source, "task_run");
        assert.equal(finJson.latch.reset_at_ms, Date.parse("2027-01-01T00:00:00Z"));

        const { stdout: listOut } = await execFileAsync(QUOTA_BIN, ["latch", "list", "--json"], {
          env: cliEnv,
          encoding: "utf8",
        });
        const listJson = JSON.parse(listOut);
        assert.equal(listJson.latches.length, 1);
        assert.equal(listJson.latches[0].pool_id, "kimi:default");

        const { stdout: statusOut } = await execFileAsync(
          QUOTA_BIN,
          ["status", "--provider", "kimi", "--json"],
          { env: cliEnv, encoding: "utf8" }
        );
        const statusJson = JSON.parse(statusOut);
        assert.equal(statusJson.pools[0].w5.rem_pct, 0);
        assert.equal(statusJson.pools[0].w30.rem_pct, 0);
        assert.equal(statusJson.pools[0].exhaustion_latch.active, true);

        const { stdout: clearOut } = await execFileAsync(
          QUOTA_BIN,
          ["latch", "clear", "kimi:default", "--window", "30d", "--json"],
          { env: cliEnv, encoding: "utf8" }
        );
        assert.equal(JSON.parse(clearOut).cleared, 1);

        // Zero-token success must NOT clear an active latch; positive-token success DOES clear it
        await execFileAsync(
          QUOTA_BIN,
          [
            "record",
            "start",
            "--run-id",
            "run-ul-cli-2",
            "--size",
            "S",
            "--role",
            "fast",
            "--pool",
            "kimi:default",
            "--model",
            "kimi-for-coding",
            "--json",
          ],
          { env: cliEnv, encoding: "utf8" }
        );
        await execFileAsync(
          QUOTA_BIN,
          [
            "record",
            "finish",
            "--run-id",
            "run-ul-cli-2",
            "--outcome",
            "usage_limited",
            "--window",
            "7d",
            "--json",
          ],
          { env: cliEnv, encoding: "utf8" }
        );
        await execFileAsync(
          QUOTA_BIN,
          [
            "record",
            "start",
            "--run-id",
            "run-ok-zero-tok",
            "--size",
            "S",
            "--role",
            "fast",
            "--pool",
            "kimi:default",
            "--model",
            "kimi-for-coding",
            "--json",
          ],
          { env: cliEnv, encoding: "utf8" }
        );
        await execFileAsync(
          QUOTA_BIN,
          [
            "record",
            "finish",
            "--run-id",
            "run-ok-zero-tok",
            "--outcome",
            "success",
            "--total-tokens",
            "0",
            "--json",
          ],
          { env: cliEnv, encoding: "utf8" }
        );
        const afterZero = JSON.parse(
          (await execFileAsync(QUOTA_BIN, ["latch", "list", "--json"], { env: cliEnv, encoding: "utf8" })).stdout
        );
        assert.equal(afterZero.latches.length, 1, "total_tokens=0 success must not clear latch");

        await execFileAsync(
          QUOTA_BIN,
          [
            "record",
            "start",
            "--run-id",
            "run-ok-pos-tok",
            "--size",
            "S",
            "--role",
            "fast",
            "--pool",
            "kimi:default",
            "--model",
            "kimi-for-coding",
            "--json",
          ],
          { env: cliEnv, encoding: "utf8" }
        );
        const { stdout: posFinOut } = await execFileAsync(
          QUOTA_BIN,
          [
            "record",
            "finish",
            "--run-id",
            "run-ok-pos-tok",
            "--outcome",
            "success",
            "--total-tokens",
            "250",
            "--json",
          ],
          { env: cliEnv, encoding: "utf8" }
        );
        assert.equal(JSON.parse(posFinOut).latches_cleared, 1);
      } finally {
        await new Promise((r) => mockSrv.close(r));
      }
    });

    // Stdio & HTTP MCP quota_record_run round-trip in an isolated sandbox clock
    await withSandbox(async ({ stateDir, env }) => {
      const T0 = Date.parse("2026-12-06T18:00:00Z");
      const mcpAdapters = {
        antigravity: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        claude: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        codex: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        copilot: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        deepseek: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        openrouter: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        kimi: async () => ({
          provider: "kimi",
          status: "ok",
          snapshots: [
            {
              provider: "kimi",
              pool_id: "kimi:default",
              pool_label: "Kimi Code",
              source_tier: "tier1_native",
              precision: "exact",
              w5: { rem_pct: 100, reset_at_ms: T0 + 3600_000, window_mins: 300, inactive: 0 },
              w7: { rem_pct: 100, reset_at_ms: T0 + 86_400_000, window_mins: 10080, inactive: 0 },
              w30: null,
              raw_status: "ok",
            },
          ],
        }),
      };
      const mcpStart = await handleMcpMessage(
        {
          jsonrpc: "2.0",
          id: 901,
          method: "tools/call",
          params: {
            name: "quota_record_run",
            arguments: {
              phase: "start",
              run_id: "mcp-ul-1",
              task_size: "M",
              task_role: "coding",
              pool_id: "kimi:default",
              model_id: "kimi-for-coding",
            },
          },
        },
        { stateDir, env, now: () => T0, adapters: mcpAdapters }
      );
      assert.equal(JSON.parse(mcpStart.result.content[0].text).phase, "start");

      const mcpFinish = await handleMcpMessage(
        {
          jsonrpc: "2.0",
          id: 902,
          method: "tools/call",
          params: {
            name: "quota_record_run",
            arguments: {
              phase: "finish",
              run_id: "mcp-ul-1",
              outcome: "usage_limited",
              window_kind: "30d",
              reset_at: "2027-01-15T00:00:00Z",
            },
          },
        },
        { stateDir, env, now: () => T0 + 5_000, adapters: mcpAdapters }
      );
      const mcpFinPayload = JSON.parse(mcpFinish.result.content[0].text);
      assert.equal(mcpFinPayload.latch.window_kind, "w30");
      assert.equal(mcpFinPayload.latch.reason_code, "usage_limited_run");

      const { port: httpPort, close: closeHttp } = await runHttpServer({
        stateDir,
        port: 0,
        host: "127.0.0.1",
        env,
        now: () => T0 + 10_000,
        adapters: mcpAdapters,
        installSignalHandlers: false,
      });
      try {
        const httpStart = await fetch(`http://127.0.0.1:${httpPort}/mcp`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 903,
            method: "tools/call",
            params: {
              name: "quota_record_run",
              arguments: {
                phase: "start",
                run_id: "http-mcp-ok-1",
                task_size: "S",
                task_role: "fast",
                pool_id: "kimi:default",
                model_id: "kimi-for-coding",
              },
            },
          }),
        }).then((r) => r.json());
        assert.equal(JSON.parse(httpStart.result.content[0].text).phase, "start");

        const httpFin = await fetch(`http://127.0.0.1:${httpPort}/mcp`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 904,
            method: "tools/call",
            params: {
              name: "quota_record_run",
              arguments: {
                phase: "finish",
                run_id: "http-mcp-ok-1",
                outcome: "success",
                total_tokens: 120,
              },
            },
          }),
        }).then((r) => r.json());
        assert.equal(JSON.parse(httpFin.result.content[0].text).latches_cleared, 1);
      } finally {
        await closeHttp();
      }
    });
  });

  // 26. Round 1 Audit Regressions: raw calibration/inference, multi-latch next_safe_at, atomic cursors, symlink/env isolation, canonical persistence, UI Reset card is-blk
  await runTest("audit-round1: raw run calibration/inference, multi-latch next_safe_at, atomic log cursors, fail-closed/symlink isolation, canonical allowlists, UI Reset is-blk", async () => {
    const T0 = Date.parse("2026-12-06T20:00:00Z");
    const H = 3_600_000;

    // 1. Raw native observations in recordRunStart / recordRunFinish (calibration & usage_limited window inference)
    await withSandbox(async ({ stateDir, env }) => {
      const nativeState = { kimi5: 80, kimi7: 70, codex5: 0, codex7: 60 };
      const rawAdapters = {
        antigravity: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        claude: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        copilot: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        deepseek: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        openrouter: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        kimi: async () => ({
          provider: "kimi",
          status: "ok",
          snapshots: [
            {
              provider: "kimi",
              pool_id: "kimi:default",
              pool_label: "Kimi Code",
              source_tier: "tier1_native",
              precision: "exact",
              w5: { rem_pct: nativeState.kimi5, reset_at_ms: T0 + 2 * H, window_mins: 300, inactive: 0 },
              w7: { rem_pct: nativeState.kimi7, reset_at_ms: T0 + 48 * H, window_mins: 10080, inactive: 0 },
              w30: null,
              raw_status: "ok",
            },
          ],
        }),
        codex: async () => ({
          provider: "codex",
          status: "ok",
          snapshots: [
            {
              provider: "codex",
              pool_id: "codex:default",
              pool_label: "Codex",
              source_tier: "tier1_native",
              precision: "exact",
              w5: { rem_pct: nativeState.codex5, reset_at_ms: T0 + H, window_mins: 300, inactive: 0 },
              w7: { rem_pct: nativeState.codex7, reset_at_ms: T0 + 24 * H, window_mins: 10080, inactive: 0 },
              w30: null,
              raw_status: "ok",
            },
          ],
        }),
      };

      // Pre-seed w30 latch before start while native stays at 80%
      await withQuotaStore(stateDir, (db) => {
        upsertPoolLatch(db, {
          pool_id: "kimi:default",
          window_kind: "w30",
          provider: "kimi",
          reason_code: "monthly_quota_exhausted",
          source: "session_log",
          latched_at_ms: T0 - 10_000,
          reset_at_ms: T0 + 10 * H,
          updated_at_ms: T0 - 10_000,
        });
      });

      const s1 = await recordRunStart({
        stateDir,
        run_id: "raw-calib-1",
        task_size: "M",
        task_role: "coding",
        pool_id: "kimi:default",
        model_id: "kimi-for-coding",
        env,
        now: () => T0,
        adapters: rawAdapters,
      });
      assert.equal(s1.run.pre_rem_5h_pct, 80, "recordRunStart must use raw native w5=80%, not latched 0%");
      assert.equal(s1.run.pre_rem_7d_pct, 70);

      const f1 = await recordRunFinish({
        stateDir,
        run_id: "raw-calib-1",
        outcome: "success",
        total_tokens: 0,
        env,
        now: () => T0 + 2_000,
        adapters: rawAdapters,
        syncLogs: false,
      });
      assert.equal(f1.run.post_rem_5h_pct, 80, "recordRunFinish must use raw native w5=80%, not latched 0%");
      assert.equal(f1.run.delta_5h_pct, 0);
      assert.equal(f1.window_crossed, 0);

      // Start unlatched at 80%, latch mid-run, finish success -> still delta=0 (no bogus 80-pt P75!)
      await withQuotaStore(stateDir, (db) => clearPoolLatch(db, "kimi:default"));
      await recordRunStart({
        stateDir,
        run_id: "raw-calib-2",
        task_size: "M",
        task_role: "coding",
        pool_id: "kimi:default",
        model_id: "kimi-for-coding",
        env,
        now: () => T0 + 3_000,
        adapters: rawAdapters,
      });
      await withQuotaStore(stateDir, (db) => {
        upsertPoolLatch(db, {
          pool_id: "kimi:default",
          window_kind: "w30",
          provider: "kimi",
          reason_code: "monthly_quota_exhausted",
          source: "session_log",
          latched_at_ms: T0 + 4_000,
          reset_at_ms: T0 + 10 * H,
          updated_at_ms: T0 + 4_000,
        });
      });
      const f2 = await recordRunFinish({
        stateDir,
        run_id: "raw-calib-2",
        outcome: "success",
        total_tokens: 150,
        env,
        now: () => T0 + 5_000,
        adapters: rawAdapters,
        syncLogs: false,
      });
      assert.equal(f2.run.post_rem_5h_pct, 80);
      assert.equal(f2.run.delta_5h_pct, 0);
      await withQuotaStore(stateDir, (db) => {
        const cal = calibratePoolTaskDelta(db, "kimi:default", "M", T0 + 6_000);
        assert.equal(cal.p75.w5, 0, "P75 calibration must not be polluted by synthetic latch zeroes");
      });

      // usage_limited window inference uses raw observations even when an existing latch is active:
      // (a) existing w7 latch on codex while native w5=0, w7=60 -> infers w5 (not w7)
      await withQuotaStore(stateDir, (db) => {
        upsertPoolLatch(db, {
          pool_id: "codex:default",
          window_kind: "w7",
          provider: "codex",
          reason_code: "weekly_quota_exhausted",
          source: "manual",
          latched_at_ms: T0,
          reset_at_ms: T0 + 24 * H,
          updated_at_ms: T0,
        });
      });
      await recordRunStart({
        stateDir,
        run_id: "raw-infer-codex",
        task_size: "S",
        task_role: "coding",
        pool_id: "codex:default",
        model_id: "gpt-5.3-codex",
        env,
        now: () => T0 + 10_000,
        adapters: rawAdapters,
      });
      const infCodex = await recordRunFinish({
        stateDir,
        run_id: "raw-infer-codex",
        outcome: "usage_limited",
        env,
        now: () => T0 + 11_000,
        adapters: rawAdapters,
        syncLogs: false,
      });
      assert.equal(infCodex.latch.window_kind, "w5", "Must infer w5 from raw w5=0 even under existing w7 latch");

      // (b) existing w7 latch on kimi while native w5=80, w7=90 -> infers w30 (not w7!)
      await withQuotaStore(stateDir, (db) => {
        upsertPoolLatch(db, {
          pool_id: "kimi:default",
          window_kind: "w7",
          provider: "kimi",
          reason_code: "weekly_quota_exhausted",
          source: "manual",
          latched_at_ms: T0 + 12_000,
          reset_at_ms: T0 + 24 * H,
          updated_at_ms: T0 + 12_000,
        });
      });
      await recordRunStart({
        stateDir,
        run_id: "raw-infer-kimi",
        task_size: "M",
        task_role: "coding",
        pool_id: "kimi:default",
        model_id: "kimi-for-coding",
        env,
        now: () => T0 + 13_000,
        adapters: rawAdapters,
      });
      const infKimi = await recordRunFinish({
        stateDir,
        run_id: "raw-infer-kimi",
        outcome: "usage_limited",
        env,
        now: () => T0 + 14_000,
        adapters: rawAdapters,
        syncLogs: false,
      });
      assert.equal(infKimi.latch.window_kind, "w30", "Must infer w30 when raw w5=80 and w7=90 despite active w7 latch");
    });

    // 2. next_safe_at across multiple surviving latches, independently failing native windows, and cooldowns + UI Reset is-blk
    await withSandbox(async ({ stateDir, env }) => {
      const baseKimi = {
        provider: "kimi",
        pool_id: "kimi:default",
        pool_label: "Kimi Code",
        source_tier: "tier1_native",
        precision: "exact",
        w5: { rem_pct: 90, reset_at_ms: T0 + 2 * H, window_mins: 300, inactive: 0 },
        w7: { rem_pct: 85, reset_at_ms: T0 + 48 * H, window_mins: 10080, inactive: 0 },
        w30: null,
        raw_status: "ok",
        captured_at_ms: T0,
        fetched_at_ms: T0,
      };
      await withQuotaStore(stateDir, (db) => {
        // w30 latch expires in 1h (primary for display), while surviving w7 latch expires in 8h
        upsertPoolLatch(db, {
          pool_id: "kimi:default",
          window_kind: "w30",
          provider: "kimi",
          reason_code: "monthly_quota_exhausted",
          source: "session_log",
          latched_at_ms: T0 - 1_000,
          reset_at_ms: T0 + H,
          updated_at_ms: T0 - 1_000,
        });
        upsertPoolLatch(db, {
          pool_id: "kimi:default",
          window_kind: "w7",
          provider: "kimi",
          reason_code: "weekly_quota_exhausted",
          source: "manual",
          latched_at_ms: T0 - 500,
          reset_at_ms: T0 + 8 * H,
          updated_at_ms: T0 - 500,
        });

        const overlaid = applyPoolLatches(db, [baseKimi], T0)[0];
        assert.equal(overlaid.exhaustion_latch.window_kind, "w30");
        assert.equal(overlaid.exhaustion_latch.max_effective_reset_at_ms, T0 + 8 * H);
        assert.equal(overlaid.exhaustion_latch.active_latches.length, 2);

        const recMultiLatch = evaluateRecommendation({
          pools: [overlaid],
          task_size: "M",
          task_role: "coding",
          nowMs: T0,
        });
        assert.equal(recMultiLatch.action, "defer");
        assert.equal(
          recMultiLatch.next_safe_at_ms,
          T0 + 8 * H,
          "next_safe_at must use MAX across all surviving latches (8h), not shorter w30 latch (1h)"
        );

        // Now remove w7 latch and test latch expiring in 1h + independently failing native w7 (1% < 2.5% req) resetting in 8h
        clearPoolLatch(db, "kimi:default", { windowKind: "w7" });
        const failingNativePool = {
          ...baseKimi,
          w7: { rem_pct: 1, reset_at_ms: T0 + 8 * H, window_mins: 10080, inactive: 0 },
        };
        const overlaidNativeFail = applyPoolLatches(db, [failingNativePool], T0)[0];
        assert.equal(overlaidNativeFail.exhaustion_latch.native_windows.w7.rem_pct, 1);
        const recNativeFail = evaluateRecommendation({
          pools: [overlaidNativeFail],
          task_size: "M",
          task_role: "coding",
          nowMs: T0,
        });
        assert.equal(
          recNativeFail.next_safe_at_ms,
          T0 + 8 * H,
          "next_safe_at must include independently failing native window reset (8h)"
        );

        // Cooldown retry_at_ms at 4h alongside 1h latch -> 4h
        const overlaidCooldown = applyPoolLatches(db, [baseKimi], T0)[0];
        const recCooldown = evaluateRecommendation({
          pools: [overlaidCooldown],
          collectors: { kimi: { retry_at_ms: T0 + 4 * H } },
          task_size: "M",
          task_role: "coding",
          nowMs: T0,
        });
        assert.equal(recCooldown.next_safe_at_ms, T0 + 4 * H);

        // Re-add 8h w7 latch and verify HTTP /api/state + SSR HTML preserve max_effective_reset_at_ms, next_safe_at_ms, & Reset is-blk CSS/logic
        upsertPoolLatch(db, {
          pool_id: "kimi:default",
          window_kind: "w7",
          provider: "kimi",
          reason_code: "weekly_quota_exhausted",
          source: "manual",
          latched_at_ms: T0 - 500,
          reset_at_ms: T0 + 8 * H,
          updated_at_ms: T0 - 500,
        });
      });

      const httpAdapters = {
        antigravity: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        claude: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        codex: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        copilot: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        deepseek: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        openrouter: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        kimi: async () => ({
          provider: "kimi",
          status: "ok",
          snapshots: [baseKimi],
        }),
      };
      const { port, close } = await runHttpServer({
        stateDir,
        port: 0,
        host: "127.0.0.1",
        env,
        now: () => T0,
        adapters: httpAdapters,
        syncLogs: false,
        installSignalHandlers: false,
      });
      try {
        const apiState = await fetch(`http://127.0.0.1:${port}/api/state`).then((r) => r.json());
        const apiKimi = apiState.pools.find((p) => p.pool_id === "kimi:default");
        assert.equal(apiKimi.exhaustion_latch.max_effective_reset_at_ms, T0 + 8 * H);
        assert.equal(apiState.recommendation.next_safe_at_ms, T0 + 8 * H);

        const html = await fetch(`http://127.0.0.1:${port}/`, {
          headers: { Accept: "text/html" },
        }).then((r) => r.text());
        assert.ok(html.includes(".ev-cal-tile.is-blk"));
        assert.ok(html.includes("max_effective_reset_at_ms"));
      } finally {
        await close();
      }
    });

    // 3. Atomic cursor advancement + latch/activity reconciliation under simulated write failure
    await withSandbox(async ({ stateDir, homeDir, env }) => {
      const piSess = path.join(homeDir, ".pi", "agent", "sessions", "atomic-s");
      fs.mkdirSync(piSess, { recursive: true });
      const logFile = path.join(piSess, "atomic.jsonl");
      fs.writeFileSync(
        logFile,
        [
          JSON.stringify({
            type: "message",
            timestamp: new Date(T0).toISOString(),
            message: {
              role: "assistant",
              provider: "kimi-coding",
              model: "kimi-for-coding",
              stopReason: "stop",
              usage: { input: 100, output: 20 },
            },
          }),
          JSON.stringify({
            type: "message",
            timestamp: new Date(T0 + 10_000).toISOString(),
            message: {
              role: "assistant",
              provider: "kimi-coding",
              model: "kimi-for-coding",
              stopReason: "error",
              errorMessage: "429 exceeded_current_quota_error",
              usage: { input: 0, output: 0 },
            },
          }),
        ].join("\n") + "\n"
      );

      await withQuotaStore(stateDir, (db) => {
        db.exec(`
          CREATE TEMP TRIGGER abort_latch_write
          BEFORE INSERT ON pool_latches
          BEGIN
            SELECT RAISE(ABORT, 'simulated latch write failure');
          END;
        `);
        assert.throws(
          () => syncSessionLogs({ db, homeDir, env, now: () => T0 + 20_000 }),
          /simulated latch write failure/
        );
        assert.equal(getLogCursor(db, logFile), null, "Cursor must NOT advance when latch write fails");
        assert.equal(countTelemetryRows(db), 0, "Telemetry must roll back with cursor on failure");
        assert.equal(getPoolActivityMap(db).size, 0, "Activity must roll back on failure");
        assert.equal(listActivePoolLatches(db).length, 0);

        // Retry cleanly after clearing simulated fault
        db.exec("DROP TRIGGER temp.abort_latch_write;");
        const recovered = syncSessionLogs({ db, homeDir, env, now: () => T0 + 25_000 });
        assert.equal(recovered.rows_added, 1);
        assert.equal(recovered.latches_upserted, 1);
        assert.ok(getLogCursor(db, logFile));
        const cursorBeforeAppend = getLogCursor(db, logFile).byte_offset;

        // Mid-sync append fault on pool_activity update leaves previous cursor untouched
        fs.appendFileSync(
          logFile,
          JSON.stringify({
            type: "message",
            timestamp: new Date(T0 + 30_000).toISOString(),
            message: {
              role: "assistant",
              provider: "kimi-coding",
              model: "kimi-for-coding",
              stopReason: "stop",
              usage: { input: 50, output: 15 },
            },
          }) + "\n"
        );
        db.exec(`
          CREATE TEMP TRIGGER abort_activity_update
          BEFORE UPDATE ON pool_activity
          BEGIN
            SELECT RAISE(ABORT, 'simulated mid-sync interruption');
          END;
        `);
        assert.throws(
          () => syncSessionLogs({ db, homeDir, env, now: () => T0 + 35_000 }),
          /simulated mid-sync interruption/
        );
        assert.equal(getLogCursor(db, logFile).byte_offset, cursorBeforeAppend);
        assert.equal(countTelemetryRows(db), 1);
        assert.equal(listActivePoolLatches(db).length, 1);

        db.exec("DROP TRIGGER temp.abort_activity_update;");
        const retryAppend = syncSessionLogs({ db, homeDir, env, now: () => T0 + 40_000 });
        assert.equal(retryAppend.rows_added, 1);
        assert.equal(retryAppend.latches_cleared, 1);
        assert.equal(countTelemetryRows(db), 2);
        assert.equal(listActivePoolLatches(db).length, 0);
      });
    });

    // 4a & 4b. Fail-closed explicit env: {} / homeDir isolation & intermediate symlink component rejection
    await withSandbox(async ({ stateDir, homeDir, sandbox }) => {
      const sandboxRoot = sandbox;
      const realSess = path.join(homeDir, ".pi", "agent", "sessions", "iso");
      fs.mkdirSync(realSess, { recursive: true });
      fs.writeFileSync(
        path.join(realSess, "decoy.jsonl"),
        JSON.stringify({
          type: "message",
          timestamp: new Date(T0).toISOString(),
          message: {
            role: "assistant",
            provider: "kimi-coding",
            model: "kimi-for-coding",
            usage: { input: 100, output: 10 },
          },
        }) + "\n"
      );

      // Fail-closed: env: {} without HOME, empty string homeDir, null homeDir
      assert.deepEqual(discoverSessionFiles(undefined, { env: {} }), []);
      assert.deepEqual(discoverSessionFiles(""), []);
      assert.deepEqual(discoverSessionFiles(null), []);
      assert.deepEqual(discoverSessionFiles(null, { env: { HOME: homeDir } }), []);

      const prevEnvHome = process.env.HOME;
      const prevEnvPi = process.env.PI_CODING_AGENT_DIR;
      process.env.HOME = homeDir;
      process.env.PI_CODING_AGENT_DIR = path.join(homeDir, ".pi", "agent");
      try {
        await withQuotaStore(stateDir, (db) => {
          assert.equal(syncSessionLogs({ db, env: {} }).scanned_files, 0);
          assert.equal(syncSessionLogs({ db, homeDir: "" }).scanned_files, 0);
          assert.equal(syncSessionLogs({ db, homeDir: null }).scanned_files, 0);
        });
      } finally {
        if (prevEnvHome === undefined) delete process.env.HOME;
        else process.env.HOME = prevEnvHome;
        if (prevEnvPi === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = prevEnvPi;
      }

      // Symlinked ancestor component ($HOME/.pi and $HOME/.pi/agent) must be rejected
      const outsideTarget = path.join(sandboxRoot, "outside-pi");
      fs.mkdirSync(path.join(outsideTarget, "agent", "sessions", "leak"), { recursive: true });
      fs.writeFileSync(
        path.join(outsideTarget, "agent", "sessions", "leak", "evil.jsonl"),
        JSON.stringify({
          type: "message",
          timestamp: new Date(T0).toISOString(),
          message: {
            role: "assistant",
            provider: "kimi-coding",
            model: "kimi-for-coding",
            usage: { input: 200, output: 40 },
          },
        }) + "\n"
      );

      const symHome1 = path.join(sandboxRoot, "sym-home-1");
      fs.mkdirSync(symHome1, { recursive: true });
      fs.symlinkSync(outsideTarget, path.join(symHome1, ".pi"));
      assert.deepEqual(discoverSessionFiles(symHome1), []);

      const symHome2 = path.join(sandboxRoot, "sym-home-2");
      fs.mkdirSync(path.join(symHome2, ".pi"), { recursive: true });
      fs.symlinkSync(path.join(outsideTarget, "agent"), path.join(symHome2, ".pi", "agent"));
      assert.deepEqual(discoverSessionFiles(symHome2), []);

      // OS-level symlink ABOVE homeDir MUST continue working
      const linkAbove = path.join(sandboxRoot, "os-tmp-alias");
      fs.symlinkSync(path.dirname(homeDir), linkAbove);
      const aliasedHome = path.join(linkAbove, path.basename(homeDir));
      const discoveredViaAlias = discoverSessionFiles(aliasedHome);
      assert.equal(discoveredViaAlias.length, 1);
    });

    // 5. Strict canonical persistence allowlist (session_telemetry, log_cursors.state_json, pool_latches, pool_activity)
    await withSandbox(async ({ stateDir, homeDir, env }) => {
      assert.equal(canonicalizeTelemetryProvider("kimi-coding"), "kimi");
      assert.equal(canonicalizeTelemetryProvider("https://evil.example/tok"), "unknown");
      assert.equal(canonicalizeTelemetryModel("claude-sonnet-4-6"), "claude-sonnet-4-6");
      assert.equal(canonicalizeTelemetryModel("claude-sonnet-secret-wallet-999"), "unknown");
      assert.equal(canonicalizeTelemetryModel("user@secret.org/gpt-5"), "unknown");
      assert.equal(canonicalizeTelemetryPoolId("evil:custom", "unknown"), "unknown:default");

      const secretUrl = "https://priv.example/api?key=sk-secret-abc123";
      const secretEmail = "alice@private-corp.example";
      const secretModel = "custom-model-sk-tok-xyz";
      const piSess = path.join(homeDir, ".pi", "agent", "sessions", "canon-s");
      fs.mkdirSync(piSess, { recursive: true });
      const logFile = path.join(piSess, "rogue.jsonl");
      fs.writeFileSync(
        logFile,
        [
          JSON.stringify({
            type: "model_change",
            timestamp: new Date(T0).toISOString(),
            provider: secretUrl,
            modelId: secretModel,
          }),
          JSON.stringify({
            type: "message",
            timestamp: new Date(T0 + 1_000).toISOString(),
            message: {
              role: "assistant",
              provider: secretEmail,
              model: secretModel,
              stopReason: "stop",
              usage: { input: 100, output: 25 },
            },
          }),
          JSON.stringify({
            type: "message",
            timestamp: new Date(T0 + 2_000).toISOString(),
            message: {
              role: "assistant",
              provider: secretUrl,
              model: secretModel,
              stopReason: "error",
              errorMessage: "429 exceeded_current_quota_error",
              usage: { input: 0, output: 0 },
            },
          }),
        ].join("\n") + "\n"
      );

      await withQuotaStore(stateDir, (db) => {
        const res = syncSessionLogs({ db, homeDir, env, now: () => T0 + 10_000 });
        assert.equal(res.rows_added, 1);
        assert.equal(res.latches_upserted, 0, "Unrecognized provider error must not create latches");

        insertTelemetryRows(db, [
          {
            source: "untrusted-source",
            file_hash: "direct-canon-hash",
            line_offset: 0,
            timestamp_ms: T0 + 5_000,
            provider: secretEmail,
            model: "claude-sonnet-secret-leak-1",
            pool_id: "evil:pool",
            turns: 1,
            input_tokens: 10,
            output_tokens: 5,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            estimated_usd: 0,
          },
        ]);

        const rows = db
          .prepare("SELECT source, provider, model, pool_id FROM session_telemetry ORDER BY id ASC")
          .all();
        assert.equal(rows.length, 2);
        for (const r of rows) {
          assert.equal(r.provider, "unknown");
          assert.equal(r.model, "unknown");
          assert.equal(r.pool_id, "unknown:default");
        }
        assert.equal(rows[1].source, "unknown");

        const cursor = getLogCursor(db, logFile);
        assert.equal(cursor.state_json, null, "Unrecognized model/provider must never persist to state_json");

        assert.throws(
          () =>
            upsertPoolLatch(db, {
              pool_id: "unknown:default",
              window_kind: "w30",
              reason_code: "monthly_quota_exhausted",
              source: "manual",
              latched_at_ms: T0,
            }),
          (err) => err?.isUsageError === true
        );
        assert.throws(
          () =>
            upsertPoolLatch(db, {
              pool_id: "kimi:default",
              provider: secretEmail,
              window_kind: "w30",
              reason_code: "monthly_quota_exhausted",
              source: "manual",
              latched_at_ms: T0,
            }),
          (err) => err?.isUsageError === true
        );
        assert.throws(
          () =>
            upsertPoolSuccessActivity(db, {
              pool_id: "custom:evil",
              provider: secretEmail,
              last_success_at_ms: T0,
              updated_at_ms: T0,
            }),
          (err) => err?.isUsageError === true
        );
      });

      assertDbFreeOfStrings(stateDir, [
        secretUrl,
        secretEmail,
        secretModel,
        "priv.example",
        "sk-secret-abc123",
        "private-corp.example",
        "secret-leak",
        "untrusted-source",
        "evil:pool",
      ]);
    });
  });

  // 27. Round 2 Audit Regressions: cooldown/no-snapshot latch next_safe_at & v2->v3 historical session_telemetry canonicalization
  await runTest("audit-round2: cooldown/no-snapshot latch next_safe_at & v2->v3 historical session_telemetry canonicalization", async () => {
    const T0 = Date.parse("2026-12-06T22:00:00Z");
    const H = 3_600_000;

    // 1(a). Sole eligible pool with NO last-good snapshot, 8h w30 latch, 1h probe cooldown, plus permanently unavailable Copilot -> next_safe_at = 8h
    for (const emptyErrorSnaps of [false, true]) {
      await withSandbox(async ({ stateDir, env }) => {
        await withQuotaStore(stateDir, (db) => {
          upsertPoolLatch(db, {
            pool_id: "kimi:default",
            window_kind: "w30",
            provider: "kimi",
            reason_code: "monthly_quota_exhausted",
            source: "session_log",
            latched_at_ms: T0 - 60_000,
            reset_at_ms: T0 + 8 * H,
            updated_at_ms: T0 - 60_000,
          });
        });

        let kimiCalls = 0;
        let clock = T0;
        const cooldownAdapters = {
          antigravity: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
          claude: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
          codex: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
          deepseek: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
          openrouter: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
          copilot: async () => ({
            provider: "copilot",
            status: "unavailable",
            error: "Copilot subscription inactive or ended",
            retryAtMs: 0,
            retryReason: null,
            noCooldown: true,
            snapshots: [
              {
                provider: "copilot",
                pool_id: "copilot:premium",
                pool_label: "GitHub Copilot",
                source_tier: "tier1_native",
                precision: "exact",
                w5: null,
                w7: null,
                w30: null,
                raw_status: "unavailable",
                error_message: "Copilot subscription inactive or ended",
              },
            ],
          }),
          kimi: async () => {
            kimiCalls++;
            return {
              provider: "kimi",
              status: "error",
              error: "Kimi upstream 503",
              retryAtMs: T0 + H,
              retryReason: "http_503",
              snapshots: emptyErrorSnaps
                ? []
                : [
                    {
                      provider: "kimi",
                      pool_id: "kimi:default",
                      pool_label: "Kimi Code",
                      source_tier: "tier1_native",
                      precision: "exact",
                      w5: null,
                      w7: null,
                      w30: null,
                      raw_status: "error",
                      error_message: "Kimi upstream 503",
                    },
                  ],
            };
          },
        };

        const recInitial = await recommendQuota({
          stateDir,
          task_size: "M",
          task_role: "coding",
          env,
          now: () => clock,
          adapters: cooldownAdapters,
          syncLogs: false,
        });
        assert.equal(kimiCalls, 1);
        assert.equal(recInitial.action, "defer");
        assert.equal(
          recInitial.next_safe_at_ms,
          T0 + 8 * H,
          `Initial failed probe (emptySnaps=${emptyErrorSnaps}) must honor 8h latch over 1h cooldown`
        );

        // Repeat call during active cooldown (cached/synthesized snapshot, zero new upstream probe)
        clock = T0 + 120_000;
        const recCached = await recommendQuota({
          stateDir,
          task_size: "M",
          task_role: "coding",
          env,
          now: () => clock,
          adapters: cooldownAdapters,
          syncLogs: false,
        });
        assert.equal(kimiCalls, 1, "Cooldown must prevent second upstream probe");
        assert.equal(recCached.action, "defer");
        assert.equal(
          recCached.next_safe_at_ms,
          T0 + 8 * H,
          `Cached cooldown (emptySnaps=${emptyErrorSnaps}) must keep 8h latch over 1h cooldown`
        );

        const colCheck = await collectQuota({
          stateDir,
          env,
          now: () => clock,
          adapters: cooldownAdapters,
          syncLogs: false,
        });
        const kimiSnap = colCheck.pools.find((p) => p.pool_id === "kimi:default");
        assert.equal(kimiSnap.raw_status, "error");
        assert.equal(kimiSnap.w5, null, "Must not fabricate fake 0% windows on error snapshot");
        assert.equal(kimiSnap.exhaustion_latch.max_effective_reset_at_ms, T0 + 8 * H);
      });
    }

    // 1(b). Symmetric case: 8h probe cooldown > 1h w30 latch -> next_safe_at = 8h; Copilot subscription_ended alone -> null
    await withSandbox(async ({ stateDir, env }) => {
      await withQuotaStore(stateDir, (db) => {
        upsertPoolLatch(db, {
          pool_id: "kimi:default",
          window_kind: "w30",
          provider: "kimi",
          reason_code: "monthly_quota_exhausted",
          source: "session_log",
          latched_at_ms: T0 - 60_000,
          reset_at_ms: T0 + H,
          updated_at_ms: T0 - 60_000,
        });
      });

      const symAdapters = {
        antigravity: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        claude: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        codex: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        copilot: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        deepseek: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        openrouter: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
        kimi: async () => ({
          provider: "kimi",
          status: "error",
          error: "Kimi upstream 503",
          retryAtMs: T0 + 8 * H,
          retryReason: "http_503",
          snapshots: [
            {
              provider: "kimi",
              pool_id: "kimi:default",
              pool_label: "Kimi Code",
              source_tier: "tier1_native",
              precision: "exact",
              w5: null,
              w7: null,
              w30: null,
              raw_status: "error",
              error_message: "Kimi upstream 503",
            },
          ],
        }),
      };

      const symRec = await recommendQuota({
        stateDir,
        task_size: "M",
        task_role: "coding",
        env,
        now: () => T0,
        adapters: symAdapters,
        syncLogs: false,
      });
      assert.equal(symRec.action, "defer");
      assert.equal(
        symRec.next_safe_at_ms,
        T0 + 8 * H,
        "Symmetric cooldown (8h) exceeding latch (1h) must return 8h"
      );

      // Copilot subscription_ended alone (no latch, no cooldown) -> next_safe_at_ms = null
      const copOnly = evaluateRecommendation({
        pools: [
          {
            provider: "copilot",
            pool_id: "copilot:premium",
            pool_label: "GitHub Copilot",
            source_tier: "tier1_native",
            precision: "exact",
            w5: null,
            w7: null,
            w30: null,
            raw_status: "unavailable",
            error_message: "Copilot subscription inactive or ended",
            cooldown_active: false,
            retry_at_ms: 0,
          },
        ],
        task_size: "M",
        task_role: "coding",
        nowMs: T0,
      });
      assert.equal(copOnly.action, "defer");
      assert.equal(copOnly.next_safe_at_ms, null);
    });

    // 2. v2 -> v3 migration canonicalizes historical session_telemetry labels (including orphaned rows without JSONL files)
    await withSandbox(async ({ stateDir, homeDir, env }) => {
      const piSessDir = path.join(homeDir, ".pi", "agent", "sessions", "v2-mig");
      fs.mkdirSync(piSessDir, { recursive: true });
      const matchingLog = path.join(piSessDir, "matching.jsonl");
      const line1Json = JSON.stringify({
        type: "message",
        timestamp: new Date(T0 - 30_000).toISOString(),
        message: {
          role: "assistant",
          provider: "evil@corp.example",
          model: "local-custom-model",
          stopReason: "stop",
          usage: { input: 300, output: 75 },
        },
      });
      const line2Json = JSON.stringify({
        type: "message",
        timestamp: new Date(T0 - 10_000).toISOString(),
        message: {
          role: "assistant",
          provider: "kimi-coding",
          model: "kimi-for-coding",
          stopReason: "stop",
          usage: { input: 50, output: 15 },
        },
      });
      fs.writeFileSync(matchingLog, `${line1Json}\n${line2Json}\n`, "utf8");
      const matchingHash = crypto.createHash("sha256").update(matchingLog).digest("hex");

      const dbPath = path.join(stateDir, "quota.sqlite");
      const v2Db = new DatabaseSync(dbPath);
      v2Db.exec(`
        CREATE TABLE quota_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        INSERT INTO quota_meta (key, value) VALUES ('schema_version', '2');
        CREATE TABLE session_telemetry (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          source TEXT NOT NULL,
          file_hash TEXT NOT NULL,
          line_offset INTEGER NOT NULL,
          timestamp_ms INTEGER NOT NULL,
          provider TEXT NOT NULL,
          model TEXT NOT NULL,
          pool_id TEXT NOT NULL,
          turns INTEGER NOT NULL DEFAULT 1,
          input_tokens INTEGER NOT NULL DEFAULT 0,
          output_tokens INTEGER NOT NULL DEFAULT 0,
          cache_read_tokens INTEGER NOT NULL DEFAULT 0,
          cache_write_tokens INTEGER NOT NULL DEFAULT 0,
          estimated_usd REAL NOT NULL DEFAULT 0,
          UNIQUE(file_hash, line_offset)
        );
        INSERT INTO session_telemetry (
          source, file_hash, line_offset, timestamp_ms, provider, model, pool_id, input_tokens, output_tokens
        ) VALUES
          ('legacy-src', 'orphan-hash-1', 0, ${T0 - 120_000}, 'https://user@evil.example/api', 'local-custom-model', 'https://user@evil.example/api:default', 123, 45),
          ('pi', 'orphan-hash-2', 42, ${T0 - 60_000}, 'kimi-coding', 'alice@corp.example/secret-model', 'kimi:default', 200, 60),
          ('pi', '${matchingHash}', 0, ${T0 - 30_000}, 'evil@corp.example', 'local-custom-model', 'evil:pool', 300, 75);
        CREATE TABLE log_cursors (
          file_path TEXT PRIMARY KEY, source TEXT NOT NULL, mtime_ms INTEGER NOT NULL,
          file_size INTEGER NOT NULL DEFAULT 0, byte_offset INTEGER NOT NULL DEFAULT 0,
          state_json TEXT, updated_at_ms INTEGER NOT NULL
        );
        INSERT INTO log_cursors (
          file_path, source, mtime_ms, file_size, byte_offset, state_json, updated_at_ms
        ) VALUES ('${matchingLog.replace(/'/g, "''")}', 'pi', 1000, 50, 50, '{"model":"local-custom-model"}', 1000);
      `);
      v2Db.close();

      await withQuotaStore(stateDir, (db) => {
        assert.equal(getQuotaMeta(db, "schema_version"), "3");
        assert.equal(
          db.prepare("SELECT COUNT(*) AS cnt FROM log_cursors").get().cnt,
          0,
          "v2->v3 upgrade resets log_cursors once"
        );

        // Immediately after openQuotaStore (BEFORE syncSessionLogs), all 3 rows—including orphans—must be canonicalized
        const preSyncRows = db
          .prepare("SELECT id, source, file_hash, line_offset, timestamp_ms, provider, model, pool_id, input_tokens, output_tokens FROM session_telemetry ORDER BY id ASC")
          .all();
        assert.equal(preSyncRows.length, 3);

        assert.deepEqual(
          {
            source: preSyncRows[0].source,
            provider: preSyncRows[0].provider,
            model: preSyncRows[0].model,
            pool_id: preSyncRows[0].pool_id,
            file_hash: preSyncRows[0].file_hash,
            line_offset: preSyncRows[0].line_offset,
            input_tokens: preSyncRows[0].input_tokens,
            output_tokens: preSyncRows[0].output_tokens,
          },
          {
            source: "unknown",
            provider: "unknown",
            model: "unknown",
            pool_id: "unknown:default",
            file_hash: "orphan-hash-1",
            line_offset: 0,
            input_tokens: 123,
            output_tokens: 45,
          }
        );

        assert.deepEqual(
          {
            source: preSyncRows[1].source,
            provider: preSyncRows[1].provider,
            model: preSyncRows[1].model,
            pool_id: preSyncRows[1].pool_id,
            file_hash: preSyncRows[1].file_hash,
            line_offset: preSyncRows[1].line_offset,
            input_tokens: preSyncRows[1].input_tokens,
            output_tokens: preSyncRows[1].output_tokens,
          },
          {
            source: "pi",
            provider: "kimi",
            model: "unknown",
            pool_id: "kimi:default",
            file_hash: "orphan-hash-2",
            line_offset: 42,
            input_tokens: 200,
            output_tokens: 60,
          }
        );

        assert.deepEqual(
          {
            source: preSyncRows[2].source,
            provider: preSyncRows[2].provider,
            model: preSyncRows[2].model,
            pool_id: preSyncRows[2].pool_id,
            file_hash: preSyncRows[2].file_hash,
            line_offset: preSyncRows[2].line_offset,
            input_tokens: preSyncRows[2].input_tokens,
            output_tokens: preSyncRows[2].output_tokens,
          },
          {
            source: "pi",
            provider: "unknown",
            model: "unknown",
            pool_id: "unknown:default",
            file_hash: matchingHash,
            line_offset: 0,
            input_tokens: 300,
            output_tokens: 75,
          }
        );

        // Re-scan matchingLog: line 1 (offset 0) deduplicates via UNIQUE(file_hash, line_offset), line 2 is added cleanly
        const syncRes = syncSessionLogs({ db, homeDir, env, now: () => T0 });
        assert.equal(syncRes.rows_added, 1);
        assert.equal(syncRes.total_rows, 4);

        const afterRows = db
          .prepare("SELECT source, file_hash, line_offset, provider, model, pool_id, input_tokens, output_tokens FROM session_telemetry ORDER BY id ASC")
          .all();
        assert.equal(afterRows.length, 4);
        assert.equal(afterRows[2].file_hash, matchingHash);
        assert.equal(afterRows[2].line_offset, 0);
        assert.equal(afterRows[2].input_tokens, 300);
        assert.equal(afterRows[3].file_hash, matchingHash);
        assert.equal(afterRows[3].provider, "kimi");
        assert.equal(afterRows[3].model, "kimi-for-coding");
        assert.equal(afterRows[3].pool_id, "kimi:default");
        assert.equal(afterRows[3].input_tokens, 50);
      });

      assertDbFreeOfStrings(stateDir, [
        "local-custom-model",
        "evil.example",
        "alice@corp.example",
        "evil@corp.example",
        "legacy-src",
        "evil:pool",
        "secret-model",
      ]);
    });
  });

  // 24. Issue #43: $QUOTA_STATE/http.env (0600) zero-TOCTOU file safety, strict parser, precedence, setup lifecycle, & hook fallback
  await runTest("http-env: zero-TOCTOU safety, strict dotenv parser, precedence matrix, setup/proj-web lifecycle, and hook fallback", async () => {
    const tailnetHost = "example-node.tailnet.ts.net";
    const secondHost = "backup-node.tailnet.ts.net";
    const sendRawHttp = (portNum, { method = "GET", path: reqPath = "/", headers = {}, body = null } = {}) =>
      new Promise((resolve, reject) => {
        const req = http.request(
          {
            host: "127.0.0.1",
            port: portNum,
            path: reqPath,
            method,
            headers,
          },
          (res) => {
            const chunks = [];
            res.on("data", (c) => chunks.push(c));
            res.on("end", () =>
              resolve({
                status: res.statusCode,
                headers: res.headers,
                body: Buffer.concat(chunks).toString("utf8"),
              })
            );
          }
        );
        req.on("error", reject);
        if (body !== null) req.write(body);
        req.end();
      });

    const allocFreePort = async () => {
      const s = net.createServer();
      await new Promise((r) => s.listen(0, "127.0.0.1", r));
      const p = s.address().port;
      await new Promise((r) => s.close(r));
      return p;
    };

    // 24a. Strict pure-JS parser & zero-TOCTOU file-safety contract
    await withSandbox(async ({ sandbox, stateDir }) => {
      const tokCanary = "file_canary_secret_token_2026_abc";
      const parsedValid = parseHttpEnvText(
        `\uFEFF# leading comment\r\n\r\nexport QUOTA_HTTP_TOKEN="${tokCanary}" # inline comment\r\nQUOTA_ALLOWED_HOSTS=' ${tailnetHost} , ${secondHost}:6771 '\t\n`
      );
      assert.deepEqual(parsedValid, {
        QUOTA_HTTP_TOKEN: tokCanary,
        QUOTA_ALLOWED_HOSTS: ` ${tailnetHost} , ${secondHost}:6771 `,
      });

      const hashAndEscapeTok = 'tok_with#hash_and_\\"quote\\$_2026';
      const parsedUnquoted = parseHttpEnvText(
        `QUOTA_HTTP_TOKEN=plain#keep_inline_hash\nQUOTA_ALLOWED_HOSTS= ${tailnetHost} # trailing comment\n`
      );
      assert.equal(parsedUnquoted.QUOTA_HTTP_TOKEN, "plain#keep_inline_hash");
      assert.equal(parsedUnquoted.QUOTA_ALLOWED_HOSTS, tailnetHost);

      const roundTripRaw = formatHttpEnvText({
        QUOTA_HTTP_TOKEN: hashAndEscapeTok,
        QUOTA_ALLOWED_HOSTS: tailnetHost,
      });
      assert.deepEqual(parseHttpEnvText(roundTripRaw), {
        QUOTA_HTTP_TOKEN: hashAndEscapeTok,
        QUOTA_ALLOWED_HOSTS: tailnetHost,
      });

      // Parser fails closed without echoing secrets or raw line contents
      const secretLeakCanary = "ULTRA_SECRET_DO_NOT_ECHO_CANARY_991";
      for (const badLine of [
        `QUOTA_ALLOWED_HOST=${secretLeakCanary}`,
        `QUOTA_HTTP_TOKEN="unclosed_${secretLeakCanary}`,
        `QUOTA_HTTP_TOKEN='${secretLeakCanary}`,
        `QUOTA_HTTP_TOKEN="${secretLeakCanary}" trailing`,
        `QUOTA_HTTP_TOKEN="${secretLeakCanary}\\n"`,
        `QUOTA_HTTP_TOKEN=${secretLeakCanary}\x07`,
        `# comment\nQUOTA_HTTP_TOKEN=${secretLeakCanary}\rQUOTA_ALLOWED_HOSTS=a`,
        `NO_EQUALS_${secretLeakCanary}`,
      ]) {
        assert.throws(
          () => parseHttpEnvText(badLine),
          (err) => err?.isUsageError === true && !err.message.includes(secretLeakCanary),
          // oxlint-disable-next-line no-control-regex -- intentional ASCII control-char sanitization in assertion message
          `Bad dotenv input must fail closed without leaking canary: ${badLine.replace(/[\x00-\x1f\x7f]/g, "?")}`
        );
      }

      // validateAllowedHostsConfig rejections without echoing raw input
      for (const badHosts of [" , ", "https://evil.example/path", `${tailnetHost}\nother`]) {
        assert.throws(
          () => validateAllowedHostsConfig(badHosts),
          (err) => err?.isUsageError === true && !err.message.includes("evil.example")
        );
      }

      // Absent stateDir / absent http.env returns {} cleanly and remains read-only on disk
      const missingDir = path.join(sandbox, "missing-state-dir");
      assert.deepEqual(loadHttpEnvFileWithMeta(missingDir), {
        exists: false,
        path: path.join(missingDir, "http.env"),
        values: {},
      });
      assert.deepEqual(loadHttpEnvFile(missingDir), {});
      assert.equal(fs.existsSync(missingDir), false);
      assert.deepEqual(loadHttpEnvFile(stateDir), {});

      // Mode 0400 and exact 16 KiB boundary succeed
      const httpEnvPath = path.join(stateDir, "http.env");
      const paddingLen =
        MAX_HTTP_ENV_BYTES -
        Buffer.byteLength(`QUOTA_HTTP_TOKEN="${tokCanary}"\n# `) -
        1;
      const exactMaxText = `QUOTA_HTTP_TOKEN="${tokCanary}"\n# ${"a".repeat(paddingLen)}\n`;
      assert.equal(Buffer.byteLength(exactMaxText, "utf8"), MAX_HTTP_ENV_BYTES);
      fs.writeFileSync(httpEnvPath, exactMaxText, { encoding: "utf8", mode: 0o400 });
      assert.deepEqual(loadHttpEnvFileWithMeta(stateDir), {
        exists: true,
        path: httpEnvPath,
        values: { QUOTA_HTTP_TOKEN: tokCanary },
      });
      fs.chmodSync(httpEnvPath, 0o600);
      fs.unlinkSync(httpEnvPath);

      // > 16 KiB rejected
      fs.writeFileSync(httpEnvPath, `# ${"x".repeat(MAX_HTTP_ENV_BYTES)}\n`, { mode: 0o600 });
      assert.throws(() => loadHttpEnvFile(stateDir), /16384 bytes/);
      fs.unlinkSync(httpEnvPath);

      // Permissive POSIX permissions (0644 / 0640 / 0604) rejected
      for (const badMode of [0o644, 0o640, 0o604]) {
        fs.writeFileSync(httpEnvPath, `QUOTA_HTTP_TOKEN="${tokCanary}"\n`, { mode: 0o600 });
        fs.chmodSync(httpEnvPath, badMode);
        assert.throws(() => loadHttpEnvFile(stateDir), /group\/world permissions/i);
        fs.unlinkSync(httpEnvPath);
      }

      // Symlinked http.env (valid target and dangling) rejected
      const outsideTarget = path.join(sandbox, "outside-http.env");
      fs.writeFileSync(outsideTarget, `QUOTA_HTTP_TOKEN="${tokCanary}"\n`, { mode: 0o600 });
      fs.symlinkSync(outsideTarget, httpEnvPath);
      assert.throws(() => loadHttpEnvFile(stateDir), /symlinked/i);
      fs.unlinkSync(httpEnvPath);
      fs.symlinkSync(path.join(sandbox, "dangling-http.env"), httpEnvPath);
      assert.throws(() => loadHttpEnvFile(stateDir), /symlinked/i);
      fs.unlinkSync(httpEnvPath);

      // Directory at http.env rejected
      fs.mkdirSync(httpEnvPath, { mode: 0o700 });
      assert.throws(() => loadHttpEnvFile(stateDir), /regular file/i);
      fs.rmdirSync(httpEnvPath);

      // FIFO at http.env rejected without blocking (O_NONBLOCK)
      execFileSync("mkfifo", ["-m", "0600", httpEnvPath]);
      assert.throws(() => loadHttpEnvFile(stateDir), /regular file/i);
      fs.unlinkSync(httpEnvPath);

      // Symlinked QUOTA_STATE dir (even with trailing slash) rejected
      const symStateDir = path.join(sandbox, "sym-state-dir");
      fs.symlinkSync(stateDir, symStateDir);
      assert.throws(() => loadHttpEnvFile(`${symStateDir}/`), /symlinked/i);
    });

    // 24b. http.env fallback on runHttpServer / CLI `quota serve` & full precedence matrix
    await withSandbox(async ({ stateDir, env }) => {
      const fileToken = "http_env_file_secret_token_2026_1";
      const envToken = "process_env_secret_token_2026_2";
      const cliToken = "explicit_cli_secret_token_2026_3";
      const httpEnvPath = persistHttpEnvFile(stateDir, {
        QUOTA_HTTP_TOKEN: fileToken,
        QUOTA_ALLOWED_HOSTS: tailnetHost,
      });
      assert.equal(fs.statSync(httpEnvPath).mode & 0o777, 0o600);

      // 1) Stripped env -> runHttpServer loads 0600 http.env automatically
      const { port, close } = await runHttpServer({
        stateDir,
        port: 0,
        host: "127.0.0.1",
        env,
        installSignalHandlers: false,
      });
      try {
        const healthRes = await sendRawHttp(port, {
          path: "/health",
          headers: { Host: `${tailnetHost}:${port}` },
        });
        assert.equal(healthRes.status, 200);

        const loginGateRes = await sendRawHttp(port, {
          path: "/",
          headers: { Host: `${tailnetHost}:${port}`, Accept: "text/html" },
        });
        assert.equal(loginGateRes.status, 401);
        assert.match(loginGateRes.body, /Token Sign-In/);

        const authedStateRes = await sendRawHttp(port, {
          path: "/api/state",
          headers: {
            Host: `${tailnetHost}:${port}`,
            Authorization: `Bearer ${fileToken}`,
          },
        });
        assert.equal(authedStateRes.status, 200);
      } finally {
        await close();
      }

      // 2) CLI `quota serve` passes undefined for omitted --auth-token/allowedHosts and loads http.env
      const cliServePort = await allocFreePort();
      const cliChild = spawn(
        QUOTA_BIN,
        ["serve", "--port", String(cliServePort), "--host", "127.0.0.1"],
        { env, stdio: ["ignore", "ignore", "pipe"] }
      );
      try {
        const deadline = Date.now() + 4000;
        let ready = false;
        while (Date.now() < deadline) {
          try {
            const h = await sendRawHttp(cliServePort, {
              path: "/health",
              headers: { Host: `${tailnetHost}:${cliServePort}` },
            });
            if (h.status === 200) {
              ready = true;
              break;
            }
          } catch {
            // Wait for bind
          }
          await new Promise((r) => setTimeout(r, 50));
        }
        assert.equal(ready, true, "CLI `quota serve` must load Tailnet config from http.env");
        const cliGate = await sendRawHttp(cliServePort, {
          path: "/",
          headers: { Host: `${tailnetHost}:${cliServePort}`, Accept: "text/html" },
        });
        assert.equal(cliGate.status, 401);
      } finally {
        cliChild.kill("SIGTERM");
        await new Promise((r) => cliChild.once("exit", r));
      }

      // 3) CLI `quota serve --auth-token ""` explicitly disables auth on loopback overriding env + http.env,
      //    while non-loopback `--host 0.0.0.0 --auth-token ""` still fails closed
      await assert.rejects(
        () =>
          execFileAsync(
            QUOTA_BIN,
            ["serve", "--host", "0.0.0.0", "--port", "0", "--auth-token", ""],
            { env: { ...env, QUOTA_HTTP_TOKEN: envToken } }
          ),
        (err) => err.code === 2
      );

      const cliNoAuthPort = await allocFreePort();
      const cliNoAuthChild = spawn(
        QUOTA_BIN,
        ["serve", "--port", String(cliNoAuthPort), "--host", "127.0.0.1", "--auth-token", ""],
        { env: { ...env, QUOTA_HTTP_TOKEN: envToken, QUOTA_ALLOWED_HOSTS: tailnetHost }, stdio: ["ignore", "ignore", "pipe"] }
      );
      try {
        const deadline = Date.now() + 4000;
        let ready = false;
        while (Date.now() < deadline) {
          try {
            const h = await sendRawHttp(cliNoAuthPort, {
              path: "/health",
              headers: { Host: `127.0.0.1:${cliNoAuthPort}` },
            });
            if (h.status === 200) {
              ready = true;
              break;
            }
          } catch {
            // Wait for bind
          }
          await new Promise((r) => setTimeout(r, 50));
        }
        assert.equal(ready, true);
        assert.equal(
          (await sendRawHttp(cliNoAuthPort, { path: "/", headers: { Host: `127.0.0.1:${cliNoAuthPort}`, Accept: "text/html" } })).status,
          200
        );
        assert.equal(
          (await sendRawHttp(cliNoAuthPort, { path: "/health", headers: { Host: `${tailnetHost}:${cliNoAuthPort}` } })).status,
          403
        );
      } finally {
        cliNoAuthChild.kill("SIGTERM");
        await new Promise((r) => cliNoAuthChild.once("exit", r));
      }

      // 4) Precedence: explicit > non-empty env > http.env; malformed env fails closed instead of falling back
      const envOverrideSrv = await runHttpServer({
        stateDir,
        port: 0,
        host: "127.0.0.1",
        env: { ...env, QUOTA_HTTP_TOKEN: envToken, QUOTA_ALLOWED_HOSTS: secondHost },
        installSignalHandlers: false,
      });
      try {
        assert.equal(
          (await sendRawHttp(envOverrideSrv.port, { path: "/health", headers: { Host: `${secondHost}:${envOverrideSrv.port}` } })).status,
          200
        );
        assert.equal(
          (await sendRawHttp(envOverrideSrv.port, { path: "/health", headers: { Host: `${tailnetHost}:${envOverrideSrv.port}` } })).status,
          403
        );
        assert.equal(
          (await sendRawHttp(envOverrideSrv.port, {
            path: "/api/state",
            headers: { Host: `${secondHost}:${envOverrideSrv.port}`, Authorization: `Bearer ${fileToken}` },
          })).status,
          401
        );
        assert.equal(
          (await sendRawHttp(envOverrideSrv.port, {
            path: "/api/state",
            headers: { Host: `${secondHost}:${envOverrideSrv.port}`, Authorization: `Bearer ${envToken}` },
          })).status,
          200
        );
      } finally {
        await envOverrideSrv.close();
      }

      const cliOverrideSrv = await runHttpServer({
        stateDir,
        port: 0,
        host: "127.0.0.1",
        authToken: cliToken,
        allowedHosts: [tailnetHost],
        env: { ...env, QUOTA_HTTP_TOKEN: envToken, QUOTA_ALLOWED_HOSTS: secondHost },
        installSignalHandlers: false,
      });
      try {
        assert.equal(
          (await sendRawHttp(cliOverrideSrv.port, {
            path: "/api/state",
            headers: { Host: `${tailnetHost}:${cliOverrideSrv.port}`, Authorization: `Bearer ${envToken}` },
          })).status,
          401
        );
        assert.equal(
          (await sendRawHttp(cliOverrideSrv.port, {
            path: "/api/state",
            headers: { Host: `${tailnetHost}:${cliOverrideSrv.port}`, Authorization: `Bearer ${cliToken}` },
          })).status,
          200
        );
      } finally {
        await cliOverrideSrv.close();
      }

      const badEnvShort = "short_env_can_9";
      assert.throws(
        () => createHttpServer({ stateDir, env: { ...env, QUOTA_HTTP_TOKEN: badEnvShort } }),
        (err) => err?.isUsageError === true && !err.message.includes(badEnvShort)
      );

      // 5) Loopback QUOTA_ALLOWED_HOSTS in http.env without QUOTA_HTTP_TOKEN remains fail-closed (403)
      const hostsOnlyDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "quota-hosts-only-")), "state");
      try {
        persistHttpEnvFile(hostsOnlyDir, { QUOTA_ALLOWED_HOSTS: tailnetHost });
        const hostsOnlySrv = await runHttpServer({
          stateDir: hostsOnlyDir,
          port: 0,
          host: "127.0.0.1",
          env,
          installSignalHandlers: false,
        });
        try {
          assert.equal(
            (await sendRawHttp(hostsOnlySrv.port, { path: "/health", headers: { Host: `${tailnetHost}:${hostsOnlySrv.port}` } })).status,
            403
          );
          assert.equal(
            (await sendRawHttp(hostsOnlySrv.port, { path: "/", headers: { Host: `127.0.0.1:${hostsOnlySrv.port}`, Accept: "text/html" } })).status,
            200
          );
        } finally {
          await hostsOnlySrv.close();
        }
      } finally {
        fs.rmSync(path.dirname(hostsOnlyDir), { recursive: true, force: true });
      }

      // 6) Short token (<16 chars) inside http.env fails closed without leaking secret
      const shortFileToken = "short_file_tok";
      fs.writeFileSync(httpEnvPath, `QUOTA_HTTP_TOKEN="${shortFileToken}"\n`, { mode: 0o600 });
      assert.throws(
        () => createHttpServer({ stateDir, env }),
        (err) => /at least 16 characters/i.test(err.message) && !err.message.includes(shortFileToken)
      );
      fs.unlinkSync(httpEnvPath);

      // 7) createHttpServer / runHttpServer never writes http.env on disk
      const roSrv = await runHttpServer({
        stateDir,
        port: 0,
        host: "127.0.0.1",
        env: { ...env, QUOTA_HTTP_TOKEN: envToken, QUOTA_ALLOWED_HOSTS: tailnetHost },
        installSignalHandlers: false,
      });
      try {
        assert.equal(fs.existsSync(httpEnvPath), false);
      } finally {
        await roSrv.close();
      }
    });

    // 24c. End-to-end quota setup + proj web restart quota-mcp + claude-statusline-hook.sh lifecycle
    await withSandbox(async ({ sandbox, homeDir, stateDir, projState, sysBin, env }) => {
      const repoProj = path.resolve(QUOTA_DIR, "..", "proj", "proj");
      const hookScript = path.join(QUOTA_DIR, "bin", "claude-statusline-hook.sh");
      const portA = await allocFreePort();
      const firstSecret = "lifecycle_secret_token_alpha_2026";
      const secondSecret = "lifecycle_secret_token_bravo_2026";
      const httpEnvPath = path.join(stateDir, "http.env");

      const getDaemonPid = () => {
        const st = JSON.parse(
          execFileSync(repoProj, ["web", "status", "quota-mcp", "--json"], {
            env,
            encoding: "utf8",
          })
        );
        assert.equal(st.status, "running");
        return Number(st.pid);
      };

      try {
        // 1) Initial setup in stripped env -> httpEnv absent, daemon started, Tailnet host denied (403)
        const s0 = runSetup({ stateDir, skipWeb: false, port: portA, homeDir, sysBin, env });
        assert.deepEqual(s0.httpEnv, {
          status: "absent",
          path: httpEnvPath,
          authConfigured: false,
          allowedHostsCount: 0,
        });
        assert.equal(s0.web.status, "started");
        assert.equal(fs.existsSync(httpEnvPath), false);
        const pid0 = getDaemonPid();
        assert.equal(
          (await sendRawHttp(portA, { path: "/health", headers: { Host: `${tailnetHost}:${portA}` } })).status,
          403
        );

        // 2) Setup with QUOTA_HTTP_TOKEN + QUOTA_ALLOWED_HOSTS -> persists 0600 http.env & restarts running quota-mcp
        const s1 = runSetup({
          stateDir,
          skipWeb: false,
          port: portA,
          homeDir,
          sysBin,
          env: {
            ...env,
            QUOTA_HTTP_TOKEN: firstSecret,
            QUOTA_ALLOWED_HOSTS: ` ${tailnetHost} `,
          },
        });
        assert.deepEqual(s1.httpEnv, {
          status: "written",
          path: httpEnvPath,
          authConfigured: true,
          allowedHostsCount: 1,
        });
        assert.equal(JSON.stringify(s1).includes(firstSecret), false, "runSetup() must never emit QUOTA_HTTP_TOKEN");
        assert.equal(s1.web.status, "restarted");
        assert.equal(fs.statSync(httpEnvPath).mode & 0o777, 0o600);
        const pid1 = getDaemonPid();
        assert.notEqual(pid1, pid0);

        // Zero secrets in web.tsv or SQLite ledger
        const webTsvPath = path.join(projState, "web.tsv");
        assert.equal(fs.readFileSync(webTsvPath, "utf8").includes(firstSecret), false);
        assertDbFreeOfStrings(stateDir, [firstSecret]);

        assert.equal(
          (await sendRawHttp(portA, { path: "/health", headers: { Host: `${tailnetHost}:${portA}` } })).status,
          200
        );
        const gate1 = await sendRawHttp(portA, {
          path: "/",
          headers: { Host: `${tailnetHost}:${portA}`, Accept: "text/html" },
        });
        assert.equal(gate1.status, 401);
        assert.match(gate1.body, /Token Sign-In/);

        // 3) Direct `proj web restart quota-mcp` in stripped env preserves Tailnet access
        execFileSync(repoProj, ["web", "restart", "quota-mcp"], {
          env,
          stdio: ["ignore", "pipe", "pipe"],
        });
        const deadline = Date.now() + 4000;
        let restartedReady = false;
        while (Date.now() < deadline) {
          try {
            const h = await sendRawHttp(portA, {
              path: "/health",
              headers: { Host: `${tailnetHost}:${portA}` },
            });
            if (h.status === 200) {
              restartedReady = true;
              break;
            }
          } catch {
            // Wait for restarted daemon bind
          }
          await new Promise((r) => setTimeout(r, 50));
        }
        assert.equal(restartedReady, true);
        const pid2 = getDaemonPid();
        assert.notEqual(pid2, pid1);
        assert.equal(
          (await sendRawHttp(portA, {
            path: "/",
            headers: { Host: `${tailnetHost}:${portA}`, Accept: "text/html" },
          })).status,
          401
        );

        // 4) Subsequent setup in stripped env preserves http.env (status=unchanged, no needless restart)
        const s2 = runSetup({ stateDir, skipWeb: false, port: portA, homeDir, sysBin, env });
        assert.deepEqual(s2.httpEnv, {
          status: "unchanged",
          path: httpEnvPath,
          authConfigured: true,
          allowedHostsCount: 1,
        });
        assert.equal(s2.web.status, "running");
        assert.equal(getDaemonPid(), pid2);

        // 5) CLI `quota setup --json` with unchanged env prints metadata without secrets and skips restart
        const cliSetupOut = execFileSync(
          QUOTA_BIN,
          ["setup", "--port", String(portA), "--json"],
          {
            env: {
              ...env,
              QUOTA_HTTP_TOKEN: firstSecret,
              QUOTA_ALLOWED_HOSTS: tailnetHost,
            },
            encoding: "utf8",
          }
        );
        assert.equal(cliSetupOut.includes(firstSecret), false, "quota setup --json must never leak QUOTA_HTTP_TOKEN");
        const cliSetupJson = JSON.parse(cliSetupOut);
        assert.equal(cliSetupJson.httpEnv.status, "unchanged");
        assert.equal(cliSetupJson.web.status, "running");
        assert.equal(getDaemonPid(), pid2);

        // 6) Partial update (only QUOTA_HTTP_TOKEN changed, QUOTA_ALLOWED_HOSTS omitted) preserves hosts & restarts daemon
        const s3 = runSetup({
          stateDir,
          skipWeb: false,
          port: portA,
          homeDir,
          sysBin,
          env: { ...env, QUOTA_HTTP_TOKEN: secondSecret },
        });
        assert.deepEqual(s3.httpEnv, {
          status: "updated",
          path: httpEnvPath,
          authConfigured: true,
          allowedHostsCount: 1,
        });
        assert.equal(s3.web.status, "restarted");
        const pid3 = getDaemonPid();
        assert.notEqual(pid3, pid2);
        assert.equal(
          (await sendRawHttp(portA, {
            path: "/api/state",
            headers: { Host: `${tailnetHost}:${portA}`, Authorization: `Bearer ${firstSecret}` },
          })).status,
          401
        );
        assert.equal(
          (await sendRawHttp(portA, {
            path: "/api/state",
            headers: { Host: `${tailnetHost}:${portA}`, Authorization: `Bearer ${secondSecret}` },
          })).status,
          200
        );
        assertDbFreeOfStrings(stateDir, [firstSecret, secondSecret]);

        // 7) claude-statusline-hook.sh fallback against live quota-mcp (stripped env -> http.env, env overrides, unsafe http.env ignored)
        const hookPayload = JSON.stringify({
          rate_limits: {
            five_hour: { used_percentage: 22, resets_at: "2026-12-30T00:00:00Z" },
          },
        });
        const runHookCapture = (cmdEnv) =>
          new Promise((resolve, reject) => {
            const ch = spawn(hookScript, ["--port", String(portA)], {
              env: cmdEnv,
              stdio: ["pipe", "pipe", "pipe"],
            });
            ch.on("error", reject);
            ch.on("close", (code) => resolve(code));
            ch.stdin.end(hookPayload);
          });

        const stampFile = path.join(stateDir, "claude-statusline.last_post");
        const slCacheFile = path.join(stateDir, CLAUDE_STATUSLINE_FILENAME);
        if (fs.existsSync(stampFile)) fs.unlinkSync(stampFile);

        // With http.env fallback, hook authenticates against mock/live server via Bearer
        const hookAuthHeaders = [];
        const mockHookPort = await allocFreePort();
        const mockHookSrv = http.createServer((req, res) => {
          req.resume();
          req.on("end", () => {
            hookAuthHeaders.push(req.headers.authorization || null);
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true }));
          });
        });
        await new Promise((r) => mockHookSrv.listen(mockHookPort, "127.0.0.1", r));
        try {
          const runHookMock = (cmdEnv) =>
            new Promise((resolve, reject) => {
              const ch = spawn(hookScript, ["--port", String(mockHookPort)], {
                env: cmdEnv,
                stdio: ["pipe", "pipe", "pipe"],
              });
              ch.on("error", reject);
              ch.on("close", (code) => resolve(code));
              ch.stdin.end(hookPayload);
            });

          assert.equal(await runHookMock(env), 0);
          assert.equal(hookAuthHeaders[0], `Bearer ${secondSecret}`);
          if (fs.existsSync(stampFile)) fs.unlinkSync(stampFile);

          // Also exercise real live quota-mcp /statusline/claude (loopback) without leaking secret into cache file
          assert.equal(await runHookCapture(env), 0);
          assert.equal(fs.existsSync(slCacheFile), true);
          assert.equal(fs.readFileSync(slCacheFile, "utf8").includes(secondSecret), false);
          if (fs.existsSync(stampFile)) fs.unlinkSync(stampFile);

          // env overrides http.env
          const hookEnvOverrideSecret = "hook_env_override_secret_2026";
          assert.equal(
            await runHookMock({ ...env, QUOTA_HTTP_TOKEN: hookEnvOverrideSecret }),
            0
          );
          assert.equal(hookAuthHeaders[1], `Bearer ${hookEnvOverrideSecret}`);
          if (fs.existsSync(stampFile)) fs.unlinkSync(stampFile);

          // Unsafe 0644 http.env -> fails closed (no Authorization header sent, exits 0)
          fs.chmodSync(httpEnvPath, 0o644);
          assert.equal(await runHookMock(env), 0);
          assert.equal(hookAuthHeaders[2], null);
          if (fs.existsSync(stampFile)) fs.unlinkSync(stampFile);
          fs.chmodSync(httpEnvPath, 0o600);

          // Unknown key in http.env -> fails closed (no Authorization header sent)
          const savedContent = fs.readFileSync(httpEnvPath, "utf8");
          fs.writeFileSync(httpEnvPath, `QUOTA_HTTP_TOKEN="${secondSecret}"\nQUOTA_ALLOWED_HOST=${tailnetHost}\n`, { mode: 0o600 });
          assert.equal(await runHookMock(env), 0);
          assert.equal(hookAuthHeaders[3], null);
          if (fs.existsSync(stampFile)) fs.unlinkSync(stampFile);

          // Symlinked http.env -> fails closed (no Authorization header sent)
          fs.unlinkSync(httpEnvPath);
          const decEnv = path.join(sandbox, "decoy-http.env");
          fs.writeFileSync(decEnv, savedContent, { mode: 0o600 });
          fs.symlinkSync(decEnv, httpEnvPath);
          assert.equal(await runHookMock(env), 0);
          assert.equal(hookAuthHeaders[4], null);
          if (fs.existsSync(stampFile)) fs.unlinkSync(stampFile);
          fs.unlinkSync(httpEnvPath);

          // Unclosed quote & > 16 KiB http.env -> fail closed (no Authorization header sent)
          fs.writeFileSync(httpEnvPath, `QUOTA_HTTP_TOKEN="${secondSecret}\n`, { mode: 0o600 });
          assert.equal(await runHookMock(env), 0);
          assert.equal(hookAuthHeaders[5], null);
          if (fs.existsSync(stampFile)) fs.unlinkSync(stampFile);

          fs.writeFileSync(
            httpEnvPath,
            `QUOTA_HTTP_TOKEN="${secondSecret}"\n# ${"z".repeat(MAX_HTTP_ENV_BYTES)}\n`,
            { mode: 0o600 }
          );
          assert.equal(await runHookMock(env), 0);
          assert.equal(hookAuthHeaders[6], null);
          if (fs.existsSync(stampFile)) fs.unlinkSync(stampFile);

          fs.writeFileSync(httpEnvPath, savedContent, { mode: 0o600 });
        } finally {
          await new Promise((r) => mockHookSrv.close(r));
        }

        // 8) Setup rejects invalid QUOTA_HTTP_TOKEN / QUOTA_ALLOWED_HOSTS without leaking canary
        const badSetupCanary = "bad_setup_tok";
        assert.throws(
          () =>
            runSetup({
              stateDir,
              skipWeb: true,
              homeDir,
              sysBin,
              env: { ...env, QUOTA_HTTP_TOKEN: badSetupCanary },
            }),
          (err) => err?.isUsageError === true && !err.message.includes(badSetupCanary)
        );
        assert.throws(
          () =>
            runSetup({
              stateDir,
              skipWeb: true,
              homeDir,
              sysBin,
              env: { ...env, QUOTA_ALLOWED_HOSTS: " , " },
            }),
          (err) => err?.isUsageError === true
        );

        // 9) Removal (`rm http.env && proj web restart quota-mcp`) restores loopback-only defaults
        fs.unlinkSync(httpEnvPath);
        execFileSync(repoProj, ["web", "restart", "quota-mcp"], {
          env,
          stdio: ["ignore", "pipe", "pipe"],
        });
        const rmDeadline = Date.now() + 4000;
        let loopbackResetReady = false;
        while (Date.now() < rmDeadline) {
          try {
            const h = await sendRawHttp(portA, {
              path: "/health",
              headers: { Host: `127.0.0.1:${portA}` },
            });
            if (h.status === 200) {
              loopbackResetReady = true;
              break;
            }
          } catch {
            // Wait for bind
          }
          await new Promise((r) => setTimeout(r, 50));
        }
        assert.equal(loopbackResetReady, true);
        assert.equal(
          (await sendRawHttp(portA, { path: "/health", headers: { Host: `${tailnetHost}:${portA}` } })).status,
          403
        );
        assert.equal(
          (await sendRawHttp(portA, { path: "/", headers: { Host: `127.0.0.1:${portA}`, Accept: "text/html" } })).status,
          200
        );

        // 10) CLI --help documents http.env, full token/host precedence, and fallback-only removal semantics
        const helpText = execFileSync(QUOTA_BIN, ["--help"], { env, encoding: "utf8" });
        assert.match(helpText, /http\.env/);
        assert.match(helpText, /Token precedence:/);
        assert.match(helpText, /Host-list precedence:/);
        assert.match(helpText, /proj web restart quota-mcp/);
        assert.match(helpText, /persisted fallback only/i);
      } finally {
        try {
          execFileSync(repoProj, ["web", "rm", "quota-mcp", "--yes"], {
            env,
            stdio: "ignore",
          });
        } catch {
          // Best-effort cleanup of test daemon.
        }
      }
    });

    // 24d. Blocking 1: Race-safe stateDir + ancestor trust verification (http-env.mjs read/write, runSetup, & hook)
    await withSandbox(async ({ sandbox, homeDir, sysBin, env }) => {
      const hookScript = path.join(QUOTA_DIR, "bin", "claude-statusline-hook.sh");
      const hookSecret = "dir_trust_hook_secret_token_2026";
      const hookPayload = JSON.stringify({
        rate_limits: {
          five_hour: { used_percentage: 15, resets_at: "2026-12-30T00:00:00Z" },
        },
      });
      const mockAuths = [];
      const mockPort = await allocFreePort();
      const mockSrv = http.createServer((req, res) => {
        req.resume();
        req.on("end", () => {
          mockAuths.push(req.headers.authorization || null);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
        });
      });
      await new Promise((r) => mockSrv.listen(mockPort, "127.0.0.1", r));
      const runHookWithStateDir = (targetStateDir) =>
        new Promise((resolve, reject) => {
          const ch = spawn(hookScript, ["--port", String(mockPort)], {
            env: { ...env, QUOTA_STATE: targetStateDir },
            stdio: ["pipe", "pipe", "pipe"],
          });
          ch.on("error", reject);
          ch.on("close", (code) => resolve(code));
          ch.stdin.end(hookPayload);
        });

      try {
        // 1) Untrusted group/world-writable stateDir (0775 / 0777) rejected on read, write, runSetup (never chmodded!), and hook
        for (const badDirMode of [0o775, 0o777]) {
          const badStateDir = path.join(sandbox, `bad-state-${badDirMode.toString(8)}`);
          fs.mkdirSync(badStateDir, { mode: 0o700 });
          fs.writeFileSync(
            path.join(badStateDir, "http.env"),
            `QUOTA_HTTP_TOKEN="${hookSecret}"\n`,
            { mode: 0o600 }
          );
          fs.chmodSync(badStateDir, badDirMode);

          assert.throws(() => loadHttpEnvFile(badStateDir), /group\/world-writable/i);
          assert.throws(
            () => persistHttpEnvFile(badStateDir, { QUOTA_HTTP_TOKEN: hookSecret }),
            /group\/world-writable/i
          );
          assert.throws(
            () =>
              runSetup({
                stateDir: badStateDir,
                skipWeb: true,
                homeDir,
                sysBin,
                env: { ...env, QUOTA_HTTP_TOKEN: hookSecret },
              }),
            /group\/world-writable/i
          );
          assert.equal(
            fs.statSync(badStateDir).mode & 0o777,
            badDirMode,
            "runSetup must fail closed instead of silently chmodding an untrusted writable stateDir"
          );

          const beforeLen = mockAuths.length;
          assert.equal(await runHookWithStateDir(badStateDir), 0);
          assert.equal(mockAuths.length, beforeLen + 1);
          assert.equal(mockAuths[beforeLen], null);
        }

        // 2) Safe 0755 stateDir accepted on read + hook, and tightened to 0700 by persistHttpEnvFile
        const ok755Dir = path.join(sandbox, "ok-755-state");
        fs.mkdirSync(ok755Dir, { mode: 0o700 });
        fs.writeFileSync(
          path.join(ok755Dir, "http.env"),
          `QUOTA_HTTP_TOKEN="${hookSecret}"\n`,
          { mode: 0o600 }
        );
        fs.chmodSync(ok755Dir, 0o755);
        assert.equal(loadHttpEnvFile(ok755Dir).QUOTA_HTTP_TOKEN, hookSecret);
        const before755 = mockAuths.length;
        assert.equal(await runHookWithStateDir(ok755Dir), 0);
        assert.equal(mockAuths[before755], `Bearer ${hookSecret}`);
        persistHttpEnvFile(ok755Dir, { QUOTA_HTTP_TOKEN: hookSecret });
        assert.equal(fs.statSync(ok755Dir).mode & 0o777, 0o700);

        // 3) Symlinked stateDir rejected on read, write, runSetup, and hook
        const symTarget = path.join(sandbox, "sym-target-state");
        fs.mkdirSync(symTarget, { mode: 0o700 });
        fs.writeFileSync(
          path.join(symTarget, "http.env"),
          `QUOTA_HTTP_TOKEN="${hookSecret}"\n`,
          { mode: 0o600 }
        );
        const symStateDir = path.join(sandbox, "sym-leaf-state");
        fs.symlinkSync(symTarget, symStateDir);
        assert.throws(() => loadHttpEnvFile(symStateDir), /symlinked/i);
        assert.throws(
          () => persistHttpEnvFile(symStateDir, { QUOTA_HTTP_TOKEN: hookSecret }),
          /symlinked/i
        );
        assert.throws(
          () => runSetup({ stateDir: symStateDir, skipWeb: true, homeDir, sysBin, env }),
          /symlinked/i
        );
        const beforeSymLeaf = mockAuths.length;
        assert.equal(await runHookWithStateDir(symStateDir), 0);
        assert.equal(mockAuths.length, beforeSymLeaf);

        // 4) Untrusted symlinked ancestor directory rejected on read, write, runSetup, and hook
        const realParent = path.join(sandbox, "real-anc-parent");
        fs.mkdirSync(path.join(realParent, "nested"), { recursive: true, mode: 0o700 });
        fs.writeFileSync(
          path.join(realParent, "nested", "http.env"),
          `QUOTA_HTTP_TOKEN="${hookSecret}"\n`,
          { mode: 0o600 }
        );
        const symAncParent = path.join(sandbox, "sym-anc-parent");
        fs.symlinkSync(realParent, symAncParent);
        const underSymAnc = path.join(symAncParent, "nested");
        assert.throws(() => loadHttpEnvFile(underSymAnc), /untrusted symlink/i);
        assert.throws(
          () => persistHttpEnvFile(underSymAnc, { QUOTA_HTTP_TOKEN: hookSecret }),
          /untrusted symlink/i
        );
        assert.throws(
          () => runSetup({ stateDir: underSymAnc, skipWeb: true, homeDir, sysBin, env }),
          /untrusted symlink/i
        );
        const beforeSymAnc = mockAuths.length;
        assert.equal(await runHookWithStateDir(underSymAnc), 0);
        assert.equal(mockAuths[beforeSymAnc], null);

        // 5) Untrusted non-sticky group/world-writable ancestor directory (0775 / 0777) rejected without creating child dirs
        for (const badAncMode of [0o775, 0o777]) {
          const badAnc = path.join(sandbox, `writable-anc-${badAncMode.toString(8)}`);
          fs.mkdirSync(path.join(badAnc, "existing-child"), { recursive: true, mode: 0o700 });
          fs.writeFileSync(
            path.join(badAnc, "existing-child", "http.env"),
            `QUOTA_HTTP_TOKEN="${hookSecret}"\n`,
            { mode: 0o600 }
          );
          fs.chmodSync(badAnc, badAncMode);

          const existingChild = path.join(badAnc, "existing-child");
          const uncreatedChild = path.join(badAnc, "new-child");
          assert.throws(() => loadHttpEnvFile(existingChild), /writable ancestor/i);
          assert.throws(
            () => persistHttpEnvFile(uncreatedChild, { QUOTA_HTTP_TOKEN: hookSecret }),
            /writable ancestor/i
          );
          assert.equal(
            fs.existsSync(uncreatedChild),
            false,
            "Must fail ancestor verification BEFORE creating missing child directories"
          );
          assert.throws(
            () => runSetup({ stateDir: uncreatedChild, skipWeb: true, homeDir, sysBin, env }),
            /writable ancestor/i
          );
          const beforeBadAnc = mockAuths.length;
          assert.equal(await runHookWithStateDir(existingChild), 0);
          assert.equal(mockAuths[beforeBadAnc], null);
        }
      } finally {
        await new Promise((r) => mockSrv.close(r));
      }
    });

    // 24e. Blocking 2 (>16 KiB pre-write cap) & Blocking 3 (pending reload across --skip-web and failed restart)
    await withSandbox(async ({ sandbox, homeDir, stateDir, sysBin, env }) => {
      const repoProj = path.resolve(QUOTA_DIR, "..", "proj", "proj");
      const portA = await allocFreePort();
      const token1 = "pending_reload_secret_token_one_2026";
      const tokenRotate = "write_ahead_rotated_token_2026_x";
      const token2 = "pending_reload_secret_token_two_2026";
      const token3 = "pending_reload_secret_token_three_2026";
      const httpEnvPath = path.join(stateDir, "http.env");
      const dbPath = path.join(stateDir, "quota.sqlite");

      const getDaemonPid = () => {
        const st = JSON.parse(
          execFileSync(repoProj, ["web", "status", "quota-mcp", "--json"], {
            env,
            encoding: "utf8",
          })
        );
        assert.equal(st.status, "running");
        return Number(st.pid);
      };

      const readPendingFlag = async () =>
        withQuotaStore(stateDir, (db) => getQuotaMeta(db, "http_env_reload_pending"));

      try {
        // Initial setup starts quota-mcp serving token1 + tailnetHost
        const initRes = runSetup({
          stateDir,
          skipWeb: false,
          port: portA,
          homeDir,
          sysBin,
          env: { ...env, QUOTA_HTTP_TOKEN: token1, QUOTA_ALLOWED_HOSTS: tailnetHost },
        });
        assert.equal(initRes.httpEnv.status, "written");
        assert.equal(initRes.web.status, "started");
        assert.equal(await readPendingFlag(), "0");
        const pid1 = getDaemonPid();
        const savedBytesBeforeOversize = fs.readFileSync(httpEnvPath);

        // Blocking 2: > 16 KiB serialized http.env fails before touching disk, ledger flag, or running daemon
        const hugeHostList = Array.from(
          { length: 700 },
          (_, i) => `node-${String(i).padStart(4, "0")}.tailnet.ts.net`
        ).join(",");
        const oversizedSecretCanary = "OVERSIZED_TOKEN_DO_NOT_LEAK_CANARY_2026";

        assert.throws(
          () =>
            persistHttpEnvFile(stateDir, {
              QUOTA_HTTP_TOKEN: oversizedSecretCanary,
              QUOTA_ALLOWED_HOSTS: hugeHostList,
            }),
          (err) =>
            err?.isUsageError === true &&
            /16384 bytes/.test(err.message) &&
            !err.message.includes(oversizedSecretCanary) &&
            !err.message.includes("node-0000")
        );

        for (const skipFlag of [true, false]) {
          assert.throws(
            () =>
              runSetup({
                stateDir,
                skipWeb: skipFlag,
                port: portA,
                homeDir,
                sysBin,
                env: {
                  ...env,
                  QUOTA_HTTP_TOKEN: oversizedSecretCanary,
                  QUOTA_ALLOWED_HOSTS: hugeHostList,
                },
              }),
            (err) =>
              err?.isUsageError === true &&
              /16384 bytes/.test(err.message) &&
              !err.message.includes(oversizedSecretCanary)
          );
        }
        assert.deepEqual(fs.readFileSync(httpEnvPath), savedBytesBeforeOversize);
        assert.deepEqual(
          fs.readdirSync(stateDir).filter((f) => f.includes(".http.env.tmp")),
          []
        );
        assert.equal(getDaemonPid(), pid1, "Oversized setup failure must never restart quota-mcp");
        assert.equal(await readPendingFlag(), "0");
        assert.equal(
          (await sendRawHttp(portA, {
            path: "/api/state",
            headers: { Host: `${tailnetHost}:${portA}`, Authorization: `Bearer ${token1}` },
          })).status,
          200
        );

        // Round 2 Blocking 1: Write-ahead ordering refuses to overwrite http.env when Quota ledger is unavailable
        fs.chmodSync(dbPath, 0o000);
        try {
          assert.throws(
            () =>
              runSetup({
                stateDir,
                skipWeb: false,
                port: portA,
                homeDir,
                sysBin,
                env: {
                  ...env,
                  QUOTA_HTTP_TOKEN: tokenRotate,
                  QUOTA_ALLOWED_HOSTS: secondHost,
                },
              }),
            /unable to open database|SQLITE|EACCES|permission/i
          );
        } finally {
          fs.chmodSync(dbPath, 0o600);
        }
        assert.deepEqual(
          fs.readFileSync(httpEnvPath),
          savedBytesBeforeOversize,
          "http.env MUST remain untouched when ledger write-ahead intent fails"
        );
        assert.deepEqual(loadHttpEnvFile(stateDir), {
          QUOTA_HTTP_TOKEN: token1,
          QUOTA_ALLOWED_HOSTS: tailnetHost,
        });
        assert.equal(getDaemonPid(), pid1);
        assert.equal(await readPendingFlag(), "0");
        assert.equal(
          (await sendRawHttp(portA, {
            path: "/api/state",
            headers: { Host: `${tailnetHost}:${portA}`, Authorization: `Bearer ${token1}` },
          })).status,
          200
        );
        assert.equal(
          (await sendRawHttp(portA, {
            path: "/health",
            headers: { Host: `${secondHost}:${portA}` },
          })).status,
          403
        );

        // Once ledger recovers, re-running setup updates http.env, restarts daemon, and clears pending flag
        const writeAheadRecovered = runSetup({
          stateDir,
          skipWeb: false,
          port: portA,
          homeDir,
          sysBin,
          env: {
            ...env,
            QUOTA_HTTP_TOKEN: tokenRotate,
            QUOTA_ALLOWED_HOSTS: secondHost,
          },
        });
        assert.equal(writeAheadRecovered.httpEnv.status, "updated");
        assert.equal(writeAheadRecovered.web.status, "restarted");
        const pidAfterWriteAhead = getDaemonPid();
        assert.notEqual(pidAfterWriteAhead, pid1);
        assert.equal(await readPendingFlag(), "0");
        assert.equal(
          (await sendRawHttp(portA, {
            path: "/api/state",
            headers: { Host: `${secondHost}:${portA}`, Authorization: `Bearer ${token1}` },
          })).status,
          401
        );
        assert.equal(
          (await sendRawHttp(portA, {
            path: "/api/state",
            headers: { Host: `${secondHost}:${portA}`, Authorization: `Bearer ${tokenRotate}` },
          })).status,
          200
        );
        assert.equal(
          (await sendRawHttp(portA, {
            path: "/health",
            headers: { Host: `${tailnetHost}:${portA}` },
          })).status,
          403
        );

        const steadyAfterWriteAhead = runSetup({
          stateDir,
          skipWeb: false,
          port: portA,
          homeDir,
          sysBin,
          env,
        });
        assert.equal(steadyAfterWriteAhead.httpEnv.status, "unchanged");
        assert.equal(steadyAfterWriteAhead.web.status, "running");
        assert.equal(getDaemonPid(), pidAfterWriteAhead);

        // Blocking 3a: Update via --skip-web while quota-mcp is running -> next normal setup restarts even on stripped env
        const skippedUpdate = runSetup({
          stateDir,
          skipWeb: true,
          port: portA,
          homeDir,
          sysBin,
          env: { ...env, QUOTA_HTTP_TOKEN: token2, QUOTA_ALLOWED_HOSTS: tailnetHost },
        });
        assert.equal(skippedUpdate.httpEnv.status, "updated");
        assert.equal(skippedUpdate.web.status, "skipped (--skip-web)");
        assert.equal(getDaemonPid(), pidAfterWriteAhead);
        assert.equal(await readPendingFlag(), "1");
        assert.equal(
          (await sendRawHttp(portA, {
            path: "/api/state",
            headers: { Host: `${secondHost}:${portA}`, Authorization: `Bearer ${tokenRotate}` },
          })).status,
          200,
          "Old running daemon should still serve old config until restarted"
        );

        const catchupRestart = runSetup({
          stateDir,
          skipWeb: false,
          port: portA,
          homeDir,
          sysBin,
          env,
        });
        assert.equal(catchupRestart.httpEnv.status, "unchanged");
        assert.equal(catchupRestart.web.status, "restarted");
        const pid2 = getDaemonPid();
        assert.notEqual(pid2, pidAfterWriteAhead);
        assert.equal(await readPendingFlag(), "0");
        assert.equal(
          (await sendRawHttp(portA, {
            path: "/api/state",
            headers: { Host: `${tailnetHost}:${portA}`, Authorization: `Bearer ${tokenRotate}` },
          })).status,
          401
        );
        assert.equal(
          (await sendRawHttp(portA, {
            path: "/api/state",
            headers: { Host: `${tailnetHost}:${portA}`, Authorization: `Bearer ${token2}` },
          })).status,
          200
        );

        const steadyAfterCatchup = runSetup({
          stateDir,
          skipWeb: false,
          port: portA,
          homeDir,
          sysBin,
          env,
        });
        assert.equal(steadyAfterCatchup.httpEnv.status, "unchanged");
        assert.equal(steadyAfterCatchup.web.status, "running");
        assert.equal(getDaemonPid(), pid2, "Cleared pending flag must not cause redundant restarts");

        // Blocking 3b: Failed restart leaves pending flag intact so a subsequent normal setup finishes reload
        const fakeToolsRoot = path.join(sandbox, "fake-tools");
        const fakeQuotaDir = path.join(fakeToolsRoot, "quota");
        const fakeProjDir = path.join(fakeToolsRoot, "proj");
        fs.mkdirSync(fakeQuotaDir, { recursive: true });
        fs.mkdirSync(fakeProjDir, { recursive: true });
        fs.symlinkSync(path.join(QUOTA_DIR, "quota"), path.join(fakeQuotaDir, "quota"));
        fs.symlinkSync(path.join(QUOTA_DIR, "bin"), path.join(fakeQuotaDir, "bin"));
        fs.symlinkSync(path.join(QUOTA_DIR, "skills"), path.join(fakeQuotaDir, "skills"));
        writeExecutable(
          path.join(fakeProjDir, "proj"),
          `#!/usr/bin/env bash
set -euo pipefail
if [ "\${1:-}" = "web" ]; then
  if [ "\${2:-}" = "restart" ]; then
    echo "simulated proj web restart failure" >&2
    exit 1
  fi
  if [ "\${2:-}" = "ensure" ] && [[ " $* " == *" --reload "* ]]; then
    echo "simulated proj web restart failure" >&2
    exit 1
  fi
fi
exec ${JSON.stringify(repoProj)} "$@"
`
        );

        assert.throws(
          () =>
            runSetup({
              stateDir,
              skipWeb: false,
              port: portA,
              homeDir,
              sysBin,
              toolDir: fakeQuotaDir,
              env: { ...env, QUOTA_HTTP_TOKEN: token3 },
            }),
          /simulated proj web restart failure|Command failed/
        );
        assert.equal(loadHttpEnvFile(stateDir).QUOTA_HTTP_TOKEN, token3);
        assert.equal(await readPendingFlag(), "1");
        assert.equal(getDaemonPid(), pid2);
        assert.equal(
          (await sendRawHttp(portA, {
            path: "/api/state",
            headers: { Host: `${tailnetHost}:${portA}`, Authorization: `Bearer ${token2}` },
          })).status,
          200
        );

        const recoverySetup = runSetup({
          stateDir,
          skipWeb: false,
          port: portA,
          homeDir,
          sysBin,
          env,
        });
        assert.equal(recoverySetup.httpEnv.status, "unchanged");
        assert.equal(recoverySetup.web.status, "restarted");
        const pid3 = getDaemonPid();
        assert.notEqual(pid3, pid2);
        assert.equal(await readPendingFlag(), "0");
        assert.equal(
          (await sendRawHttp(portA, {
            path: "/api/state",
            headers: { Host: `${tailnetHost}:${portA}`, Authorization: `Bearer ${token2}` },
          })).status,
          401
        );
        assert.equal(
          (await sendRawHttp(portA, {
            path: "/api/state",
            headers: { Host: `${tailnetHost}:${portA}`, Authorization: `Bearer ${token3}` },
          })).status,
          200
        );

        const steadyAfterRecovery = runSetup({
          stateDir,
          skipWeb: false,
          port: portA,
          homeDir,
          sysBin,
          env,
        });
        assert.equal(steadyAfterRecovery.httpEnv.status, "unchanged");
        assert.equal(steadyAfterRecovery.web.status, "running");
        assert.equal(getDaemonPid(), pid3);
      } finally {
        try {
          execFileSync(repoProj, ["web", "rm", "quota-mcp", "--yes"], {
            env,
            stdio: "ignore",
          });
        } catch {
          // Best-effort cleanup of test daemon.
        }
      }
    });
  });

  // 25. Supervision, PTY teardown survival, signal/crash recovery, explicit stop, concurrency, & HTTP liveness vs provider failures
  await runTest("supervision: PTY teardown survival, crash/signal recovery, explicit stop, concurrent setup, and HTTP liveness vs provider failures", async () => {
    const tailnetHost = "example-node.tailnet.ts.net";
    const repoProj = path.resolve(QUOTA_DIR, "..", "proj", "proj");
    const sendRawHttp = (portNum, { method = "GET", path: reqPath = "/", headers = {}, body = null } = {}) =>
      new Promise((resolve, reject) => {
        const req = http.request(
          {
            host: "127.0.0.1",
            port: portNum,
            path: reqPath,
            method,
            headers,
          },
          (res) => {
            const chunks = [];
            res.on("data", (c) => chunks.push(c));
            res.on("end", () =>
              resolve({
                status: res.statusCode,
                headers: res.headers,
                body: Buffer.concat(chunks).toString("utf8"),
              })
            );
          }
        );
        req.on("error", reject);
        if (body !== null) req.write(body);
        req.end();
      });

    const allocFreePort = async () => {
      const s = net.createServer();
      await new Promise((r) => s.listen(0, "127.0.0.1", r));
      const p = s.address().port;
      await new Promise((r) => s.close(r));
      return p;
    };

    const waitForHttpHealth = async (portNum, timeoutMs = 5000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        try {
          const res = await sendRawHttp(portNum, { path: "/health" });
          if (res.status === 200) {
            const j = JSON.parse(res.body);
            if (j.ok === true && j.service === "quota-mcp") return j;
          }
        } catch {
          // Wait for bind/restart
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error(`Timed out waiting for /health on port ${portNum}`);
    };

    // 25a. Unit checks for classifyHttpLiveness
    assert.deepEqual(
      classifyHttpLiveness({ statusCode: 200, pathname: "/health", body: { ok: true, service: "quota-mcp" } }),
      { http_live: true, reason: "health_ok" }
    );
    assert.deepEqual(
      classifyHttpLiveness({ statusCode: 200, pathname: "/health", body: { ok: false } }),
      { http_live: false, reason: "unhealthy_response" }
    );
    assert.deepEqual(
      classifyHttpLiveness({ statusCode: 401, pathname: "/api/state" }),
      { http_live: true, reason: "auth_required" }
    );
    assert.deepEqual(
      classifyHttpLiveness({ statusCode: 401, pathname: "/mcp" }),
      { http_live: true, reason: "auth_required" }
    );
    assert.deepEqual(
      classifyHttpLiveness({ statusCode: 500, pathname: "/api/state" }),
      { http_live: false, reason: "server_error_500" }
    );
    assert.deepEqual(
      classifyHttpLiveness({ statusCode: null, pathname: "/health" }),
      { http_live: false, reason: "unreachable" }
    );

    // 25b. GET /health stays 200 (ledger_ok: false) if SQLite ledger temporarily fails
    await withSandbox(async ({ stateDir, env }) => {
      const srv = await runHttpServer({
        stateDir,
        port: 0,
        host: "127.0.0.1",
        env,
        installSignalHandlers: false,
      });
      const dbPath = path.join(stateDir, "quota.sqlite");
      try {
        fs.chmodSync(dbPath, 0o000);
        const res = await sendRawHttp(srv.port, { path: "/health" });
        assert.equal(res.status, 200);
        const body = JSON.parse(res.body);
        assert.equal(body.ok, true);
        assert.equal(body.http_live, true);
        assert.equal(body.ledger_ok, false);
        assert.equal(body.service, "quota-mcp");
      } finally {
        fs.chmodSync(dbPath, 0o600);
        await srv.close();
      }
    });

    // 25c. PTY session teardown immunity, SIGHUP/SIGTERM/SIGKILL recovery, secret hygiene, explicit stop, and provider failures
    await withSandbox(async ({ homeDir, stateDir, binDir, projState, sysBin, env }) => {
      const portA = await allocFreePort();
      const secretToken = "supervision_secret_canary_alpha_2026";
      const fastBackoffEnv = {
        ...env,
        QUOTA_HTTP_TOKEN: secretToken,
        QUOTA_ALLOWED_HOSTS: tailnetHost,
        PROJ_WEB_BACKOFF_INITIAL_MS: "150",
        PROJ_WEB_BACKOFF_MAX_MS: "450",
        PROJ_WEB_STABLE_UPTIME_MS: "60000",
      };

      // Mock failing/429 provider CLIs in binDir to prove provider failures never crash or restart quota serve
      writeExecutable(
        path.join(binDir, "agy"),
        `#!/usr/bin/env bash
if [ "\${1:-}" = "--version" ]; then echo "1.5.22"; exit 0; fi
echo "HTTP 429 rate_limited" >&2
exit 1
`
      );
      writeExecutable(
        path.join(binDir, "gh"),
        `#!/usr/bin/env bash
printf 'HTTP/2.0 429 Too Many Requests\\r\\nRetry-After: 60\\r\\n\\r\\n{"message":"rate limit"}\\n'
exit 1
`
      );

      try {
        // 1) Launch `quota setup` inside a real PTY session carrying Orca session/teardown env vars
        const ptyOut = execFileSync(
          "python3",
          [
            "-c",
            `
import fcntl, json, os, pty, signal, subprocess, sys, termios, time

quota_bin, port_str = sys.argv[1:3]
master_fd, slave_fd = pty.openpty()
launch_env = os.environ.copy()
launch_env.update({
    "ORCA_AGENT_SESSION_SPAWN_TOKEN": "quota-pty-spawn-canary",
    "ORCA_AGENT_SESSION_ID": "quota-sess-canary",
    "ORCA_TERMINAL_HANDLE": "quota-term-canary",
    "ORCA_PAIRING_CODE": "quota-pair-canary",
    "ANTIGRAVITY_CSRF_TOKEN": "quota-csrf-canary",
})
def preexec():
    os.setsid()
    fcntl.ioctl(slave_fd, termios.TIOCSCTTY, 0)

cmd = f"{quota_bin} setup --port {port_str} --json && sleep 60"
p = subprocess.Popen(
    ["bash", "-c", cmd],
    stdin=slave_fd,
    stdout=slave_fd,
    stderr=slave_fd,
    env=launch_env,
    preexec_fn=preexec,
    close_fds=True,
)
os.close(slave_fd)
buf = b""
deadline = time.monotonic() + 10.0
while time.monotonic() < deadline:
    try:
        chunk = os.read(master_fd, 4096)
        if not chunk:
            break
        buf += chunk
        if b'"web"' in buf and b'"started"' in buf:
            break
    except OSError:
        break
launch_sid = os.getsid(p.pid)
os.close(master_fd)
for sig in (signal.SIGHUP, signal.SIGTERM, signal.SIGKILL):
    try:
        os.killpg(launch_sid, sig)
    except ProcessLookupError:
        pass
    time.sleep(0.05)
for entry in os.listdir("/proc"):
    if not entry.isdigit():
        continue
    pid = int(entry)
    if pid <= 1 or pid == os.getpid():
        continue
    try:
        if b"ORCA_AGENT_SESSION_SPAWN_TOKEN=quota-pty-spawn-canary" in open(f"/proc/{pid}/environ", "rb").read():
            os.kill(pid, signal.SIGKILL)
    except OSError:
        pass
p.wait(timeout=5)
print(json.dumps({"launch_sid": launch_sid}))
`,
            QUOTA_BIN,
            String(portA),
          ],
          { env: fastBackoffEnv, encoding: "utf8" }
        );
        assert.ok(JSON.parse(ptyOut).launch_sid > 1);

        await new Promise((r) => setTimeout(r, 300));
        const health0 = await waitForHttpHealth(portA);
        assert.equal(health0.http_live, true);
        assert.equal(health0.ledger_ok, true);

        const st0 = JSON.parse(
          execFileSync(repoProj, ["web", "status", "quota-mcp", "--json"], {
            env,
            encoding: "utf8",
          })
        );
        assert.equal(st0.status, "running");
        assert.equal(st0.supervised, true);
        assert.equal(st0.restarts, 0);
        const supPid = Number(st0.pid);
        const childPid0 = Number(st0.child_pid);
        assert.ok(supPid > 1 && childPid0 > 1);

        // Verify stripped session env vars & zero secret canary in argv/environ
        for (const pid of [supPid, childPid0]) {
          const procEnv = fs.readFileSync(`/proc/${pid}/environ`);
          const procCmdline = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
          assert.equal(procCmdline.includes(secretToken), false);
          for (const key of [
            "ORCA_AGENT_SESSION_SPAWN_TOKEN=",
            "ORCA_AGENT_SESSION_ID=",
            "ORCA_TERMINAL_HANDLE=",
            "ORCA_PAIRING_CODE=",
            "ANTIGRAVITY_CSRF_TOKEN=",
          ]) {
            assert.equal(procEnv.includes(Buffer.from(key)), false, `pid ${pid} must strip ${key}`);
          }
        }

        // 2) SIGHUP to quota serve child is logged & ignored (same PID)
        process.kill(childPid0, "SIGHUP");
        await new Promise((r) => setTimeout(r, 250));
        const stAfterHup = JSON.parse(
          execFileSync(repoProj, ["web", "status", "quota-mcp", "--json"], {
            env,
            encoding: "utf8",
          })
        );
        assert.equal(Number(stAfterHup.child_pid), childPid0);
        assert.equal(stAfterHup.restarts, 0);
        assert.equal((await sendRawHttp(portA, { path: "/health" })).status, 200);

        // 3) Provider quota failures & expected unauthenticated 401 never crash or restart quota serve
        const unauthState = await sendRawHttp(portA, { path: "/api/state" });
        assert.equal(unauthState.status, 401);
        assert.deepEqual(
          classifyHttpLiveness({ statusCode: unauthState.status, pathname: "/api/state" }),
          { http_live: true, reason: "auth_required" }
        );
        const unauthMcp = await sendRawHttp(portA, {
          method: "POST",
          path: "/mcp",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        });
        assert.equal(unauthMcp.status, 401);

        const authedFailState = await sendRawHttp(portA, {
          path: "/api/state?fresh=1",
          headers: { Authorization: `Bearer ${secretToken}` },
        });
        assert.equal(authedFailState.status, 200);
        const failPayload = JSON.parse(authedFailState.body);
        assert.equal(failPayload.service, "quota-mcp");
        assert.ok(failPayload.collectors && typeof failPayload.collectors === "object");

        const authedFailMcp = await sendRawHttp(portA, {
          method: "POST",
          path: "/mcp",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${secretToken}`,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "quota_status", arguments: { fresh: true } },
          }),
        });
        assert.equal(authedFailMcp.status, 200);
        const stAfterProviderFail = JSON.parse(
          execFileSync(repoProj, ["web", "status", "quota-mcp", "--json"], {
            env,
            encoding: "utf8",
          })
        );
        assert.equal(Number(stAfterProviderFail.child_pid), childPid0);
        assert.equal(stAfterProviderFail.restarts, 0);

        // 4) SIGTERM to quota serve logs graceful shutdown and supervisor restarts it cleanly
        process.kill(childPid0, "SIGTERM");
        let childPid1 = null;
        const termDeadline = Date.now() + 5000;
        while (Date.now() < termDeadline) {
          const cur = JSON.parse(
            execFileSync(repoProj, ["web", "status", "quota-mcp", "--json"], {
              env,
              encoding: "utf8",
            })
          );
          if (cur.restarts >= 1 && cur.child_pid && Number(cur.child_pid) !== childPid0) {
            await waitForHttpHealth(portA, 2000);
            childPid1 = Number(cur.child_pid);
            break;
          }
          await new Promise((r) => setTimeout(r, 75));
        }
        assert.ok(childPid1 && childPid1 !== childPid0, "quota-mcp must restart after SIGTERM");

        // 5) SIGKILL to quota serve logs exact signal=SIGKILL/9 and recovers HTTP + auth enforcement
        process.kill(childPid1, "SIGKILL");
        let childPid2 = null;
        let stAfterKill = null;
        const killDeadline = Date.now() + 5000;
        while (Date.now() < killDeadline) {
          const cur = JSON.parse(
            execFileSync(repoProj, ["web", "status", "quota-mcp", "--json"], {
              env,
              encoding: "utf8",
            })
          );
          if (cur.restarts >= 2 && cur.child_pid && Number(cur.child_pid) !== childPid1) {
            await waitForHttpHealth(portA, 2000);
            childPid2 = Number(cur.child_pid);
            stAfterKill = cur;
            break;
          }
          await new Promise((r) => setTimeout(r, 75));
        }
        assert.ok(childPid2 && childPid2 !== childPid1, "quota-mcp must restart after SIGKILL");
        assert.equal(Number(stAfterKill.pid), supPid);
        assert.equal(stAfterKill.last_exit_signal, "SIGKILL");
        assert.equal(
          (await sendRawHttp(portA, { path: "/api/state" })).status,
          401
        );
        assert.equal(
          (
            await sendRawHttp(portA, {
              path: "/api/state",
              headers: { Host: `${tailnetHost}:${portA}`, Authorization: `Bearer ${secretToken}` },
            })
          ).status,
          200
        );

        // Verify lifecycle logging & zero secret leakage across log, web.tsv, web-run/*, and sqlite
        const logText = execFileSync(repoProj, ["web", "logs", "quota-mcp"], {
          env,
          encoding: "utf8",
        });
        assert.match(logText, /event=server_started .*auth=on/);
        assert.match(logText, /event=signal_ignored .*signal=SIGHUP/);
        assert.match(logText, /event=signal_shutdown .*signal=SIGTERM/);
        assert.match(logText, /event=server_closed .*signal=SIGTERM/);
        assert.match(logText, /signal=SIGKILL\/9/);
        assert.equal(logText.includes(secretToken), false);
        assert.equal(
          fs.readFileSync(path.join(projState, "web.tsv"), "utf8").includes(secretToken),
          false
        );
        for (const f of fs.readdirSync(path.join(projState, "web-run"))) {
          assert.equal(
            fs.readFileSync(path.join(projState, "web-run", f), "utf8").includes(secretToken),
            false
          );
        }
        assertDbFreeOfStrings(stateDir, [secretToken]);

        // 6) Explicit stop terminates supervisor + child, stays stopped past backoff, and is honored by quota setup
        execFileSync(repoProj, ["web", "stop", "quota-mcp"], { env, stdio: "ignore" });
        await new Promise((r) => setTimeout(r, 650)); // > max backoff 450ms
        const stStopped = JSON.parse(
          execFileSync(repoProj, ["web", "status", "quota-mcp", "--json"], {
            env,
            encoding: "utf8",
          })
        );
        assert.equal(stStopped.status, "stopped");
        assert.equal(stStopped.stopped_intentionally, true);
        await assert.rejects(() => sendRawHttp(portA, { path: "/health" }));

        const setupWhileStopped = runSetup({
          stateDir,
          skipWeb: false,
          port: portA,
          homeDir,
          sysBin,
          env,
        });
        assert.equal(setupWhileStopped.web.status, "stopped");

        // Explicit restart clears intentional stop marker and restores service
        execFileSync(repoProj, ["web", "restart", "quota-mcp"], { env, stdio: "ignore" });
        await waitForHttpHealth(portA, 5000);
        const stRestarted = JSON.parse(
          execFileSync(repoProj, ["web", "status", "quota-mcp", "--json"], {
            env,
            encoding: "utf8",
          })
        );
        assert.equal(stRestarted.status, "running");
        assert.equal(stRestarted.stopped_intentionally, false);
      } finally {
        try {
          execFileSync(repoProj, ["web", "rm", "quota-mcp", "--yes"], {
            env,
            stdio: "ignore",
          });
        } catch {
          // Best-effort cleanup of test daemon.
        }
      }
    });

    // 25d. Concurrent `quota setup` invocations serialize cleanly under single-owner lock
    await withSandbox(async ({ projState, env }) => {
      const portPar = await allocFreePort();
      try {
        const runs = await Promise.all(
          [0, 1, 2].map(() =>
            execFileAsync(QUOTA_BIN, ["setup", "--port", String(portPar), "--json"], {
              env,
              encoding: "utf8",
            })
          )
        );
        const parsed = runs.map((r) => JSON.parse(r.stdout));
        const startedCount = parsed.filter((r) => r.web.status === "started").length;
        const runningOrRestarted = parsed.filter(
          (r) => r.web.status === "running" || r.web.status === "restarted"
        ).length;
        assert.equal(startedCount, 1, "exactly one concurrent quota setup should start the service");
        assert.equal(runningOrRestarted, 2);
        assert.equal(
          fs.readFileSync(path.join(projState, "web.tsv"), "utf8").trim().split("\n").length,
          1
        );
        const st = JSON.parse(
          execFileSync(repoProj, ["web", "status", "quota-mcp", "--json"], {
            env,
            encoding: "utf8",
          })
        );
        assert.equal(st.status, "running");
        assert.equal(st.supervised, true);
        const health = await waitForHttpHealth(portPar, 3000);
        assert.equal(health.ok, true);
      } finally {
        try {
          execFileSync(repoProj, ["web", "rm", "quota-mcp", "--yes"], {
            env,
            stdio: "ignore",
          });
        } catch {
          // Best-effort cleanup of test daemon.
        }
      }
    });

    // 25e. Blocking 1: Port change while old port is occupied must keep quota-mcp intentionally stopped & preserve http_env_reload_pending
    await withSandbox(async ({ homeDir, stateDir, projState, sysBin, env }) => {
      const portOld = await allocFreePort();
      const portNew = await allocFreePort();
      const oldPortOccupier = net.createServer();
      try {
        const sInit = runSetup({ stateDir, skipWeb: false, port: portOld, homeDir, sysBin, env });
        assert.equal(sInit.web.status, "started");
        execFileSync(repoProj, ["web", "stop", "quota-mcp"], { env, stdio: "ignore" });
        const stoppedMarker = path.join(projState, "web-run", "quota-mcp.stopped");
        assert.equal(fs.existsSync(stoppedMarker), true);

        await new Promise((r) => oldPortOccupier.listen(portOld, "127.0.0.1", r));
        assert.equal(oldPortOccupier.listening, true);

        const rotatedSecret = "rotated_stopped_port_change_canary_2026";
        const sMovedStopped = runSetup({
          stateDir,
          skipWeb: false,
          port: portNew,
          homeDir,
          sysBin,
          env: { ...env, QUOTA_HTTP_TOKEN: rotatedSecret },
        });
        assert.equal(sMovedStopped.web.status, "stopped");
        assert.equal(sMovedStopped.web.port, portNew);
        assert.equal(fs.existsSync(stoppedMarker), true, ".stopped marker must survive port change");
        assert.equal(oldPortOccupier.listening, true, "Unrelated listener on old port must remain untouched");

        const stMoved = JSON.parse(
          execFileSync(repoProj, ["web", "status", "quota-mcp", "--json"], {
            env,
            encoding: "utf8",
          })
        );
        assert.equal(stMoved.status, "stopped");
        assert.equal(stMoved.stopped_intentionally, true);
        assert.equal(Number(stMoved.port), portNew);

        const reloadPending = await withQuotaStore(stateDir, (db) =>
          getQuotaMeta(db, "http_env_reload_pending")
        );
        assert.equal(reloadPending, "1", "http_env_reload_pending must NOT clear while quota-mcp remains stopped");
        assert.equal(fs.readFileSync(path.join(projState, "web.tsv"), "utf8").includes(rotatedSecret), false);
      } finally {
        await new Promise((r) => (oldPortOccupier.listening ? oldPortOccupier.close(r) : r()));
        try {
          execFileSync(repoProj, ["web", "rm", "quota-mcp", "--yes"], {
            env,
            stdio: "ignore",
          });
        } catch {
          // Best-effort cleanup of test daemon.
        }
      }
    });

    // 25f. Blocking 2 & Non-blocking 2: Live probeHttpLivenessSync wiring + spoofed /health listener ownership rejection
    await withSandbox(async ({ homeDir, stateDir, sysBin, env }) => {
      const portProbe = await allocFreePort();
      const portDead = await allocFreePort();
      const probeToken = "probe_liveness_secret_canary_2026";
      const probeChild = spawn(
        QUOTA_BIN,
        ["serve", "--port", String(portProbe), "--host", "127.0.0.1"],
        {
          env: { ...env, QUOTA_HTTP_TOKEN: probeToken },
          stdio: ["ignore", "ignore", "pipe"],
        }
      );
      try {
        await waitForHttpHealth(portProbe, 4000);
        const healthProbe = probeHttpLivenessSync(portProbe, "/health");
        assert.equal(healthProbe.http_live, true);
        assert.equal(healthProbe.reason, "health_ok");

        const authProbe = probeHttpLivenessSync(portProbe, "/api/state");
        assert.equal(authProbe.http_live, true);
        assert.equal(authProbe.statusCode, 401);
        assert.equal(authProbe.reason, "auth_required");

        const deadProbe = probeHttpLivenessSync(portDead, "/health");
        assert.equal(deadProbe.http_live, false);
        assert.equal(deadProbe.reason, "unreachable");
      } finally {
        probeChild.kill("SIGTERM");
        await new Promise((r) => probeChild.once("exit", r));
      }

      const startExternalSpoofer = (portNum) =>
        new Promise((resolve, reject) => {
          const child = spawn(
            process.execPath,
            [
              "-e",
              `const http=require("node:http");const s=http.createServer((req,res)=>{res.writeHead(200,{"Content-Type":"application/json"});res.end(JSON.stringify({ok:true,http_live:true,service:"quota-mcp"}))});s.listen(${Number(portNum)},"127.0.0.1",()=>process.stdout.write("READY\\n"));process.on("SIGTERM",()=>s.close(()=>process.exit(0)));`,
            ],
            { stdio: ["ignore", "pipe", "pipe"] }
          );
          let out = "";
          const timer = setTimeout(() => {
            child.kill("SIGKILL");
            reject(new Error(`Timed out waiting for external spoofer on port ${portNum}`));
          }, 3000);
          child.stdout.on("data", (d) => {
            out += d.toString("utf8");
            if (out.includes("READY")) {
              clearTimeout(timer);
              resolve(child);
            }
          });
          child.once("error", (err) => {
            clearTimeout(timer);
            reject(err);
          });
          child.once("exit", (code) => {
            if (!out.includes("READY")) {
              clearTimeout(timer);
              reject(new Error(`External spoofer exited early (${code})`));
            }
          });
        });

      const stopChild = async (child) => {
        if (!child || child.exitCode !== null || child.signalCode !== null) return;
        child.kill("SIGTERM");
        await new Promise((r) => child.once("exit", r));
      };

      const portSpoof = await allocFreePort();
      let spoofChild = null;
      try {
        // 1) Pre-bound spoofed /health listener blocks runSetup via port-conflict and preserves http_env_reload_pending
        spoofChild = await startExternalSpoofer(portSpoof);
        assert.throws(
          () =>
            runSetup({
              stateDir,
              skipWeb: false,
              port: portSpoof,
              homeDir,
              sysBin,
              env: { ...env, QUOTA_HTTP_TOKEN: "spoof_canary_token_alpha_2026" },
            }),
          /port-conflict/i
        );
        assert.equal(
          await withQuotaStore(stateDir, (db) => getQuotaMeta(db, "http_env_reload_pending")),
          "1"
        );
        await stopChild(spoofChild);
        spoofChild = null;

        // 2) Supervised non-binding child + external /health spoofer on portSpoof in a clean sandbox:
        //    /health returns 200 OK, yet kernel socket-inode ownership fails closed in BOTH verifyWebServiceReady and runSetup!
        await withSandbox(async ({
          homeDir: home2,
          stateDir: state2,
          binDir: bin2,
          projState: projState2,
          sysBin: sysBin2,
          env: env2,
        }) => {
          const portSpoof2 = await allocFreePort();
          const projLink2 = path.join(bin2, "proj");
          if (!fs.existsSync(projLink2)) {
            fs.symlinkSync(repoProj, projLink2);
          }
          const mockQuotaDir = path.join(path.dirname(state2), "mock-quota-nobind");
          fs.mkdirSync(path.join(mockQuotaDir, "skills", "quota-broker"), { recursive: true });
          fs.copyFileSync(
            path.join(QUOTA_DIR, "skills", "quota-broker", "SKILL.md"),
            path.join(mockQuotaDir, "skills", "quota-broker", "SKILL.md")
          );
          const mockQuotaBin = path.join(mockQuotaDir, "quota");
          writeExecutable(mockQuotaBin, "#!/usr/bin/env bash\nsleep 60\n");

          const projEnv2 = {
            ...env2,
            PROJ_WEB_START_WAIT_MS: "0",
          };
          let spoofChild2 = null;
          try {
            // Seed exact sysBin2 symlink that runSetup will resolve to, so config matches web.tsv identically
            fs.mkdirSync(path.dirname(sysBin2), { recursive: true });
            fs.symlinkSync(mockQuotaBin, sysBin2);
            execFileSync(
              repoProj,
              [
                "web",
                "start",
                "quota-mcp",
                String(portSpoof2),
                "--",
                sysBin2,
                "serve",
                "--port",
                String(portSpoof2),
                "--host",
                "127.0.0.1",
                "--state-dir",
                fs.realpathSync(state2),
              ],
              { env: projEnv2, stdio: "ignore" }
            );
            const stNoBind = JSON.parse(
              execFileSync(repoProj, ["web", "status", "quota-mcp", "--json"], {
                env: projEnv2,
                encoding: "utf8",
              })
            );
            assert.equal(stNoBind.status, "running");
            assert.equal(stNoBind.supervised, true);

            spoofChild2 = await startExternalSpoofer(portSpoof2);
            assert.equal(probeHttpLivenessSync(portSpoof2, "/health").http_live, true);
            assert.equal(
              verifyProcessOwnsLoopbackListener(Number(stNoBind.pid), Number(stNoBind.child_pid), portSpoof2),
              false,
              "Unrelated /health spoofer must NOT pass child_pid socket-inode ownership check"
            );
            assert.throws(
              () => verifyWebServiceReady(repoProj, portSpoof2, projEnv2, { timeoutMs: 300 }),
              /did not become ready as verified listener/
            );

            // Without http.env reload and with PROJ_WEB_START_WAIT_MS=0, runSetup reaches
            // verifyWebServiceReady directly and MUST still fail closed on listener ownership.
            assert.throws(
              () =>
                runSetup({
                  stateDir: state2,
                  skipWeb: false,
                  port: portSpoof2,
                  homeDir: home2,
                  sysBin: sysBin2,
                  toolDir: mockQuotaDir,
                  env: projEnv2,
                }),
              /did not become ready as verified listener/
            );
            assert.equal(fs.existsSync(path.join(projState2, "web-run", "quota-mcp.meta")), true);

            // With http.env update and PROJ_WEB_START_WAIT_MS=500, ensure --reload refuses
            // port-conflict against the spoofer and preserves http_env_reload_pending="1".
            assert.throws(
              () =>
                runSetup({
                  stateDir: state2,
                  skipWeb: false,
                  port: portSpoof2,
                  homeDir: home2,
                  sysBin: sysBin2,
                  toolDir: mockQuotaDir,
                  env: {
                    ...env2,
                    PROJ_WEB_START_WAIT_MS: "500",
                    QUOTA_HTTP_TOKEN: "spoof_canary_token_gamma_2026",
                  },
                }),
              /did not become ready|failed to stay running|port-conflict/i
            );
            assert.equal(
              await withQuotaStore(state2, (db) => getQuotaMeta(db, "http_env_reload_pending")),
              "1"
            );
            assert.equal(fs.existsSync(path.join(projState2, "web-run", "quota-mcp.meta")), false);
          } finally {
            await stopChild(spoofChild2);
            try {
              execFileSync(repoProj, ["web", "rm", "quota-mcp", "--yes"], {
                env: env2,
                stdio: "ignore",
              });
            } catch {
              // Best-effort cleanup of test daemon.
            }
          }
        });
      } finally {
        await stopChild(spoofChild);
        try {
          execFileSync(repoProj, ["web", "rm", "quota-mcp", "--yes"], {
            env,
            stdio: "ignore",
          });
        } catch {
          // Best-effort cleanup of test daemon.
        }
      }
    });

    // 25g. Blocking 4: Strict allowlisted quota-serve logging never leaks arbitrary unlabelled tokens in Error message/code/props
    await withSandbox(async ({ stateDir, env }) => {
      const unlabelledCanary = "qZx8vM3pL9wR2nK7tY4jH6cF5bN1dS0_UNLABELLED";
      const hostileErr = Object.assign(
        new Error(`hostile internal failure ${unlabelledCanary}`),
        {
          code: `CUSTOM_${unlabelledCanary}`,
          leakedProp: unlabelledCanary,
        }
      );

      assert.equal(normalizeAllowlistedErrorCode(hostileErr), "UNKNOWN");
      assert.equal(normalizeAllowlistedErrorCode({ code: "EADDRINUSE" }), "EADDRINUSE");

      const captured = [];
      const line = logServeEvent(
        {
          level: "error",
          event: "request_error",
          pid: 1234,
          statusCode: 500,
          errorCode: normalizeAllowlistedErrorCode(hostileErr),
        },
        { write: (s) => captured.push(s) }
      );
      assert.match(line, /event=request_error .*status=500 code=UNKNOWN/);
      assert.equal(captured.join("").includes(unlabelledCanary), false);

      // Capture stderr during live createHttpServer request 500 error & server runtime "error" event
      const stderrChunks = [];
      const origWrite = process.stderr.write.bind(process.stderr);
      process.stderr.write = (chunk, ...rest) => {
        stderrChunks.push(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
        return origWrite(chunk, ...rest);
      };
      let throwingNow = false;
      const srv = await runHttpServer({
        stateDir,
        port: 0,
        host: "127.0.0.1",
        env,
        installSignalHandlers: false,
        now: () => {
          if (throwingNow) throw hostileErr;
          return Date.now();
        },
      });
      try {
        throwingNow = true;
        const errRes = await sendRawHttp(srv.port, { path: "/api/state" });
        assert.equal(errRes.status, 500);
        assert.equal(errRes.body.includes(unlabelledCanary), false);

        srv.server.emit("error", hostileErr);
      } finally {
        throwingNow = false;
        process.stderr.write = origWrite;
        await srv.close();
      }
      const runtimeLogs = stderrChunks.join("");
      assert.match(runtimeLogs, /event=request_error .*status=500 code=UNKNOWN/);
      assert.match(runtimeLogs, /event=server_runtime_error .*code=UNKNOWN/);
      assert.equal(runtimeLogs.includes(unlabelledCanary), false);

      // Fatal handler in `quota serve`: uncaughtException carrying unlabelled token emits code=UNKNOWN only
      const fatalPort = await allocFreePort();
      const cliModuleUrl = pathToFileURL(path.join(QUOTA_DIR, "bin", "quota.mjs")).href;
      const fatalProc = await new Promise((resolve, reject) => {
        const child = spawn(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            `import { runCli } from ${JSON.stringify(cliModuleUrl)};
const origWrite = process.stderr.write.bind(process.stderr);
process.stderr.write = (c, ...r) => {
  const s = typeof c === "string" ? c : c.toString("utf8");
  origWrite(c, ...r);
  if (s.includes("event=server_started")) {
    setTimeout(() => {
      const err = Object.assign(new Error(${JSON.stringify("fatal boom " + unlabelledCanary)}), {
        code: ${JSON.stringify("ERR_" + unlabelledCanary)},
      });
      throw err;
    }, 20);
  }
  return true;
};
await runCli(["serve", "--port", ${JSON.stringify(String(fatalPort))}, "--host", "127.0.0.1"]);`,
          ],
          { env, stdio: ["ignore", "pipe", "pipe"] }
        );
        let out = "";
        let errOut = "";
        child.stdout.on("data", (d) => (out += d.toString("utf8")));
        child.stderr.on("data", (d) => (errOut += d.toString("utf8")));
        child.on("error", reject);
        child.on("exit", (code) => resolve({ code, out, errOut }));
      });
      assert.equal(fatalProc.code, 1);
      assert.match(fatalProc.errOut, /event=fatal_uncaught_exception .*code=UNKNOWN/);
      assert.equal(fatalProc.errOut.includes(unlabelledCanary), false);
      assert.equal(fatalProc.out.includes(unlabelledCanary), false);
    });

    // 25h. Blocking 3: `quota serve --state-dir` loads non-default `$QUOTA_STATE/http.env` without QUOTA_STATE/token env, and `quota setup` omits `--state-dir` when stateDir == default
    await withSandbox(async ({ homeDir, stateDir, sysBin, env }) => {
      assert.equal(
        parseQuotaArgs(["serve", "--state-dir", stateDir]).flags.stateDir,
        path.resolve(stateDir)
      );
      assert.throws(() => parseQuotaArgs(["serve", "--state-dir", "/"]), /must not point to '\/'/);
      assert.throws(() => parseQuotaArgs(["serve", "--state-dir", ""]), /non-empty directory path/);
      assert.throws(() => parseQuotaArgs(["serve", "--state-dir="]), /requires a value/);
      assert.throws(
        () => parseQuotaArgs(["serve", "--state-dir", `${stateDir}\nbad`]),
        /control characters/
      );

      const customState = path.join(path.dirname(stateDir), "explicit-quota-state");
      fs.mkdirSync(customState, { recursive: true, mode: 0o700 });
      const customToken = "custom_state_dir_token_gamma_2026";
      const sCustom = runSetup({
        stateDir: customState,
        skipWeb: true,
        homeDir,
        sysBin,
        env: { ...env, QUOTA_STATE: customState, QUOTA_HTTP_TOKEN: customToken },
      });
      assert.equal(sCustom.stateDir, customState);

      // Launch real `quota serve --state-dir <customState>` with QUOTA_STATE & QUOTA_HTTP_TOKEN completely stripped
      const srvPort = await allocFreePort();
      const strippedEnv = { ...env };
      delete strippedEnv.QUOTA_STATE;
      delete strippedEnv.QUOTA_HTTP_TOKEN;
      delete strippedEnv.QUOTA_ALLOWED_HOSTS;
      const quotaBin = path.join(QUOTA_DIR, "quota");
      const child = spawn(
        quotaBin,
        ["serve", "--port", String(srvPort), "--host", "127.0.0.1", "--state-dir", customState],
        { env: strippedEnv, stdio: ["ignore", "pipe", "pipe"] }
      );
      try {
        const deadline = Date.now() + 5000;
        let ready = false;
        while (Date.now() < deadline) {
          try {
            const h = await fetch(`http://127.0.0.1:${srvPort}/health`);
            if (h.ok) {
              ready = true;
              break;
            }
          } catch {
            // retry until ready
          }
          await new Promise((r) => setTimeout(r, 50));
        }
        assert.equal(ready, true, "quota serve --state-dir should bind and respond on /health");

        const unauth = await fetch(`http://127.0.0.1:${srvPort}/api/state`);
        assert.equal(unauth.status, 401);
        const authed = await fetch(`http://127.0.0.1:${srvPort}/api/state`, {
          headers: { Authorization: `Bearer ${customToken}` },
        });
        assert.equal(authed.status, 200);
      } finally {
        child.kill("SIGTERM");
        await new Promise((r) => child.once("exit", r));
      }

      // Default `$HOME/.config/quota` omits `--state-dir` in registered command
      const repoProj = path.resolve(QUOTA_DIR, "..", "proj", "proj");
      const defaultStateDir = path.join(homeDir, ".config", "quota");
      const defaultPort = await allocFreePort();
      const sDef = runSetup({
        stateDir: defaultStateDir,
        skipWeb: false,
        port: defaultPort,
        homeDir,
        sysBin,
        env: { ...env, QUOTA_STATE: defaultStateDir },
      });
      try {
        assert.ok(["started", "running", "reloaded"].includes(sDef.web.status));
        const regDef = JSON.parse(
          execFileSync(repoProj, ["web", "registered", "--json"], { env, encoding: "utf8" })
        );
        const qDef = regDef.find((e) => e.name === "quota-mcp");
        assert.match(
          qDef.command,
          new RegExp(
            `--port ${defaultPort} --host 127\\.0\\.0\\.1 --state-dir ${fs
              .realpathSync(defaultStateDir)
              .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`
          )
        );
      } finally {
        try {
          execFileSync(repoProj, ["web", "rm", "quota-mcp", "--yes"], { env, stdio: "ignore" });
        } catch {
          // ignore cleanup failure
        }
      }
    });
  });

  await runTest(
    "launcher: tools/quota/quota resolves node via PATH, QUOTA_NODE_BIN, relative normalization, and fail-closed fallback",
    async () => {
      await withSandbox(async ({ sandbox, env }) => {
        const minPathDir = path.join(sandbox, "launcher-min-path");
        fs.mkdirSync(minPathDir, { recursive: true });
        for (const cmd of ["bash", "env", "dirname", "readlink"]) {
          const target = path.join(activeFixtureSysBin, cmd);
          assert.equal(fs.existsSync(target), true, `Missing fixture utility: ${cmd}`);
          fs.symlinkSync(target, path.join(minPathDir, cmd));
        }

        const pathNodeDir = path.join(sandbox, "launcher-path-node");
        fs.mkdirSync(pathNodeDir, { recursive: true });
        const pathTrace = path.join(sandbox, "path-node.trace");
        const stubTrace = path.join(sandbox, "stub-node.trace");
        const relTrace = path.join(sandbox, "rel-node.trace");

        writeExecutable(
          path.join(pathNodeDir, "node"),
          `#!/usr/bin/env bash\nprintf 'path:%s\\n' "$*" > ${JSON.stringify(pathTrace)}\n`
        );
        const trapNode = path.join(sandbox, "trap-node");
        writeExecutable(trapNode, "#!/usr/bin/env bash\nexit 99\n");

        const stubNode = path.join(sandbox, "stub-node");
        writeExecutable(
          stubNode,
          `#!/usr/bin/env bash\nprintf 'stub:%s\\n' "$*" > ${JSON.stringify(stubTrace)}\n`
        );

        const relCwd = path.join(sandbox, "rel-cwd");
        fs.mkdirSync(relCwd, { recursive: true });
        writeExecutable(
          path.join(relCwd, "rel-node"),
          `#!/usr/bin/env bash\nprintf 'rel:%s\\n' "$*" > ${JSON.stringify(relTrace)}\n`
        );

        const nonExecNode = path.join(sandbox, "nonexec-node");
        fs.writeFileSync(nonExecNode, "#!/usr/bin/env bash\nexit 0\n", { mode: 0o644 });

        const quotaMjs = path.join(QUOTA_DIR, "bin", "quota.mjs");

        // 1. Explicit PATH node wins over QUOTA_NODE_BIN
        const rPath = spawnSync(QUOTA_BIN, ["--help"], {
          env: { ...env, PATH: `${pathNodeDir}:${minPathDir}`, QUOTA_NODE_BIN: trapNode },
          encoding: "utf8",
        });
        assert.equal(rPath.status, 0, rPath.stderr);
        assert.equal(
          fs.readFileSync(pathTrace, "utf8").trim(),
          `path:--no-warnings ${quotaMjs} --help`
        );

        // 2. Reduced PATH falls back to QUOTA_NODE_BIN
        const rStub = spawnSync(QUOTA_BIN, ["status", "--json"], {
          env: { ...env, PATH: minPathDir, QUOTA_NODE_BIN: stubNode },
          encoding: "utf8",
        });
        assert.equal(rStub.status, 0, rStub.stderr);
        assert.equal(
          fs.readFileSync(stubTrace, "utf8").trim(),
          `stub:--no-warnings ${quotaMjs} status --json`
        );

        // 3. Relative QUOTA_NODE_BIN without '/' normalizes to ./<name> when '.' is not on PATH
        const rRel = spawnSync(QUOTA_BIN, ["--help"], {
          cwd: relCwd,
          env: { ...env, PATH: minPathDir, QUOTA_NODE_BIN: "rel-node" },
          encoding: "utf8",
        });
        assert.equal(rRel.status, 0, rRel.stderr);
        assert.equal(
          fs.readFileSync(relTrace, "utf8").trim(),
          `rel:--no-warnings ${quotaMjs} --help`
        );

        // 4. Explicit empty QUOTA_NODE_BIN="" fails closed with exit 127
        const rEmpty = spawnSync(QUOTA_BIN, ["--help"], {
          env: { ...env, PATH: minPathDir, QUOTA_NODE_BIN: "" },
          encoding: "utf8",
        });
        assert.equal(rEmpty.status, 127);
        assert.match(rEmpty.stderr, /executable node binary not found/i);

        // 5. Non-executable QUOTA_NODE_BIN fails closed with exit 127
        const rNonExec = spawnSync(QUOTA_BIN, ["--help"], {
          env: { ...env, PATH: minPathDir, QUOTA_NODE_BIN: nonExecNode },
          encoding: "utf8",
        });
        assert.equal(rNonExec.status, 127);
        assert.match(rNonExec.stderr, /executable node binary not found/i);

        // 6. Reduced PATH with QUOTA_NODE_BIN unset executes /usr/local/bin/node when present
        if (fs.existsSync("/usr/local/bin/node")) {
          const unsetEnv = { ...env, PATH: minPathDir };
          delete unsetEnv.QUOTA_NODE_BIN;
          const rReal = spawnSync(QUOTA_BIN, ["--help"], {
            env: unsetEnv,
            encoding: "utf8",
          });
          assert.equal(rReal.status, 0, rReal.stderr);
          assert.match(rReal.stdout, /Usage:/);
        }
      });
    }
  );

  process.stdout.write("All tools/quota tests passed.\n");
  } finally {
    if (activeFixtureSysBin) {
      fs.rmSync(activeFixtureSysBin, { recursive: true, force: true });
      activeFixtureSysBin = null;
    }
  }
}

run().catch((err) => {
  process.stderr.write(`${err?.stack || err}\n`);
  process.exit(1);
});

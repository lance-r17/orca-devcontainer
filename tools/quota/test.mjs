#!/usr/bin/env -S node --no-warnings
// 100% offline hermetic fixture unit & CLI suite for tools/quota.

import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { formatStatusTable, parseQuotaArgs } from "./bin/quota.mjs";
import { collectAntigravity } from "./lib/adapters/antigravity.mjs";
import {
  collectApiBalanceProvider,
  projectMonthlyCapWindow,
} from "./lib/adapters/api-balance.mjs";
import {
  CodexUsageApiKeyAuthError,
  collectCodexRpc,
} from "./lib/adapters/codex-rpc.mjs";
import { collectCopilotGh } from "./lib/adapters/copilot-gh.mjs";
import { syncSessionLogs } from "./lib/adapters/session-logs.mjs";
import { acquireSingleFlightLock, collectQuota } from "./lib/cache.mjs";
import {
  countTelemetryRows,
  insertTelemetryRows,
  openQuotaStore,
  withQuotaStore,
} from "./lib/store.mjs";

const execFileAsync = promisify(execFile);
const QUOTA_DIR = path.dirname(fileURLToPath(import.meta.url));
const QUOTA_BIN = path.join(QUOTA_DIR, "quota");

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
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "quota-test-"));
  const homeDir = path.join(sandbox, "home");
  const stateDir = path.join(sandbox, "quota-state");
  const binDir = path.join(sandbox, "bin");
  const projRoot = path.join(sandbox, "projects");
  const projState = path.join(sandbox, "proj-state");
  const projCache = path.join(sandbox, "proj-cache");
  const kbRoot = path.join(sandbox, "kb");

  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(path.join(homeDir, ".codex"), { recursive: true });
  fs.mkdirSync(path.join(homeDir, ".claude"), { recursive: true });
  fs.mkdirSync(path.join(homeDir, ".pi", "agent"), { recursive: true });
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
    PATH: `${binDir}:${process.env.PATH || "/usr/bin:/bin"}`,
    HOME: homeDir,
    QUOTA_STATE: stateDir,
    PROJ_ROOT: projRoot,
    PROJ_STATE: projState,
    PROJ_CACHE: projCache,
    KB_ROOT: kbRoot,
    GIT_TERMINAL_PROMPT: "0",
    TZ: "UTC",
  };

  try {
    return await fn({
      sandbox,
      homeDir,
      stateDir,
      binDir,
      env,
    });
  } finally {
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
    });
  });

  // 3. Copilot gh adapter
  await runTest("copilot-gh: forces --hostname github.com, normalizes 30d window, and handles 401/403/429 backoff", async () => {
    await withSandbox(async ({ env }) => {
      const dirtyEnv = { ...env, GH_HOST: "evil.enterprise.example" };
      let seenArgs = null;
      const nowMs = 1_800_000_000_000;

      const okRes = await collectCopilotGh({
        env: dirtyEnv,
        now: () => nowMs,
        runCommand: async (_cmd, args) => {
          seenArgs = args;
          return {
            code: 0,
            stdout: JSON.stringify({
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
            stderr: "",
            timedOut: false,
            stdoutOverflow: false,
            spawnError: null,
          };
        },
      });

      assert.deepEqual(seenArgs, [
        "api",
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
          stdout: "",
          stderr: "gh: Forbidden (HTTP 403)",
          timedOut: false,
          stdoutOverflow: false,
          spawnError: null,
        }),
      });
      assert.equal(fail403.status, "unavailable");
      assert.equal(fail403.retryAtMs, nowMs + 240_000);

      // 429 with Retry-After header -> strictly respected
      const fail429 = await collectCopilotGh({
        env: dirtyEnv,
        now: () => nowMs,
        previousFailures: 0,
        runCommand: async () => ({
          code: 1,
          stdout: "",
          stderr: "gh: HTTP 429 rate limit exceeded\nRetry-After: 180",
          timedOut: false,
          stdoutOverflow: false,
          spawnError: null,
        }),
      });
      assert.equal(fail429.status, "rate_limited");
      assert.equal(fail429.retryAtMs, nowMs + 180_000);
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

  // 6. Single-flight lock, 60s TTL, and --fresh retry_at_ms freeze
  await runTest("cache: single-flight lock coalescing, stale lock cleanup, 60s TTL, and --fresh retry_at_ms freeze", async () => {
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
        openrouter: async () => ({ skipped: true, status: "skipped", snapshots: [] }),
      });

      // 4 concurrent callers coalesce into 1 upstream collection.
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
      assert.equal(fs.existsSync(path.join(stateDir, "collect.lock")), false);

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

      // Stale lock (dead PID) is reclaimed cleanly and lock is released even on throw.
      const lockPath = path.join(stateDir, "collect.lock");
      fs.writeFileSync(
        lockPath,
        JSON.stringify({ pid: 999_999, token: "dead-lock", createdAtMs: 1000 }),
        "utf8"
      );
      const lock = await acquireSingleFlightLock(lockPath, { now: () => currentNow });
      assert.equal(fs.existsSync(lockPath), true);
      lock.release();
      assert.equal(fs.existsSync(lockPath), false);

      // Symlinked quota.sqlite or collect.lock must fail closed.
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
if [ "\${1:-}" = "api" ] && [ "\${2:-}" = "--hostname" ] && [ "\${3:-}" = "github.com" ] && [ "\${4:-}" = "/copilot_internal/user" ]; then
  echo '{"login":"octo","copilot_plan":"individual_pro","quota_reset_date_utc":"2026-12-31T00:00:00Z","quota_snapshots":{"premium_interactions":{"entitlement":300,"remaining":270,"percent_remaining":90}}}'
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
      assert.equal(j1.pools.length, 4);
      assert.equal(j2.pools.length, 4);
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

      assert.throws(() => parseQuotaArgs(["recommend"]), /not implemented in Phase 1/);
      for (const badCmd of ["recommend", "unknown-cmd"]) {
        await assert.rejects(
          () => execFileAsync(QUOTA_BIN, [badCmd], { env }),
          (err) => err.code === 2
        );
      }

      // Direct formatter unit check
      const formatted = formatStatusTable(j1, Date.parse("2026-12-05T15:00:00Z"));
      assert.match(formatted, /Gemini Models/);

      assertDbFreeOfStrings(stateDir, ["CLI_PROMPT_CANARY_999", ...DECOY_SECRETS]);
    });
  });

  process.stdout.write("All tools/quota tests passed.\n");
}

run().catch((err) => {
  process.stderr.write(`${err?.stack || err}\n`);
  process.exit(1);
});

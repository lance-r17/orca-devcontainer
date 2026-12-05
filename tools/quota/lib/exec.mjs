// Bounded subprocess execution and deterministic child termination helpers.

import { spawn } from "node:child_process";

/**
 * Terminate a child process cleanly with SIGTERM and a bounded SIGKILL fallback.
 */
export function terminateChildProcess(child, killGraceMs = 500) {
  if (!child) {
    return Promise.resolve();
  }
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    let killTimer = null;
    let maxWaitTimer = null;

    const finish = () => {
      if (settled) return;
      settled = true;
      if (killTimer) clearTimeout(killTimer);
      if (maxWaitTimer) clearTimeout(maxWaitTimer);
      child.off("close", finish);
      child.off("exit", finish);
      resolve();
    };

    child.once("close", finish);
    child.once("exit", finish);

    try {
      child.kill("SIGTERM");
    } catch {
      finish();
      return;
    }

    killTimer = setTimeout(() => {
      if (settled) return;
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGKILL");
        } catch {
          // Process may have exited concurrently.
        }
      }
    }, Math.max(10, killGraceMs));
    killTimer.unref?.();

    maxWaitTimer = setTimeout(finish, Math.max(50, killGraceMs + 300));
    maxWaitTimer.unref?.();
  });
}

/**
 * Run a command with strict stdout/stderr byte caps and timeout enforcement.
 */
export function runBoundedCommand(
  cmd,
  args = [],
  {
    env = process.env,
    timeoutMs = 25_000,
    maxStdoutBytes = 512 * 1024,
    maxStderrBytes = 64 * 1024,
    killGraceMs = 500,
  } = {}
) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, {
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (spawnError) {
      resolve({
        code: null,
        signal: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        stdoutOverflow: false,
        spawnError,
      });
      return;
    }

    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let stdoutOverflow = false;
    let spawnError = null;
    let settled = false;
    let killing = false;

    const timer = setTimeout(() => {
      timedOut = true;
      if (!killing) {
        killing = true;
        void terminateChildProcess(child, killGraceMs);
      }
    }, timeoutMs);
    timer.unref?.();

    const finish = (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout?.removeAllListeners();
      child.stderr?.removeAllListeners();
      child.removeAllListeners();
      resolve({
        code,
        signal,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        timedOut,
        stdoutOverflow,
        spawnError,
      });
    };

    child.stdout?.on("data", (chunk) => {
      if (stdoutOverflow) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (stdoutBytes + buf.length > maxStdoutBytes) {
        const remaining = maxStdoutBytes - stdoutBytes;
        if (remaining > 0) {
          stdoutChunks.push(buf.subarray(0, remaining));
          stdoutBytes += remaining;
        }
        stdoutOverflow = true;
        if (!killing) {
          killing = true;
          void terminateChildProcess(child, killGraceMs);
        }
        return;
      }
      stdoutChunks.push(buf);
      stdoutBytes += buf.length;
    });

    child.stderr?.on("data", (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (stderrBytes >= maxStderrBytes) return;
      const remaining = maxStderrBytes - stderrBytes;
      const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
      stderrChunks.push(slice);
      stderrBytes += slice.length;
    });

    child.on("error", (err) => {
      spawnError = err;
      finish(null, null);
    });

    child.on("close", (code, signal) => {
      finish(code, signal);
    });
  });
}

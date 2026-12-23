"use strict";

import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scrubChildEnv } from "./env-scrub.mjs";

// T003: bind `scripts/run-worker.mjs` behind the executor-adapter contract. The
// adapter is child-side only: it writes exactly one invocation to a file, runs
// the env-gated thin worker, and returns a raw child result. It owns no cursor,
// receipt, gate, or acceptance authority — the parent orchestrator does.
// T001: the shipped opt-in path constructs this adapter through
// `resolveThinWorkerAdapter` (skill-executor-handlers.mjs), which is gated on
// CSM_AGENT_SESSION_EXEC=1 and only fires with an operator-supplied handler
// module; without it the default blocked handoffs stay in place.

const MAX_STDOUT_BYTES = 16 * 1024 * 1024;
const MAX_STDERR_CHARS = 65536;
// How long pipes may stay open after the worker exits before the run is finished
// anyway.
const DRAIN_MS = 500;

// The worker leads its own process group, so killing the group also stops its
// descendants, except one that has left the group.
function killGroup(child) {
  if (typeof child.pid === "number") {
    try {
      process.kill(-child.pid, "SIGKILL");
      return;
    } catch {
      // no such group: fall back to the direct child
    }
  }
  child.kill?.("SIGKILL");
}

// A detached child does not get the signals the parent's group gets, and would
// outlive it, so the parent passes them on. One handler serves all of them.
const liveWorkers = new Set();
const PASSED_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];

function stopLiveWorkers() {
  for (const stop of liveWorkers) stop();
}

function onParentSignal(name) {
  stopLiveWorkers();
  // With no other listener the signal would have ended the parent: let it.
  if (process.listenerCount(name) > 1) return;
  process.removeListener(name, onParentSignal);
  process.kill(process.pid, name);
}

// Runs `stop` if the parent is signalled or exits before the returned function
// is called.
export function trackWorker(stop) {
  if (liveWorkers.size === 0) {
    // First, so that no other listener has removed itself before the count.
    for (const name of PASSED_SIGNALS) process.prependListener(name, onParentSignal);
    process.on("exit", stopLiveWorkers);
  }
  liveWorkers.add(stop);
  return () => {
    liveWorkers.delete(stop);
    if (liveWorkers.size > 0) return;
    for (const name of PASSED_SIGNALS) process.removeListener(name, onParentSignal);
    process.removeListener("exit", stopLiveWorkers);
  };
}

function run(spawnFn, file, args, env, { timeoutMs, maxOutputBytes, signal }) {
  return new Promise((resolve) => {
    // The IPC channel is how the worker learns that the parent has died without
    // being able to tell it (SIGKILL, crash).
    const stdio = ["ignore", "pipe", "pipe", "ipc"];
    const child = spawnFn(file, args, { env, detached: true, stdio });
    const chunks = [];
    let size = 0;
    let stderr = "";
    let stopped = null;
    let drainTimer = null;
    let settled = false;
    let untrack = null;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      // However the worker ended, nothing it started in its group outlives it.
      killGroup(child);
      clearTimeout(timer);
      clearTimeout(drainTimer);
      signal?.removeEventListener?.("abort", onAbort);
      untrack?.();
      child.stdout?.destroy?.();
      child.stderr?.destroy?.();
      resolve({ code, stopped, stdout: Buffer.concat(chunks).toString("utf8"), stderr });
    };
    const stop = (reason) => {
      stopped ??= reason;
      killGroup(child);
    };
    child.stdout?.on("data", (chunk) => {
      if (size > maxOutputBytes) return;
      const bytes = Buffer.from(chunk);
      size += bytes.length;
      if (size > maxOutputBytes) stop("too-large");
      else chunks.push(bytes);
    });
    child.stderr?.on("data", (chunk) => {
      stderr = (stderr + String(chunk)).slice(-MAX_STDERR_CHARS);
    });
    untrack = trackWorker(() => stop("cancelled"));
    const timer = setTimeout(() => stop("timeout"), timeoutMs);
    const onAbort = () => stop("cancelled");
    signal?.addEventListener?.("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
    child.on("error", (error) => {
      stderr = `${stderr}${error.message}`;
      finish(null);
    });
    child.on("exit", (code) => {
      drainTimer = setTimeout(() => finish(code), DRAIN_MS);
    });
    child.on("close", finish);
  });
}

function stoppedResult(stopped, timeoutMs, maxOutputBytes) {
  if (stopped === "too-large")
    return {
      status: "blocked",
      failure: {
        class: "runtime",
        code: "thin-worker-result-too-large",
        message: `thin worker wrote more than ${maxOutputBytes} bytes`,
      },
    };
  return {
    status: "failed",
    failure:
      stopped === "cancelled"
        ? { class: "timeout", code: "cancelled", message: "execution cancelled" }
        : {
            class: "timeout",
            code: "thin-worker-timeout",
            message: `thin worker did not finish within ${timeoutMs}ms`,
          },
  };
}

function toRawChildResult(short) {
  if (short.status === "completed")
    return {
      status: "completed",
      childReceipt: short.receipt ?? null,
      evidence: short.artifacts ?? [],
      outputArtifactRefs: short.artifacts ?? [],
      technical: null,
      functional: null,
    };
  return {
    status: short.status === "failed" ? "failed" : "blocked",
    failure: short.failure ?? {
      class: "runtime",
      code: "thin-worker-failed",
      message: "worker failed",
    },
  };
}

export function createThinWorkerAdapter({
  workerScript,
  handlerPath = null,
  spawnFn = spawn,
  timeoutMs = 60_000,
  maxOutputBytes = MAX_STDOUT_BYTES,
  env = {},
} = {}) {
  if (typeof workerScript !== "string" || workerScript.length < 1)
    throw new TypeError("thin worker adapter requires workerScript");
  const invoke = async (request, options = {}) => {
    if (options.signal?.aborted)
      return {
        status: "failed",
        failure: { class: "timeout", code: "cancelled", message: "execution cancelled" },
      };
    const dir = await mkdtemp(join(tmpdir(), "csm-thin-worker-"));
    try {
      const invocationPath = join(dir, "invocation.json");
      await writeFile(invocationPath, `${JSON.stringify(request)}\n`);
      const args = [workerScript, "--invocation", invocationPath];
      if (handlerPath) args.push("--handler", handlerPath);
      const childEnv = { ...scrubChildEnv(process.env), ...env, CSM_AGENT_SESSION_EXEC: "1" };
      const { code, stopped, stdout, stderr } = await run(
        spawnFn,
        process.execPath,
        args,
        childEnv,
        { timeoutMs, maxOutputBytes, signal: options.signal },
      );
      if (stopped) return stoppedResult(stopped, timeoutMs, maxOutputBytes);
      if (code !== 0)
        return {
          status: "blocked",
          failure: {
            class: "runtime",
            code: "thin-worker-failed",
            message: stderr.trim() || `thin worker exited ${code}`,
          },
        };
      let short;
      try {
        short = JSON.parse(stdout.trim().split("\n").at(-1));
      } catch {
        return {
          status: "blocked",
          failure: {
            class: "runtime",
            code: "thin-worker-invalid-result",
            message: "thin worker did not return JSON",
          },
        };
      }
      if (!["completed", "failed", "blocked"].includes(short.status))
        return {
          status: "blocked",
          failure: {
            class: "runtime",
            code: "thin-worker-invalid-result",
            message: "thin worker returned an invalid status",
          },
        };
      return toRawChildResult(short);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };
  // T003: the executor-adapter contract used by the registry/handlers is an
  // `.execute({ input, signal, context })` callback that returns a raw child
  // result. This is a thin translation over `invoke` so the entry can be
  // registered like every other adapter; authority stays with the parent.
  const execute = async ({ input, signal, context } = {}) => {
    if (!context || typeof context !== "object" || typeof context.owner !== "string")
      throw new TypeError("thin worker adapter requires a child context");
    const result = await invoke(
      {
        invocationId: context.invocationId ?? null,
        parentRunId: context.parentRunId ?? null,
        childRunId: context.runId,
        phaseId: context.phaseId ?? null,
        edgeId: context.edgeId ?? null,
        skill: context.owner,
        attempt: context.attempt,
        input: input ?? {},
      },
      { signal },
    );
    if (result.status === "completed")
      return {
        status: "completed",
        effects: [],
        artifacts: result.outputArtifactRefs ?? [],
        receipt: result.childReceipt,
        evidence: [],
        output: null,
        technical: [],
        functional: [],
      };
    return {
      status: result.status === "failed" ? "failed" : "blocked",
      effects: [],
      artifacts: [],
      receipt: null,
      evidence: [],
      failure: result.failure ?? {
        class: "runtime",
        code: "thin-worker-failed",
        message: "worker failed",
      },
    };
  };
  return Object.freeze({ invoke, execute });
}

"use strict";

// The detached thin worker ends with its parent (B-10), and the env scrub drops
// the remaining credential names (X-Ba-2).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { scrubChildEnv } from "../csm-orchestrate/lib/env-scrub.mjs";
import { createThinWorkerAdapter } from "../csm-orchestrate/lib/thin-worker-adapter.mjs";

const adapterUrl = new URL("../csm-orchestrate/lib/thin-worker-adapter.mjs", import.meta.url);
const workerScript = fileURLToPath(new URL("../scripts/run-worker.mjs", import.meta.url));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(condition, label) {
  for (let i = 0; i < 400 && !condition(); i += 1) await sleep(25);
  assert.ok(condition(), label);
}

// A parent process running one worker whose handler has a child of its own.
async function startParent(t, extra = "") {
  const dir = await mkdtemp(join(tmpdir(), "g1-worker-"));
  const pidFile = join(dir, "pids.json");
  const handler = join(dir, "handler.mjs");
  await writeFile(
    handler,
    `import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
export const execute = async () => {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"]);
  writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify([process.pid, child.pid]));
  await new Promise((resolve) => setTimeout(resolve, 30000));
};`,
  );
  const script = join(dir, "parent.mjs");
  await writeFile(
    script,
    `import { createThinWorkerAdapter } from ${JSON.stringify(adapterUrl.href)};
${extra}
const adapter = createThinWorkerAdapter({ workerScript: ${JSON.stringify(workerScript)}, handlerPath: ${JSON.stringify(handler)} });
const result = await adapter.invoke({});
const left = ["SIGINT", "SIGTERM", "SIGHUP", "exit"].map((name) => process.listenerCount(name));
process.stdout.write(JSON.stringify({ code: result.failure?.code, left }));`,
  );
  const parent = spawn(process.execPath, [script], {
    detached: true,
    stdio: ["pipe", "pipe", "inherit"],
  });
  let stdout = "";
  parent.stdout.on("data", (chunk) => (stdout += chunk));
  const exited = new Promise((resolve) =>
    parent.on("close", (code, signal) => resolve({ code, signal, stdout })),
  );
  let pids = [];
  t.after(async () => {
    for (const pid of [...pids, parent.pid]) if (alive(pid)) process.kill(pid, "SIGKILL");
    await rm(dir, { recursive: true, force: true });
  });
  await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").endsWith("]"), "started");
  pids = JSON.parse(readFileSync(pidFile, "utf8"));
  return { parent, exited, pids };
}

const gone = (pids) => until(() => !pids.some(alive), "the worker and its child are dead");

for (const name of ["SIGINT", "SIGTERM"])
  test(`B-10: ${name} to the parent's group ends the worker's group`, async (t) => {
    const { parent, exited, pids } = await startParent(t);
    process.kill(-parent.pid, name);
    assert.equal((await exited).signal, name, "the parent still dies of the signal");
    await gone(pids);
  });

test("B-10: a parent with its own signal listener keeps its behaviour", async (t) => {
  const { parent, exited, pids } = await startParent(
    t,
    `process.once("SIGINT", () => process.stderr.write(""));`,
  );
  process.kill(parent.pid, "SIGINT");
  const outcome = await exited;
  assert.deepEqual([outcome.code, outcome.signal], [0, null]);
  assert.deepEqual(JSON.parse(outcome.stdout), { code: "cancelled", left: [0, 0, 0, 0] });
  await gone(pids);
});

test("B-10: a parent that exits takes the worker with it", async (t) => {
  const { parent, exited, pids } = await startParent(
    t,
    `process.stdin.once("data", () => process.exit(7));`,
  );
  parent.stdin.write("go\n");
  assert.equal((await exited).code, 7);
  await gone(pids);
});

test("B-10: a worker whose parent is killed outright ends its own group", async (t) => {
  const { parent, pids } = await startParent(t);
  process.kill(parent.pid, "SIGKILL");
  await gone(pids);
});

const listeners = () =>
  ["SIGINT", "SIGTERM", "SIGHUP", "exit"].map((name) => process.listenerCount(name));

test("B-10: signal handlers are removed when the worker ends", async () => {
  const before = listeners();
  const adapter = createThinWorkerAdapter({ workerScript });
  await Promise.all([adapter.invoke({}), adapter.invoke({})]);
  assert.deepEqual(listeners(), before);
});

test("X-Ba-2: the remaining credential names are scrubbed", () => {
  const dropped = [
    "OP_SESSION_acme",
    "OP_SESSION_my",
    "COOKIES",
    "SESSION_STORE",
    "DBPASS",
    "SIGNINGKEY",
    "MASTERKEY",
    "DISCORDWEBHOOK",
    "SSH_PRIVATE",
    "SSH_PRIVATE_PEM",
  ];
  const kept = ["PATH", "HOME", "BYPASS", "COMPASS", "OP_ACCOUNT", "KEYBOARD"];
  const env = Object.fromEntries([...dropped, ...kept].map((name) => [name, "x"]));
  assert.deepEqual(Object.keys(scrubChildEnv(env)), kept);
});

test("X-Ba-2: a URL password containing a slash is scrubbed", () => {
  const scheme = "postgres://";
  const env = {
    A: `${scheme}u:p/q@h/db`,
    B: `${scheme}u:p#q?r@h/db`,
    C: "https://registry.example:4873/@scope/name",
    D: "http://localhost:3000",
    E: "https://h.example/a:b@c",
  };
  assert.deepEqual(Object.keys(scrubChildEnv(env)), ["C", "D", "E"]);
});

test("X-Ba-2: an SK name segment is scrubbed", () => {
  const dropped = ["STRIPE_SK", "SK", "SK_LIVE", "app.sk"];
  const kept = ["TASK", "DISK_SIZE", "SKIP_X", "SKETCH", "FLASK_ENV"];
  const env = Object.fromEntries([...dropped, ...kept].map((name) => [name, "x"]));
  assert.deepEqual(Object.keys(scrubChildEnv(env)), kept);
});

"use strict";

// The agent session is detached, so the parent has to end it: on a signal, on
// its own exit, and when it is killed outright. The agent is a stub script.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const EXECUTOR = pathToFileURL(
  join(import.meta.dirname, "..", "scripts", "lib", "agent-session-executor.mjs"),
).href;
const digest = `sha256:${"a".repeat(64)}`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function until(check, ms = 15_000) {
  const end = Date.now() + ms;
  while (!check() && Date.now() < end) await sleep(25);
  return check();
}

// Starts a parent running one session; resolves once the agent and its own child
// are running.
async function startSession(t, parentExtra = "") {
  const root = mkdtempSync(join(tmpdir(), "g2-signals-"));
  mkdirSync(join(root, ".git"));
  const pids = join(root, "pids");
  const cli = join(root, "agent.cjs");
  writeFileSync(
    cli,
    `#!${process.execPath}
const child = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(()=>{},60000)"]);
require("node:fs").writeFileSync(${JSON.stringify(pids)}, process.pid + " " + child.pid + " ");
setTimeout(() => {}, 60000);
`,
  );
  chmodSync(cli, 0o755);
  const request = {
    invocationId: "invocation-x",
    parentRunId: "run-p",
    childRunId: "run-c",
    phaseId: "phase-x",
    edgeId: "edge-x",
    skill: "csm-build",
    attempt: 0,
    inputSchema: "a",
    inputSchemaDigest: digest,
    outputSchema: "csm-build-output/1",
    outputSchemaDigest: digest,
    input: {},
  };
  const script = join(root, "parent.mjs");
  writeFileSync(
    script,
    `process.env.CSM_AGENT_SESSION_EXEC = "1";
const { createCsmBuildAgentSessionExecutor } = await import(${JSON.stringify(EXECUTOR)});
${parentExtra}
await createCsmBuildAgentSessionExecutor(${JSON.stringify({ agentCli: cli, worktreeRoot: root, pollIntervalMs: 50, timeoutMs: 60_000 })})
  .execute(${JSON.stringify(request)});
`,
  );
  const parent = spawn(process.execPath, [script], { detached: true, stdio: "ignore" });
  const exited = new Promise((resolve) =>
    parent.on("exit", (code, signal) => resolve({ code, signal })),
  );
  let session = [];
  t.after(() => {
    for (const pid of [parent.pid, ...session])
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already gone
      }
    rmSync(root, { recursive: true, force: true });
  });
  const ready = () => existsSync(pids) && readFileSync(pids, "utf8").split(" ").length === 3;
  assert.ok(await until(ready), "the stub agent did not start");
  session = readFileSync(pids, "utf8").trim().split(" ").map(Number);
  return { parent, exited, session };
}

const gone = (session) => until(() => !session.some(alive), 5000);

for (const name of ["SIGINT", "SIGTERM", "SIGHUP", "SIGKILL"])
  test(`X-Ba-1: ${name} to the parent's group ends the agent session`, async (t) => {
    const { parent, exited, session } = await startSession(t);
    process.kill(-parent.pid, name);
    assert.equal((await exited).signal, name);
    assert.ok(await gone(session), "the agent session outlived its parent");
  });

test("X-Ba-1: a parent that exits ends the agent session", async (t) => {
  const { parent, exited, session } = await startSession(
    t,
    `process.on("SIGUSR2", () => process.exit(7));`,
  );
  parent.kill("SIGUSR2");
  assert.equal((await exited).code, 7);
  assert.ok(await gone(session), "the agent session outlived its parent");
});

const counts = () => ["SIGINT", "SIGTERM", "SIGHUP", "exit"].map((n) => process.listenerCount(n));

test("X-Ba-1: the signal listeners are removed when the session ends", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "g2-signals-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".git"));
  const before = counts();
  const { createCsmBuildAgentSessionExecutor } = await import(EXECUTOR);
  const previous = process.env.CSM_AGENT_SESSION_EXEC;
  process.env.CSM_AGENT_SESSION_EXEC = "1";
  t.after(() => {
    if (previous === undefined) delete process.env.CSM_AGENT_SESSION_EXEC;
    else process.env.CSM_AGENT_SESSION_EXEC = previous;
  });
  const result = await createCsmBuildAgentSessionExecutor({
    agentCli: "/usr/bin/true",
    worktreeRoot: root,
    pollIntervalMs: 20,
    timeoutMs: 500,
  }).execute({ childRunId: "run-c", skill: "csm-build", outputSchema: "o", input: {} });
  assert.equal(result.status, "failed");
  assert.deepEqual(counts(), before);
});

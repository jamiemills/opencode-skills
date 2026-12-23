// T003 (PART A): runner CLI contract. Invoking scripts/csm-continue.mjs against
// a fixture build-state + plan prints a decision JSON and exits 0.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { CsmContinuePlugin } from "../../scripts/opencode-plugin/csm-continue.js";

const cliPath = path.join(import.meta.dirname, "..", "..", "scripts", "csm-continue.mjs");

function writeFixture(dir, { status = "in_progress", taskStatus = "pending" } = {}) {
  const recordPath = path.join(dir, "build-state.json");
  const planPath = path.join(dir, "plan.json");
  writeFileSync(
    recordPath,
    JSON.stringify({
      schema: "csm-build-state/1",
      status,
      control: { activeTasks: [] },
      tasks: [{ taskId: "T001", status: taskStatus }],
    }),
  );
  writeFileSync(
    planPath,
    JSON.stringify({
      schema: "csm-plan/2",
      status,
      tasks: [{ taskId: "T001", status: taskStatus }],
    }),
  );
  return { recordPath, planPath };
}

function runCli(...args) {
  return spawnSync(process.execPath, [cliPath, ...args], { encoding: "utf8" });
}

test("prints a continue decision carrying the run paths and exits 0", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "csm-continue-cli-"));
  try {
    const { recordPath, planPath } = writeFixture(dir);
    const result = runCli("--record", recordPath, "--plan", planPath);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    const decision = JSON.parse(result.stdout);
    assert.equal(decision.action, "continue");
    assert.equal(decision.reason, "work-remaining");
    assert.match(decision.command, /loop-guard\.mjs/);
    assert.ok(decision.command.includes(recordPath));
    assert.ok(decision.command.includes(planPath));
    assert.deepEqual(Object.keys(decision), ["action", "reason", "command"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("prints a stop/no-work-remaining decision for a terminal run", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "csm-continue-cli-done-"));
  try {
    const { recordPath, planPath } = writeFixture(dir, {
      status: "complete",
      taskStatus: "completed",
    });
    const result = runCli("--record", recordPath, "--plan", planPath);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), {
      action: "stop",
      reason: "no-work-remaining",
      command: null,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function withTemp(body) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "csm-continue-cli-parity-"));
  return Promise.resolve(body(dir)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

function decide(dir, ...args) {
  const result = spawnSync(process.execPath, [cliPath, ...args], { cwd: dir, encoding: "utf8" });
  return JSON.parse(result.stdout);
}

function writeJson(dir, rel, value) {
  mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  writeFileSync(path.join(dir, rel), JSON.stringify(value));
}

async function pluginPrompts(dir) {
  let prompts = 0;
  const client = { session: { prompt: async () => (prompts += 1) } };
  const hooks = await CsmContinuePlugin({ client, directory: dir });
  await hooks.event({ event: { type: "session.idle", properties: { sessionID: "s" } } });
  return prompts;
}

const ACTIVE = ".agents/csm-build-state/active.json";

test("E-15: CLI and plugin agree on a record with no recognizable work", async () => {
  await withTemp(async (dir) => {
    writeJson(dir, ACTIVE, {});
    assert.equal(decide(dir).action, "continue");
    assert.equal(await pluginPrompts(dir), 1);
  });
});

test("E-15: without flags the CLI replays the discovered run, not a finished default", () =>
  withTemp((dir) => {
    assert.deepEqual(decide(dir), { action: "stop", reason: "no-active-run", command: null });
    writeJson(dir, ACTIVE, { status: "in_progress", tasks: [{ status: "pending" }] });
    assert.equal(decide(dir).action, "continue");
  }));

test("E-15: the CLI applies the plugin's budget and no-progress state", async () => {
  await withTemp(async (dir) => {
    writeJson(dir, ACTIVE, { status: "in_progress", tasks: [{ status: "pending" }] });
    assert.equal(await pluginPrompts(dir), 1);
    assert.equal(decide(dir).reason, "no-progress");
    process.env.CSM_CONTINUE_MAX = "1";
    try {
      assert.equal(decide(dir).reason, "budget-exhausted");
    } finally {
      delete process.env.CSM_CONTINUE_MAX;
    }
  });
});

test("E-14: the CLI does not accept an unrelated plan as proof of completion", () =>
  withTemp((dir) => {
    writeJson(dir, "state.json", {
      schema: "csm-build-state/2",
      status: "in_progress",
      control: { currentState: "CHECKPOINT", activeTasks: [] },
      provenance: { sourcePlan: "art-mine" },
    });
    writeJson(dir, "other.json", { schema: "csm-plan/2", artifactId: "art-other", tasks: [] });
    writeJson(dir, "junk.json", { hello: 1 });
    for (const plan of ["other.json", "junk.json"])
      assert.equal(decide(dir, "--record", "state.json", "--plan", plan).action, "continue", plan);
    writeJson(dir, "mine.json", { schema: "csm-plan/2", artifactId: "art-mine", tasks: [] });
    assert.equal(
      decide(dir, "--record", "state.json", "--plan", "mine.json").reason,
      "no-work-remaining",
    );
  }));

test("E-15: --plan naming the record's own re-issued plan is accepted, as the plugin does", () =>
  withTemp((dir) => {
    writeJson(dir, "state.json", {
      schema: "csm-build-state/2",
      status: "in_progress",
      control: { currentState: "CHECKPOINT", activeTasks: [] },
      inputs: [{ name: "plan", path: "plan.json" }],
      provenance: { sourcePlan: "art-first-issue" },
    });
    writeJson(dir, "plan.json", { schema: "csm-plan/2", artifactId: "art-second", tasks: [] });
    assert.equal(
      decide(dir, "--record", "state.json", "--plan", "plan.json").reason,
      "no-work-remaining",
    );
  }));

// No `completion` block: the top-level live status alone is not outstanding work.
const buildState = (schema, status, currentState) => ({
  schema,
  runId: "r",
  status,
  control: { currentState, activeTasks: [] },
});

test("E-15: CLI and plugin agree on a build state whose plan cannot be read", async () => {
  const cases = [
    [buildState("csm-build-state/2", "complete", "COMPLETE"), "stop"],
    [buildState("csm-build-state/2", "superseded", "SUPERSEDED"), "stop"],
    [buildState("csm-build-state/2", "blocked", "BLOCKED"), "pause"],
    [buildState("csm-build-state/3", "in_progress", "CHECKPOINT"), "stop"],
    [buildState("csm-build-state/2", "in_progress", "CHECKPOINT"), "continue"],
  ];
  for (const [record, action] of cases)
    await withTemp(async (dir) => {
      writeJson(dir, ACTIVE, record);
      const label = `${record.schema} ${record.status}`;
      // The CLI first: it writes nothing, the plugin spends budget.
      assert.equal(decide(dir).action, action, label);
      assert.equal(decide(dir, "--record", ACTIVE).action, action, label);
      assert.equal(await pluginPrompts(dir), action === "continue" ? 1 : 0, label);
    });
});

test("FU-099: an unknown build-state revision stops and says so", () =>
  withTemp((dir) => {
    const stop = { action: "stop", reason: "unknown-revision", command: null };
    for (const [status, currentState, tasks] of [
      ["in_progress", "SELECT"],
      ["in_progress", "SELECT", [{ taskId: "T001", status: "pending" }]],
      ["complete", "COMPLETE"],
    ]) {
      writeJson(dir, "state.json", {
        ...buildState("csm-build-state/3", status, currentState),
        ...(tasks ? { tasks } : {}),
      });
      assert.deepEqual(decide(dir, "--record", "state.json"), stop, `${status} ${tasks?.length}`);
    }
  }));

test("CO-16: a stored entry without a count gets the whole budget", () =>
  withTemp(async (dir) => {
    const STATE = ".agents/state/csm-continue.json";
    writeJson(dir, STATE, { schema: "csm-continue-state/1", runs: { r: {} } });
    const stored = [];
    let prompts = 0;
    for (let step = 1; step <= 7; step += 1) {
      // Progress between idles, so only the budget can stop the run.
      writeJson(dir, ACTIVE, { runId: "r", status: "in_progress", tasks: [{ status: "p" }], step });
      prompts += await pluginPrompts(dir);
      stored.push(JSON.parse(readFileSync(path.join(dir, STATE), "utf8")).runs.r.continues);
    }
    assert.deepEqual(stored, [1, 2, 3, 4, 5, 5, 5]);
    assert.equal(prompts, 5);
  }));

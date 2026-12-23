// Regression tests for the csm-plan guard/closure defects found by the repo
// review: E-02b, E-05b, E-06, E-17, E-18a and L-07a.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { digest } from "../lib/schema-runtime/index.mjs";
import {
  appendPlanJournal,
  createPlanArtifact,
  readPlanArtifact,
  resumePlanArtifact,
  validatePlanArtifact,
  writePlanArtifact,
} from "../csm-plan/lib/plan.mjs";
import {
  closePlan,
  createEvaluatorReceipt,
  loopGuard,
  supersedePlanArtifact,
} from "../csm-plan/lib/loop-evaluator.mjs";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const AT = "2026-12-22T00:00:00Z";
// macOS reaches /tmp through a root-owned system symlink; name it explicitly so
// the case does not depend on the caller's TMPDIR.
const SYSTEM_TMP = process.platform === "darwin" ? "/tmp" : tmpdir();

async function tempDir(t, base = tmpdir()) {
  const dir = await mkdtemp(join(base, "csm-plan-rr-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function task(number, status = "completed", extra = {}) {
  return {
    taskId: `T00${number}`,
    ordinal: number,
    status,
    acceptanceSignal: "`node --test` passes (exit 0)",
    ...extra,
  };
}

function plan({ planId = "rr-plan", tasks = [task(1)], schemaRevision = 2, ...rest } = {}) {
  return createPlanArtifact({ planId, schemaRevision, tasks, ...rest });
}

function complete(value, extra = {}) {
  return appendPlanJournal(value, {
    timestamp: AT,
    cycle: value.control.cycle,
    transition: `${value.control.currentState} -> COMPLETE`,
    evidence: "close",
    nextState: "COMPLETE",
    ...extra,
  });
}

function withoutDigest({ digest: _stored, ...body }) {
  return body;
}

test("E-02b: the guard still runs when invoked through a symlinked path", async (t) => {
  const dir = await tempDir(t);
  const link = join(dir, "li#nk %41");
  await symlink(ROOT, link);
  const record = join(dir, "record.json");
  await writeFile(record, JSON.stringify(plan({ tasks: [task(1, "pending")] })));
  const result = spawnSync(
    process.execPath,
    [join(link, "csm-plan", "lib", "loop-evaluator.mjs"), "guard", "--record", record],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 2, `${result.stdout}${result.stderr}`);
  assert.match(result.stderr, /loop-guard: work remains/);
});

test("E-05b: appendPlanJournal cannot complete a plan with open work", () => {
  for (const schemaRevision of [1, 2])
    for (const status of ["pending", "in_progress", "blocked"]) {
      const value = plan({ schemaRevision, tasks: [task(1, status)] });
      assert.throws(() => complete(value), { code: "pending-work" }, `${schemaRevision} ${status}`);
    }
  const active = plan({ control: { activeTasks: ["T001"] } });
  assert.throws(() => complete(active), { code: "pending-work" });
  assert.throws(() => complete(plan({ schemaRevision: 1, tasks: [] })), { code: "empty-plan" });
});

test("E-05b: a csm-plan/2 record needs a passing bound receipt to complete", () => {
  const value = plan();
  assert.throws(() => complete(value), { code: "missing-evaluator-receipt" });
  const other = createEvaluatorReceipt(plan({ planId: "rr-other" }));
  assert.throws(() => complete(value, { receipt: other }), { code: "evaluator-receipt-mismatch" });
  const closed = complete(value, { receipt: createEvaluatorReceipt(value) });
  assert.equal(closed.status, "complete");
  assert.deepEqual(validatePlanArtifact(closed), { valid: true, errors: [] });
});

test("E-06: closePlan refuses a receipt evaluated for a different plan", () => {
  const done = plan();
  for (const other of [
    plan({ planId: "rr-other" }),
    plan({ goal: { statement: "different" } }),
    plan({ acceptanceCriteria: [{ id: "AC-1", criterion: "different" }] }),
    plan({ control: { cycle: 3 } }),
  ])
    assert.throws(() => closePlan(done, { receipt: createEvaluatorReceipt(other) }), {
      code: "evaluator-receipt-mismatch",
    });
});

test("E-06: closePlan refuses a self-issued receipt that names no inputs", () => {
  const body = { format: "csm-plan-evaluator-receipt/1", verdict: "complete" };
  assert.throws(() => closePlan(plan(), { receipt: { ...body, receiptDigest: digest(body) } }), {
    code: "invalid-evaluator-receipt",
  });
});

test("E-06: a journaled receipt from an earlier cycle is stale", () => {
  const done = plan();
  const later = appendPlanJournal(done, {
    timestamp: AT,
    cycle: 0,
    transition: "NOT_STARTED -> VERIFY",
    evidence: "verified",
    nextState: "VERIFY",
    receipt: createEvaluatorReceipt(done),
  });
  assert.equal(closePlan(later).status, "complete");
  const next = structuredClone(later);
  next.control.cycle = 1;
  assert.throws(() => closePlan(next), { code: "evaluator-receipt-mismatch" });
});

test("E-06: a plan with no tasks is never complete", () => {
  const empty = plan({ tasks: [] });
  assert.equal(createEvaluatorReceipt(empty).verdict, "continue");
  assert.equal(loopGuard(empty).done, false);
  assert.throws(() => closePlan(empty, { receipt: createEvaluatorReceipt(empty) }), {
    code: "empty-plan",
  });
});

test("E-17: journaled and resumed records carry the digest of their new content", async (t) => {
  const paused = appendPlanJournal(plan({ tasks: [task(1, "pending")] }), {
    timestamp: AT,
    cycle: 0,
    transition: "NOT_STARTED -> PAUSED",
    evidence: "quota",
    nextState: "PAUSED",
  });
  assert.equal(paused.digest, digest(withoutDigest(paused)));
  const resumed = resumePlanArtifact(paused, { timestamp: AT });
  assert.equal(resumed.digest, digest(withoutDigest(resumed)));
  const root = await tempDir(t, SYSTEM_TMP);
  const path = join(root, "record.json");
  await writeFile(path, JSON.stringify(resumed));
  assert.equal((await readPlanArtifact(path)).control.currentState, "RECOVER");
});

test("E-18a: cyclic, self, dangling and malformed dependsOn are refused", () => {
  const cases = {
    cycle: [["T002"], ["T003"], ["T001"]],
    self: [["T001"], [], []],
    dangling: [[], ["T999"], []],
    malformed: ["T002", [], []],
  };
  for (const [name, dependencies] of Object.entries(cases))
    assert.throws(
      () =>
        plan({
          tasks: dependencies.map((dependsOn, index) => task(index + 1, "pending", { dependsOn })),
        }),
      /dependsOn/,
      name,
    );
  const diamond = [[], ["T001"], ["T001"], ["T002", "T003"]];
  assert.doesNotThrow(() =>
    plan({
      tasks: diamond.map((dependsOn, index) => task(index + 1, "pending", { dependsOn })),
    }),
  );
});

test("L-07a: plans can be written and read through a system symlinked directory", async (t) => {
  const root = await tempDir(t, SYSTEM_TMP);
  const path = join(root, ".agents", "plans", "2026-12-22-rr-system-tmp-csm.json");
  const value = plan({ tasks: [task(1, "pending")] });
  await writePlanArtifact(path, value);
  assert.equal((await readPlanArtifact(path)).artifactId, value.artifactId);
});

test("L-07a: a user-controlled symlink in the plan path is still refused", async (t) => {
  const root = await tempDir(t);
  await symlink(await tempDir(t), join(root, ".agents"));
  const path = join(root, ".agents", "plans", "2026-12-22-rr-symlink-csm.json");
  await assert.rejects(() => writePlanArtifact(path, plan()), { code: "symlink-path" });
});

// A /2 record claiming completion that never went through the closing path.
function bornComplete(tasks, { receipt } = {}) {
  const base = plan({ tasks });
  return {
    ...withoutDigest(base),
    status: "complete",
    control: {
      ...base.control,
      status: "complete",
      currentState: "COMPLETE",
      nextTransition: "none (terminal)",
    },
    journal: [
      {
        sequence: 0,
        timestamp: AT,
        cycle: 0,
        transition: "VERIFY -> COMPLETE",
        tasks: [],
        evidence: "claimed",
        nextState: "COMPLETE",
        ...(receipt ? { receipt } : {}),
      },
    ],
  };
}

async function planPath(t, name = "born") {
  return join(await tempDir(t), ".agents", "plans", `2026-12-22-${name}-csm.json`);
}

test("E-05b: the writer refuses a new complete /2 plan with open, no or unevaluated work", async (t) => {
  for (const [name, value, code] of [
    ["open", bornComplete([task(1, "pending")]), "pending-work"],
    ["empty", bornComplete([]), "empty-plan"],
    ["unevaluated", bornComplete([task(1)]), "missing-evaluator-receipt"],
    [
      "continue",
      bornComplete([task(1)], {
        receipt: createEvaluatorReceipt(plan({ tasks: [task(1, "pending")] })),
      }),
      "evaluator-not-passing",
    ],
  ]) {
    // FU-092: the validator also refuses open or empty work from the cutoff on;
    // only the writer and the closing path judge the receipt.
    const refusedByValidator = ["open", "empty"].includes(name);
    assert.equal(validatePlanArtifact(value).valid, !refusedByValidator, name);
    const path = await planPath(t, name);
    await assert.rejects(() => writePlanArtifact(path, value), { code }, name);
    await assert.rejects(() => readPlanArtifact(path), { code: "ENOENT" }, name);
  }
});

test("E-05b: the writer accepts closed plans, drafts and /1 records", async (t) => {
  const open = plan({ tasks: [task(1)] });
  const closed = closePlan(open, { receipt: createEvaluatorReceipt(open), timestamp: AT });
  await writePlanArtifact(await planPath(t, "closed"), closed);
  await writePlanArtifact(await planPath(t, "draft"), plan({ tasks: [task(1, "pending")] }));
  const legacy = complete(plan({ tasks: [task(1)], schemaRevision: 1 }));
  await writePlanArtifact(await planPath(t, "legacy"), legacy);
});

test("E-13: a plan cannot be superseded by itself", () => {
  const value = plan({ tasks: [task(1, "pending")] });
  assert.throws(() => supersedePlanArtifact(value, { successor: value, reason: "self" }), {
    code: "invalid-supersession",
  });
});

test("W12: malformed tasks are reported by the validator, not thrown", () => {
  for (const tasks of [[null], "x", [task(1), 7], {}, null])
    for (const schemaRevision of [1, 2]) {
      const result = validatePlanArtifact({ ...plan({ schemaRevision }), tasks });
      assert.equal(result.valid, false, JSON.stringify(tasks));
      assert.ok(result.errors.some((error) => error.startsWith("/tasks")));
    }
});

function journaledAt(value, timestamp) {
  const next = structuredClone(value);
  next.journal[0].timestamp = timestamp;
  return next;
}

test("FU-092: a complete /2 plan with open or no tasks is invalid from the cutoff on", () => {
  for (const tasks of [[task(1), task(2, "pending")], [task(1, "blocked")], []]) {
    for (const timestamp of ["2026-10-01T00:00:00Z", AT]) {
      const result = validatePlanArtifact(journaledAt(bornComplete(tasks), timestamp));
      assert.equal(result.valid, false, `${timestamp} ${JSON.stringify(tasks)}`);
      assert.ok(result.errors.some((error) => error.startsWith("/tasks")));
    }
    assert.deepEqual(
      validatePlanArtifact(journaledAt(bornComplete(tasks), "2026-09-30T23:59:59Z")),
      { valid: true, errors: [] },
      JSON.stringify(tasks),
    );
  }
  assert.deepEqual(validatePlanArtifact(bornComplete([task(1)])), { valid: true, errors: [] });
});
test("FU-092: a receipt does not survive a change to the task list", () => {
  const value = plan();
  const receipt = createEvaluatorReceipt(value);
  const changed = structuredClone(value);
  changed.tasks[0].acceptanceSignal = "`node --test other.mjs` passes (exit 0)";
  assert.throws(() => closePlan(changed, { receipt }), { code: "evaluator-receipt-mismatch" });
  const added = structuredClone(value);
  added.tasks.push(task(2));
  assert.throws(() => closePlan(added, { receipt }), { code: "evaluator-receipt-mismatch" });

  // A journaled receipt is no different: the cursor may move, the tasks may not.
  const journaled = appendPlanJournal(value, {
    timestamp: AT,
    cycle: 0,
    transition: "NOT_STARTED -> VERIFY",
    evidence: "verified",
    nextState: "VERIFY",
    receipt,
  });
  journaled.tasks[0].acceptanceSignal = changed.tasks[0].acceptanceSignal;
  assert.throws(() => closePlan(journaled), { code: "evaluator-receipt-mismatch" });
});

test("FU-092: a receipt issued without a task digest is still accepted", () => {
  const value = plan();
  const { receiptDigest: _old, ...body } = createEvaluatorReceipt(value);
  delete body.inputs.tasksDigest;
  const receipt = { ...body, receiptDigest: digest(body) };
  assert.equal(closePlan(value, { receipt, timestamp: AT }).status, "complete");
});

test("FU-092: clearing spike candidates on close keeps the receipt bound", async (t) => {
  const value = plan({ tasks: [task(1, "completed", { spikeCandidate: "probe the writer" })] });
  const closed = closePlan(value, { receipt: createEvaluatorReceipt(value), timestamp: AT });
  assert.equal(closed.tasks[0].spikeCandidate, "none");
  await writePlanArtifact(await planPath(t, "spiked"), closed);
});

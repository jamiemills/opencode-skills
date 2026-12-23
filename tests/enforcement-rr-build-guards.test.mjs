// Regression tests for the csm-build loop guard and state transitions
// (review findings E-02a, E-03, E-04, E-05a, E-19).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  completeBuild,
  createBuildState,
  createEvaluatorReceipt,
  evaluatorReceiptDescriptor,
  recordEvaluatorReceipt,
  transitionBuildState,
  validateBuildState,
} from "../csm-build/lib/state.mjs";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SOURCE_PLAN = { artifactId: "art-plan", digest: `sha256:${"a".repeat(64)}` };
const RUN_ID = "run-rr-build";
const PENDING = [{ taskId: "T001", status: "pending" }];

function checkpoint(schemaRevision = 2) {
  let state = createBuildState({
    runId: RUN_ID,
    artifactId: "art-rr-build",
    sourcePlan: SOURCE_PLAN,
    schemaRevision,
  });
  for (const to of ["VALIDATE", "SELECT", "CHECKPOINT"]) state = transitionBuildState(state, to);
  return state;
}

const receipt = (over = {}) =>
  createEvaluatorReceipt({
    verdict: "complete",
    evidence: "all acceptance checks pass",
    runId: RUN_ID,
    ...over,
  });

const anotherCycle = (state) => {
  let next = state;
  for (const to of ["SELECT", "DISPATCH", "INTEGRATE", "VERIFY", "REVIEW", "CHECKPOINT"])
    next = transitionBuildState(next, to, { evidence: "new work" });
  return next;
};

// ── E-02a ────────────────────────────────────────────────────────────────────

test("E-02a: the build loop guard still runs when invoked through a symlinked path", () => {
  const dir = mkdtempSync(join(tmpdir(), "csm-rr-build-link-"));
  try {
    symlinkSync(ROOT, join(dir, "repo"), "dir");
    const record = join(dir, "record.json");
    writeFileSync(
      record,
      JSON.stringify({ runId: RUN_ID, status: "blocked", control: { activeTasks: [] } }),
    );
    const plan = join(dir, "plan.json");
    writeFileSync(plan, JSON.stringify({ runId: RUN_ID, tasks: PENDING }));
    const result = spawnSync(
      process.execPath,
      [join(dir, "repo/csm-build/lib/loop-guard.mjs"), "--record", record, "--plan", plan],
      { encoding: "utf8", env: { ...process.env, CSM_TRACE_LOG: join(dir, "trace.jsonl") } },
    );
    assert.equal(result.status, 2, `stdout=${result.stdout} stderr=${result.stderr}`);
    assert.match(result.stderr, /work remains/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── E-03 ─────────────────────────────────────────────────────────────────────

test("E-03: completeBuild honours the plan option", () => {
  assert.throws(
    () => completeBuild(checkpoint(), { plan: { tasks: PENDING }, evaluatorReceipt: receipt() }),
    { code: "loop-guard" },
  );
  assert.throws(() => completeBuild(checkpoint(1), { plan: { tasks: PENDING } }), {
    code: "loop-guard",
  });
  // An empty tasks list must not mask the plan's open tasks.
  assert.throws(() => completeBuild(checkpoint(1), { tasks: [], plan: { tasks: PENDING } }), {
    code: "loop-guard",
  });
});

// ── E-04 ─────────────────────────────────────────────────────────────────────

test("E-04: a hand-made or edited evaluator receipt is refused", () => {
  assert.throws(
    () =>
      completeBuild(checkpoint(), {
        evaluatorReceipt: { verdict: "complete", receiptDigest: SOURCE_PLAN.digest },
      }),
    { code: "invalid-evaluator-receipt" },
  );
  const edited = { ...receipt({ verdict: "continue" }), verdict: "complete" };
  assert.throws(() => completeBuild(checkpoint(), { evaluatorReceipt: edited }), {
    code: "invalid-evaluator-receipt",
  });
  assert.throws(() => recordEvaluatorReceipt(checkpoint(), edited), {
    code: "invalid-evaluator-receipt",
  });
});

test("E-04: a receipt for another run is neither journaled nor accepted", () => {
  const foreign = receipt({ runId: "run-other" });
  assert.throws(() => recordEvaluatorReceipt(checkpoint(), foreign), {
    code: "evaluator-receipt-run-mismatch",
  });
  assert.throws(() => completeBuild(checkpoint(), { evaluatorReceipt: foreign }), {
    code: "evaluator-receipt-run-mismatch",
  });
});

test("E-04: a verdict from before later work is stale", () => {
  const old = receipt({ cycle: 0 });
  const journaled = anotherCycle(recordEvaluatorReceipt(checkpoint(), old));
  assert.throws(() => completeBuild(journaled), { code: "stale-evaluator-receipt" });
  assert.throws(() => completeBuild(anotherCycle(checkpoint()), { evaluatorReceipt: old }), {
    code: "stale-evaluator-receipt",
  });
  // A caller-inflated cycle number does not keep a journaled verdict fresh.
  const inflated = anotherCycle(recordEvaluatorReceipt(checkpoint(), receipt({ cycle: 99 })));
  assert.throws(() => completeBuild(inflated), { code: "stale-evaluator-receipt" });
  // A receipt older than the state's declared cycle is stale too.
  const declared = checkpoint();
  declared.control.cycle = 3;
  assert.throws(() => completeBuild(declared, { evaluatorReceipt: old }), {
    code: "stale-evaluator-receipt",
  });
  // A fresh verdict for the new cycle completes.
  const fresh = recordEvaluatorReceipt(journaled, receipt({ cycle: 1 }));
  assert.equal(completeBuild(fresh).status, "complete");
});

test("E-04: evaluatorReceiptDescriptor refuses edited, forged and relabelled receipts", () => {
  const edited = { ...receipt({ verdict: "continue" }), verdict: "complete" };
  assert.throws(() => evaluatorReceiptDescriptor(edited), { code: "invalid-evaluator-receipt" });
  assert.throws(
    () =>
      evaluatorReceiptDescriptor(
        { verdict: "complete", receiptDigest: SOURCE_PLAN.digest },
        { runId: RUN_ID },
      ),
    { code: "invalid-evaluator-receipt" },
  );
  assert.throws(
    () => evaluatorReceiptDescriptor(receipt({ runId: "run-other" }), { runId: RUN_ID }),
    { code: "evaluator-receipt-run-mismatch" },
  );
  const descriptor = evaluatorReceiptDescriptor(receipt());
  assert.equal(completeBuild(checkpoint(), { evaluatorReceipt: descriptor }).status, "complete");
});

test("E-04: a receipt for a cycle the build has not reached is refused", () => {
  const future = receipt({ cycle: 99 });
  const later = anotherCycle(anotherCycle(anotherCycle(checkpoint())));
  for (const state of [checkpoint(), later])
    for (const evaluatorReceipt of [future, evaluatorReceiptDescriptor(future)])
      assert.throws(() => completeBuild(state, { evaluatorReceipt }), {
        code: "stale-evaluator-receipt",
      });
  assert.equal(
    completeBuild(later, { evaluatorReceipt: receipt({ cycle: 3 }) }).status,
    "complete",
  );
});

test("E-04: a verdict journaled at REVIEW survives the checkpoint that follows it", () => {
  let state = anotherCycle(checkpoint());
  for (const to of ["SELECT", "DISPATCH", "INTEGRATE", "VERIFY", "REVIEW"])
    state = transitionBuildState(state, to);
  state = recordEvaluatorReceipt(state, receipt({ cycle: 2 }));
  assert.equal(completeBuild(transitionBuildState(state, "CHECKPOINT")).status, "complete");
});

// ── E-05a ────────────────────────────────────────────────────────────────────

test("E-05a: transitionBuildState cannot reach COMPLETE around the gate", () => {
  assert.throws(() => transitionBuildState(checkpoint(), "COMPLETE"), {
    code: "completion-gate-required",
  });
  const busy = checkpoint(1);
  busy.control.activeTasks = ["T001"];
  assert.throws(() => transitionBuildState(busy, "COMPLETE"), { code: "loop-guard" });
  // /1 stays guard-only.
  assert.equal(transitionBuildState(checkpoint(1), "COMPLETE").status, "complete");
  assert.throws(() => completeBuild(checkpoint(), { requireEvaluator: false }), {
    code: "evaluator-verdict-required",
  });
});

test("E-05a: a /2 record claiming COMPLETE without a receipt does not validate", () => {
  const done = completeBuild(recordEvaluatorReceipt(checkpoint(), receipt()));
  assert.deepEqual(validateBuildState(done), { valid: true, errors: [] });

  const noCompletion = { ...structuredClone(done), completion: null };
  assert.equal(validateBuildState(noCompletion).valid, false);
  const noReceipt = structuredClone(done);
  noReceipt.completion.evidence = [];
  assert.equal(validateBuildState(noReceipt).valid, false);
  const early = structuredClone(checkpoint());
  early.completion = structuredClone(done.completion);
  assert.equal(validateBuildState(early).valid, false);
});

// ── E-19 ─────────────────────────────────────────────────────────────────────

test("E-19: a journal event leaving a terminal state is rejected in both revisions", () => {
  for (const revision of [1, 2]) {
    const state = checkpoint(revision);
    state.journal[1] = { ...state.journal[1], from: "COMPLETE", to: "BLOCKED" };
    assert.equal(validateBuildState(state).valid, false, `revision ${revision}`);
    const reopened = checkpoint(revision);
    reopened.journal[1] = { ...reopened.journal[1], to: "COMPLETE" };
    assert.equal(validateBuildState(reopened).valid, false, `revision ${revision}`);
  }
});

test("E-19: a rewritten /2 journal event breaks the chain or the lifecycle", () => {
  const gap = checkpoint();
  gap.journal[1] = { ...gap.journal[1], to: "REPAIR" };
  assert.equal(validateBuildState(gap).valid, false, "broken chain");
  const illegal = checkpoint();
  illegal.journal[1] = { ...illegal.journal[1], to: "REVIEW" };
  illegal.journal[2] = { ...illegal.journal[2], from: "REVIEW" };
  assert.equal(validateBuildState(illegal).valid, false, "illegal edge");
  const origin = checkpoint();
  origin.journal[0] = { ...origin.journal[0], from: "VALIDATE" };
  assert.equal(validateBuildState(origin).valid, false, "rewritten origin");
});

test("E-05a/E-19: /2 history from before these rules stays readable", () => {
  const old = checkpoint();
  old.journal[0].timestamp = "2026-09-06T00:00:00Z";
  old.journal[3] = { ...old.journal[3], from: "DISPATCH", to: "COMPLETE" };
  old.control = { ...old.control, currentState: "COMPLETE", nextTransition: "none (terminal)" };
  old.status = "complete";
  assert.deepEqual(validateBuildState(old), { valid: true, errors: [] });
  old.journal[0].timestamp = "2026-12-22T00:00:00Z";
  assert.equal(validateBuildState(old).valid, false);
});

// ── E-14 ─────────────────────────────────────────────────────────────────────

function runGuard(record, plan, { inputsPath, sourcePlan } = {}) {
  const root = mkdtempSync(join(tmpdir(), "csm-rr-build-own-"));
  try {
    const dir = join(root, ".agents", "csm-build-state");
    mkdirSync(dir, { recursive: true });
    mkdirSync(join(root, ".agents", "plans"), { recursive: true });
    const state = structuredClone(record);
    if (inputsPath) state.inputs = [{ name: "plan", path: inputsPath }];
    if (sourcePlan) state.provenance.sourcePlan = sourcePlan;
    writeFileSync(join(dir, "record.json"), JSON.stringify(state));
    const planPath = join(root, ".agents", "plans", "plan.json");
    writeFileSync(planPath, JSON.stringify(plan));
    return spawnSync(
      process.execPath,
      [
        join(ROOT, "csm-build/lib/loop-guard.mjs"),
        "--record",
        join(dir, "record.json"),
        "--plan",
        planPath,
      ],
      { encoding: "utf8", env: { ...process.env, CSM_TRACE_LOG: join(root, "trace.jsonl") } },
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const finished = () => ({
  ...checkpoint(),
  status: "complete",
  completion: { status: "complete" },
});
const DONE = [{ taskId: "T001", status: "completed" }];

test("E-14: the guard refuses a --plan that is not the build's own source plan", () => {
  for (const plan of [
    { hello: 1 },
    { tasks: [] },
    { tasks: DONE },
    { artifactId: "art-unrelated", runId: "run-unrelated", tasks: DONE },
  ]) {
    const result = runGuard(finished(), plan);
    assert.equal(result.status, 2, `${JSON.stringify(plan)}: ${result.stderr}`);
  }
  const elsewhere = runGuard(
    finished(),
    { tasks: DONE },
    { inputsPath: ".agents/plans/other.json" },
  );
  assert.equal(elsewhere.status, 2, elsewhere.stderr);
});

test("E-14: the guard accepts the build's own plan by each binding", () => {
  const cases = [
    [{ artifactId: SOURCE_PLAN.artifactId, tasks: DONE }],
    [{ runId: RUN_ID, tasks: DONE }],
    [{ tasks: DONE }, { inputsPath: ".agents/plans/plan.json" }],
    [{ tasks: DONE }, { sourcePlan: ".agents/plans/plan.json" }],
  ];
  for (const [plan, binding] of cases) {
    const result = runGuard(finished(), plan, binding);
    assert.equal(result.status, 0, `${JSON.stringify([plan, binding])}: ${result.stderr}`);
  }
});

test("E-14: the build's own plan still needs tasks, and open tasks still veto", () => {
  const own = { artifactId: SOURCE_PLAN.artifactId };
  for (const plan of [own, { ...own, tasks: [] }, { ...own, tasks: PENDING }]) {
    const result = runGuard(finished(), plan);
    assert.equal(result.status, 2, `${JSON.stringify(plan)}: ${result.stderr}`);
  }
});

// ── X-E-1 ────────────────────────────────────────────────────────────────────

test("X-E-1: a record without a build-state schema gets the same plan checks", () => {
  const unrelated = { artifactId: "art-unrelated", runId: "run-unrelated", tasks: DONE };
  const bare = {
    runId: RUN_ID,
    status: "in_progress",
    control: { activeTasks: [] },
    provenance: {},
  };
  for (const schema of [undefined, "", 2, "csm-plan/2"]) {
    const record = { ...bare, schema };
    const refused = runGuard(record, unrelated);
    assert.equal(refused.status, 2, `${String(schema)}: ${refused.stderr}`);
    assert.match(refused.stderr, /not the source plan/);
    const own = runGuard(record, { runId: RUN_ID, tasks: DONE });
    assert.equal(own.status, 0, `${String(schema)}: ${own.stderr}`);
  }

  const dir = mkdtempSync(join(tmpdir(), "csm-rr-build-bare-"));
  try {
    const path = join(dir, "record.json");
    writeFileSync(path, JSON.stringify({ status: "in_progress", control: { activeTasks: [] } }));
    const result = spawnSync(
      process.execPath,
      [join(ROOT, "csm-build/lib/loop-guard.mjs"), "--record", path],
      { encoding: "utf8", env: { ...process.env, CSM_TRACE_LOG: join(dir, "trace.jsonl") } },
    );
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /--plan is required/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── X-XREQ1-2 ────────────────────────────────────────────────────────────────

test("X-XREQ1-2: a task list that is not an array refuses completion", () => {
  for (const revision of [1, 2]) {
    const options = revision === 2 ? { evaluatorReceipt: receipt() } : {};
    for (const bad of [{ T1: { status: "pending" } }, "x", null, 0]) {
      for (const extra of [{ plan: { tasks: bad } }, { tasks: bad }])
        assert.throws(
          () => completeBuild(checkpoint(revision), { ...options, ...extra }),
          { code: "loop-guard" },
          `/${revision} ${JSON.stringify(extra)}`,
        );
    }
    for (const extra of [{}, { plan: null }, { plan: { tasks: [] } }])
      assert.equal(
        completeBuild(checkpoint(revision), { ...options, ...extra }).status,
        "complete",
      );
  }
});

// ── FU-093 ───────────────────────────────────────────────────────────────────

test("FU-093: a plan that is not an object with a tasks array refuses completion", () => {
  for (const revision of [1, 2]) {
    const options = revision === 2 ? { evaluatorReceipt: receipt() } : {};
    const tasksOnArray = Object.assign([...PENDING], { tasks: [] });
    for (const plan of [PENDING, [], tasksOnArray, "plan.json", "", 0, false, {}])
      assert.throws(
        () => completeBuild(checkpoint(revision), { ...options, plan }),
        { code: "loop-guard" },
        `/${revision} ${JSON.stringify(plan)}`,
      );
  }
});

// ── FU-096 ───────────────────────────────────────────────────────────────────

test("FU-096: the missing --plan message names a build-state record only for one", () => {
  const dir = mkdtempSync(join(tmpdir(), "csm-rr-build-message-"));
  try {
    const run = (record) => {
      const path = join(dir, "record.json");
      writeFileSync(path, JSON.stringify(record));
      return spawnSync(
        process.execPath,
        [join(ROOT, "csm-build/lib/loop-guard.mjs"), "--record", path],
        { encoding: "utf8", env: { ...process.env, CSM_TRACE_LOG: join(dir, "trace.jsonl") } },
      );
    };
    const plan = run({ schema: "csm-plan/2", status: "ready", tasks: PENDING });
    assert.equal(plan.status, 2, plan.stderr);
    assert.match(plan.stderr, /--plan is required for a record with work to check/);
    assert.doesNotMatch(plan.stderr, /csm-build-state|build-state record/);
    const build = run(checkpoint());
    assert.equal(build.status, 2, build.stderr);
    assert.match(build.stderr, /--plan is required for a build-state record/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

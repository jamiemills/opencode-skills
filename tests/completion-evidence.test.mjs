// T005/C: completion-evidence predicate over a single csm-plan record.
//
// Proves the acceptance signal for the evidence gate:
//   - a live, evidenced plan (advanced cursor + receipts + review) is ok;
//   - a bulk close-out with an unadvanced cursor fails;
//   - a completed task without a receipt fails;
//   - a complete plan with a null completionReview fails;
//   - the CLI fails closed on unreadable input.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { evaluateCompletionEvidence } from "../scripts/lib/completion-evidence.mjs";

const cliPath = path.join(import.meta.dirname, "..", "scripts/lib/completion-evidence.mjs");

function receipt(command = "node --test tests/x.test.mjs") {
  return { command, exitCode: 0, digest: "sha256:abc", recordedAt: "2026-09-28T00:00:00.000Z" };
}

function livePlan() {
  return {
    schema: "csm-plan/2",
    status: "complete",
    control: { cycle: 2, lastCheckpoint: "CHECKPOINT" },
    completionReview: { reviewer: "evaluator", verdict: "complete" },
    tasks: [
      { taskId: "T001", status: "completed", executionReceipt: receipt() },
      {
        taskId: "T002",
        status: "completed",
        executionReceipt: receipt("node --test tests/y.test.mjs"),
      },
    ],
  };
}

test("a live, evidenced plan is ok", () => {
  const result = evaluateCompletionEvidence(livePlan());
  assert.equal(result.ok, true);
  assert.deepEqual(result.violations, []);
});

test("a bulk close-out with an unadvanced cursor fails", () => {
  const plan = livePlan();
  plan.status = "in_progress";
  plan.control = { cycle: 0, lastCheckpoint: "none" };
  const result = evaluateCompletionEvidence(plan);
  assert.equal(result.ok, false);
  assert.ok(result.violations.some((violation) => violation.code === "bulk-completion"));
});

test("a completed task without a receipt fails once, deduped", () => {
  const plan = livePlan();
  plan.tasks[1].executionReceipt = undefined;
  const result = evaluateCompletionEvidence(plan);
  assert.equal(result.ok, false);
  const missing = result.violations.filter(
    (violation) => violation.code === "completed-task-missing-receipt",
  );
  assert.equal(missing.length, 1);
  assert.equal(missing[0].taskId, "T002");
});

test("a complete plan with a null completionReview fails", () => {
  const plan = livePlan();
  plan.completionReview = null;
  const result = evaluateCompletionEvidence(plan);
  assert.equal(result.ok, false);
  assert.ok(
    result.violations.some(
      (violation) => violation.code === "complete-with-null-completion-review",
    ),
  );
});

test("a complete plan with an advanced cursor and review does not trip cursor violations", () => {
  const result = evaluateCompletionEvidence(livePlan());
  assert.equal(
    result.violations.some((violation) => violation.code === "complete-with-unadvanced-cursor"),
    false,
  );
});

test("undefined tasks are treated as an empty list", () => {
  const result = evaluateCompletionEvidence({ status: "in_progress", control: { cycle: 1 } });
  assert.equal(result.ok, true);
});

test("the CLI exits 0 for an ok record and 2 for violations", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "csm-completion-evidence-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const okPath = path.join(dir, "ok.json");
  writeFileSync(okPath, JSON.stringify(livePlan()));
  const okRun = spawnSync(process.execPath, [cliPath, "--record", okPath], { encoding: "utf8" });
  assert.equal(okRun.status, 0);
  assert.equal(JSON.parse(okRun.stdout).ok, true);

  const badPath = path.join(dir, "bad.json");
  const bad = livePlan();
  bad.tasks[0].executionReceipt = undefined;
  writeFileSync(badPath, JSON.stringify(bad));
  const badRun = spawnSync(process.execPath, [cliPath, "--record", badPath], { encoding: "utf8" });
  assert.equal(badRun.status, 2);
  assert.equal(JSON.parse(badRun.stdout).ok, false);
});

test("the CLI fails closed on unreadable or malformed input", () => {
  const missing = spawnSync(
    process.execPath,
    [cliPath, "--record", path.join(os.tmpdir(), "does-not-exist-csm.json")],
    { encoding: "utf8" },
  );
  assert.notEqual(missing.status, 0);

  const dir = mkdtempSync(path.join(os.tmpdir(), "csm-completion-evidence-"));
  try {
    const malformed = path.join(dir, "malformed.json");
    writeFileSync(malformed, "{ not json");
    const result = spawnSync(process.execPath, [cliPath, "--record", malformed], {
      encoding: "utf8",
    });
    assert.notEqual(result.status, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const codes = (plan) => evaluateCompletionEvidence(plan).violations.map((v) => v.code);

test("E-12: a receipt recording a failed command is not completion evidence", () => {
  const plan = livePlan();
  plan.tasks[0].executionReceipt.exitCode = 1;
  assert.deepEqual(codes(plan), ["completed-task-failed-receipt"]);
});

test("E-12: a receipt without a numeric exit code is not a receipt", () => {
  for (const exitCode of [undefined, "0", null]) {
    const plan = livePlan();
    plan.tasks[0].executionReceipt.exitCode = exitCode;
    assert.deepEqual(codes(plan), ["completed-task-missing-receipt"], String(exitCode));
  }
});

test("E-12: each unadvanced-cursor checkpoint form is detected on its own", () => {
  for (const lastCheckpoint of ["none", "", undefined]) {
    const plan = livePlan();
    plan.control = { cycle: 2, lastCheckpoint };
    assert.ok(codes(plan).includes("complete-with-unadvanced-cursor"), String(lastCheckpoint));
  }
});

test("E-12: a complete plan cannot retain pending or blocked tasks", () => {
  for (const status of ["pending", "blocked", "in_progress"]) {
    const plan = livePlan();
    plan.tasks[1] = { taskId: "T002", status };
    assert.deepEqual(codes(plan), ["complete-with-open-tasks"], status);
  }
});

test("E-12: the receipt command must be the command the acceptance signal names", () => {
  const plan = livePlan();
  plan.tasks[0].acceptanceSignal = "`node --test tests/x.test.mjs` exits 0.";
  assert.deepEqual(codes(plan), []);
  plan.tasks[0].executionReceipt.command = "true";
  assert.deepEqual(codes(plan), ["completed-task-receipt-command-mismatch"]);
  // The whole signal sentence, as historical receipts record it, still matches.
  plan.tasks[0].executionReceipt.command = plan.tasks[0].acceptanceSignal;
  assert.deepEqual(codes(plan), []);
});

test("E-12: only backticked fragments that look like commands are compared", () => {
  const check = (acceptanceSignal, command) => {
    const plan = livePlan();
    plan.tasks[0].acceptanceSignal = acceptanceSignal;
    plan.tasks[0].executionReceipt.command = command;
    return codes(plan);
  };
  const mismatch = ["completed-task-receipt-command-mismatch"];
  const writes = "`make a` writes `out.json`";
  assert.deepEqual(check(writes, "make a"), []);
  assert.deepEqual(check(writes, "out.json"), mismatch);
  const returns = "node --test a.mjs passes and `foo()` returns 1";
  const quoted = "`node --test a.mjs` passes and `foo()` returns `x = 1` then `exit 0`";
  assert.deepEqual(check(quoted, "node --test a.mjs"), []);
  for (const unrelated of ["foo()", "x = 1", "exit 0", "true"])
    assert.deepEqual(check(quoted, unrelated), mismatch, unrelated);
  // A signal that quotes no command still does not admit an unrelated one.
  assert.deepEqual(check(returns, "true"), mismatch);
  assert.deepEqual(check("`out.json` exists", "true"), mismatch);
});

const receiptCodes = (acceptanceSignal, command) => {
  const plan = livePlan();
  plan.tasks[0].acceptanceSignal = acceptanceSignal;
  plan.tasks[0].executionReceipt.command = command;
  return codes(plan);
};

test("E-12: a command named outside backticks still satisfies its signal", () => {
  const returns = "node --test a.mjs passes and `foo()` returns 1";
  assert.deepEqual(receiptCodes(returns, "node --test a.mjs"), []);
  assert.deepEqual(receiptCodes("Run pytest and `foo()` returns 1", "pytest"), []);
  // Only the whole command, and only a command: not a prefix, a word or a quote.
  for (const [signal, command] of [
    [returns, "foo()"],
    [returns, "true"],
    [returns, "node --test"],
    [returns, "node"],
    ["make sure `foo()` returns 1", "make"],
    ["run the test and `foo()` returns 1", "test"],
  ])
    assert.deepEqual(
      receiptCodes(signal, command),
      ["completed-task-receipt-command-mismatch"],
      `${command} :: ${signal}`,
    );
});

test("E-12: script paths and unlisted programs are commands, quoted prose is not", () => {
  for (const [signal, command] of [
    ["`scripts/check.sh` exits 0 and `git diff` is empty", "scripts/check.sh"],
    ["`mycli` exits 0 and `npm test` passes", "mycli"],
    ["run `mytool check`, then `npm test`", "mytool check"],
    ["`! rg -q TODO lib` and `foo()` returns 1", "! rg -q TODO lib"],
    ["`mycli` prints the version", "mycli"],
  ])
    assert.deepEqual(receiptCodes(signal, command), [], `${command} :: ${signal}`);
  for (const [signal, command] of [
    ["`npm test` prints `all tests passed`", "all tests passed"],
    ["`npm test` prints `returns 0`", "returns 0"],
    ["`npm test` writes `tests/out.json`", "tests/out.json"],
  ])
    assert.deepEqual(
      receiptCodes(signal, command),
      ["completed-task-receipt-command-mismatch"],
      `${command} :: ${signal}`,
    );
});

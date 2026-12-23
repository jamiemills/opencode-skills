"use strict";

import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, readdir, rm, unlink } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { optimize } from "../lib/optimizer/index.mjs";
import { validateProducerArtifacts } from "../lib/artifacts/index.mjs";
import { AppendOnlyLedger, hash } from "../lib/ledger/index.mjs";
import { loadSchemaRegistry } from "../../lib/schema-runtime/index.mjs";

const root = () => mkdtemp(join(realpathSync(tmpdir()), "csm-remediation-"));
const ok = (metrics) => ({ status: "ok", valid: true, metrics, diagnostics: [] });
const valid = { id: "valid", kind: "valid" };
const hidden = { id: "held", kind: "hidden-validation" };
const policy = (over = {}) => ({
  format: "csm-autoresearch-policy/1",
  mode: "hill-climb",
  hardGates: [valid],
  population: { enabled: false, activateAfterStagnantTrials: 2, maxArchive: 2 },
  execution: {
    network: "disabled",
    credentials: "none",
    evaluatorAssets: "isolated",
    isolation: "trusted-in-process",
  },
  ...over,
});
const contract = (runId, over = {}) => ({
  runId,
  source: { mode: "registered", id: "s", sourceHash: "sha256:" + "1".repeat(64) },
  metric: { name: "score", unit: "points", direction: "maximize", aggregation: "mean" },
  budget: { maxTrials: 10, maxProposals: 10, timeoutMs: 60000 },
  policy: policy(),
  ...over,
});
const NOON = new Date("2026-03-01T12:00:00Z");
const run = (ledgerRoot, c, options) =>
  optimize({ contract: c, ledgerRoot, now: NOON, ...options });
const byTable =
  (table, key = "score") =>
  async (candidate) =>
    ok({ [key]: table[candidate.id] });

test("I-06 challengers and incumbent are compared on the same partition", async () => {
  const { report, incumbent } = await run(
    await root(),
    contract("i06", { policy: policy({ hardGates: [valid, hidden] }) }),
    {
      candidates: [{ id: "A" }, { id: "B" }],
      evaluate: byTable({ baseline: 1, A: 10, B: 5 }),
      validate: byTable({ A: 2, B: 2 }),
    },
  );
  assert.deepEqual(
    report.trials.map((trial) => trial.decision),
    ["keep", "reject"],
  );
  assert.equal(incumbent.id, "A");
});

test("I-06 target mode does not complete when held-out misses the target", async () => {
  const { report } = await run(
    await root(),
    contract("i06t", {
      policy: policy({
        mode: "target",
        target: { operator: ">=", value: 9 },
        hardGates: [valid, hidden],
      }),
    }),
    {
      candidates: [{ id: "A" }],
      evaluate: byTable({ baseline: 1, A: 10 }),
      validate: byTable({ A: 0 }),
    },
  );
  assert.equal(report.status, "stopped");
  assert.equal(report.trials[0].decision, "reject");
});

test("I-07 a resume after UTC midnight continues the same run", async () => {
  const dir = await root();
  const c = contract("i07", { budget: { maxTrials: 1, maxProposals: 1, timeoutMs: 60000 } });
  const calls = [];
  const options = (day, status) => ({
    now: new Date(day),
    candidates: [{ id: "evil" }],
    evaluate: async (candidate) => {
      calls.push(candidate.id);
      return candidate.id === "baseline" ? ok({ score: 1 }) : { status, valid: false, metrics: {} };
    },
  });
  const first = await run(dir, c, options("2026-03-01T23:59:00Z", "policy_violation"));
  assert.equal(first.report.status, "blocked");
  calls.length = 0;
  const second = await run(dir, c, options("2026-03-02T00:01:00Z", "ok"));
  assert.equal(second.report.status, "blocked");
  assert.equal(second.paths.report, first.paths.report);
  assert.deepEqual(calls, []);
  assert.equal((await readdir(dir)).filter((name) => name.endsWith("-ledger.jsonl")).length, 1);
});

test("I-09 a candidate interrupted before its decision is evaluated on resume", async () => {
  const dir = await root();
  const c = contract("i09", { policy: policy({ hardGates: [valid, hidden] }) });
  const options = (validate) => ({
    candidates: [{ id: "A" }],
    evaluate: byTable({ baseline: 1, A: 5 }),
    validate,
  });
  await assert.rejects(
    run(
      dir,
      c,
      options(async () => {
        throw new Error("validator blip");
      }),
    ),
    /validator blip/,
  );
  const { report } = await run(dir, c, options(byTable({ A: 5 })));
  assert.deepEqual(
    report.trials.map((trial) => [trial.candidateId, trial.decision]),
    [["A", "keep"]],
  );
});

test("I-09 an interrupted candidate that is not resupplied stays visible", async () => {
  const dir = await root();
  const c = contract("i09b", { policy: policy({ hardGates: [valid, hidden] }) });
  await assert.rejects(
    run(dir, c, { candidates: [{ id: "A" }], evaluate: byTable({ baseline: 1, A: 5 }) }),
    /hidden validation is required/,
  );
  const { report } = await run(dir, c, { candidates: [], evaluate: byTable({ baseline: 1 }) });
  assert.equal(report.trials[0]?.candidateId, "A");
  assert.equal(report.trials[0].decision, "quarantine");
  assert.equal(report.gates.hardPassed, false);
});

test("I-13 metric names that look sensitive keep their numeric values", async () => {
  const dir = await root();
  const c = contract("i13", {
    metric: { name: "total_tokens", unit: "tokens", direction: "minimize", aggregation: "mean" },
  });
  const { report, paths } = await run(dir, c, {
    candidates: [{ id: "A" }],
    evaluate: byTable({ baseline: 100, A: 50 }, "total_tokens"),
  });
  assert.equal(report.baseline.metrics.total_tokens, 100);
  assert.equal(report.trials[0].metrics.total_tokens, 50);
  assert.match(await readFile(paths.ledger, "utf8"), /"total_tokens":50/);
});

test("I-15 the report is the commit point and a missing manifest is rebuilt", async () => {
  const dir = await root();
  const c = contract("i15");
  const options = { candidates: [], evaluate: byTable({ baseline: 1 }) };
  const manifest = join(dir, "2026-03-01-i15-manifest.json");
  await mkdir(manifest, { recursive: true });
  await assert.rejects(run(dir, c, options));
  await assert.rejects(access(join(dir, "2026-03-01-i15-report.json")), { code: "ENOENT" });
  await rm(manifest, { recursive: true });
  const first = await run(dir, c, options);
  await unlink(first.paths.manifest);
  const resumed = await run(dir, c, options);
  await validateProducerArtifacts({
    ledgerPath: resumed.paths.ledger,
    reportPath: resumed.paths.report,
    manifestPath: resumed.paths.manifest,
    runId: "i15",
  });
});

// Releasing early lets a second run in, and leaves a failed write unhandled meanwhile.
test("I-15 the run lease is held until the artifacts are written", async (t) => {
  const release = AppendOnlyLedger.prototype.releaseRunLease;
  for (const [runId, evaluate] of [
    ["i15-done", byTable({ baseline: 1 })],
    ["i15-blocked", async () => ({ status: "sandbox_unavailable", valid: false, metrics: {} })],
  ]) {
    const dir = await root();
    let written;
    const spy = t.mock.method(
      AppendOnlyLedger.prototype,
      "releaseRunLease",
      async function (lease) {
        written = (await readdir(dir)).filter((name) => /-(manifest|report)\.json$/.test(name));
        return release.call(this, lease);
      },
    );
    await run(dir, contract(runId), { candidates: [], evaluate });
    spy.mock.restore();
    assert.equal(written.length, 2, `${runId}: ${written}`);
  }
});

test("I-16 failed hard gates and provider diagnostics are reported", async () => {
  const { report, paths } = await run(await root(), contract("i16"), {
    candidates: [{ id: "A" }],
    evaluate: async (candidate) =>
      candidate.id === "baseline"
        ? ok({ score: 1 })
        : { status: "invalid", valid: false, metrics: {}, diagnostics: ["why it failed"] },
  });
  assert.equal(report.gates.hardPassed, false);
  assert.deepEqual(report.gates.failed, ["valid"]);
  assert.ok(report.trials[0].diagnostics.includes("why it failed"));
  const ledger = await readFile(paths.ledger, "utf8");
  assert.match(ledger, /why it failed/);
  assert.match(ledger, /"reason":"candidates_exhausted"/);
});

test("I-16 a run blocked at baseline does not claim a successful baseline", async () => {
  const { report } = await run(await root(), contract("i16b"), {
    candidates: [{ id: "A" }],
    evaluate: async () => ({
      status: "sandbox_unavailable",
      valid: false,
      metrics: {},
      diagnostics: ["no docker"],
    }),
  });
  assert.ok(report.gates.failed.includes("baseline_not_run"));
  assert.deepEqual(
    report.trials.map((trial) => trial.candidateId),
    ["baseline"],
  );
});

test("I-17 duplicate candidate ids are evaluated once", async () => {
  const calls = [];
  const { report } = await run(await root(), contract("i17d"), {
    candidates: [{ id: "A" }, { id: "A" }],
    evaluate: async (candidate) => {
      calls.push(candidate.id);
      return ok({ score: 1 });
    },
  });
  assert.deepEqual(calls, ["baseline", "A"]);
  assert.equal(report.trials.length, 1);
});

test("I-17 the run time budget stops new trials", async () => {
  const { report, paths } = await run(
    await root(),
    contract("i17t", { budget: { maxTrials: 10, maxProposals: 10, timeoutMs: 5 } }),
    {
      candidates: [{ id: "A" }, { id: "B" }],
      evaluate: async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return ok({ score: 1 });
      },
    },
  );
  assert.equal(report.trials.length, 1);
  assert.match(await readFile(paths.ledger, "utf8"), /"reason":"time_budget"/);
});

test("I-17 a cost budget that cannot be enforced is refused", async () => {
  await assert.rejects(
    run(
      await root(),
      contract("i17c", {
        budget: { maxTrials: 1, maxProposals: 1, timeoutMs: 1000, maxCost: 1 },
      }),
      { evaluate: byTable({ baseline: 1 }) },
    ),
    /maxCost/,
  );
});

test("I-17 declared changes outside the mutation boundary are not evaluated", async () => {
  const calls = [];
  const c = contract("i17m", {
    mutation: { mode: "diff", allowedPaths: ["src/target.mjs"], maxChangedBytes: 10 },
  });
  const { report } = await run(await root(), c, {
    candidates: [
      { id: "path", changedPaths: ["src/../evaluator/score.mjs"] },
      { id: "size", changedBytes: 11 },
      { id: "inside", changedPaths: ["./src/target.mjs"], changedBytes: 10 },
    ],
    evaluate: async (candidate) => {
      calls.push(candidate.id);
      return ok({ score: 1 });
    },
  });
  assert.deepEqual(calls, ["baseline", "inside"]);
  assert.deepEqual(
    report.trials.map((trial) => trial.decision),
    ["reject", "reject", "reject"],
  );
  assert.equal(report.trials[0].status, "policy_violation");
});

test("I-16 a run blocked before its baseline reports the real baseline status in report/2", async () => {
  const registry = await loadSchemaRegistry();
  for (const status of ["sandbox_unavailable", "blocked", "policy_violation"]) {
    const ledgerRoot = await root();
    const c = contract(`i16-${status.replaceAll("_", "-")}`);
    const evaluate = async () => ({ status, valid: false, metrics: {} });
    const first = await run(ledgerRoot, c, { candidates: [], evaluate });
    assert.equal(first.report.format, "csm-autoresearch-report/2");
    assert.deepEqual(first.report.baseline, { metrics: {}, status });
    assert.deepEqual(registry.validate("csm-autoresearch-report/2", first.report).errors, []);
    await validateProducerArtifacts({
      ledgerPath: first.paths.ledger,
      reportPath: first.paths.report,
      manifestPath: first.paths.manifest,
      runId: c.runId,
    });
  }
  // A measured baseline is truthfully "ok", which report/1 can say.
  const { report } = await run(await root(), contract("i16-later"), {
    candidates: [{ id: "A" }],
    evaluate: async ({ id }) =>
      id === "baseline" ? ok({ score: 1 }) : { status: "blocked", valid: false, metrics: {} },
  });
  assert.equal(report.format, "csm-autoresearch-report/1");
  assert.equal(report.baseline.status, "ok");
});

test("I-16 an undeclared held-out rejection is named in the report", async () => {
  const { report } = await run(await root(), contract("i16-heldout"), {
    candidates: [{ id: "A" }],
    evaluate: byTable({ baseline: 1, A: 9 }),
    validate: async () => ({ status: "failed", valid: false, metrics: {} }),
  });
  assert.equal(report.trials[0].decision, "reject");
  assert.deepEqual(report.gates, { hardPassed: false, failed: ["held_out_validation"] });
  assert.match(report.trials[0].diagnostics.join(" "), /held-out validation rejected/);
});

test("I-17 allowedPaths '.' and './' mean the whole workspace", async () => {
  for (const [index, allowed] of [".", "./"].entries()) {
    const { report } = await run(
      await root(),
      contract(`i17-dot-${index}`, { mutation: { mode: "diff", allowedPaths: [allowed] } }),
      {
        candidates: [
          { id: "A", changedPaths: ["src/a.mjs"] },
          { id: "B", changedPaths: ["../out.mjs"] },
        ],
        evaluate: byTable({ baseline: 1, A: 2, B: 3 }),
      },
    );
    assert.deepEqual(
      report.trials.map((trial) => trial.decision),
      ["keep", "reject"],
    );
  }
});

test("FU-086 a malformed changedBytes declaration is outside the mutation boundary", async () => {
  const calls = [];
  const malformed = [Number.NaN, "abc", -1, 1.5, "5", null];
  const { report } = await run(
    await root(),
    contract("fu086", { mutation: { mode: "diff", maxChangedBytes: 10 } }),
    {
      candidates: malformed.map((changedBytes, index) => ({ id: `m${index}`, changedBytes })),
      evaluate: async (candidate) => {
        calls.push(candidate.id);
        return ok({ score: 1 });
      },
    },
  );
  assert.deepEqual(calls, ["baseline"]);
  assert.deepEqual(
    report.trials.map((trial) => trial.status),
    malformed.map(() => "policy_violation"),
  );
});

test("FU-089 the time budget covers the whole run across resumes", async () => {
  const dir = await root();
  const c = contract("fu089", { budget: { maxTrials: 10, maxProposals: 10, timeoutMs: 5 } });
  const calls = [];
  const options = {
    candidates: [{ id: "A" }, { id: "B" }],
    evaluate: async (candidate) => {
      calls.push(candidate.id);
      await new Promise((resolve) => setTimeout(resolve, 20));
      return ok({ score: 1 });
    },
  };
  // The run dies after A is decided: its manifest path cannot be written.
  const manifest = join(dir, "2026-03-01-fu089-manifest.json");
  await mkdir(manifest, { recursive: true });
  await assert.rejects(run(dir, c, options));
  assert.deepEqual(calls, ["baseline", "A"]);
  await rm(manifest, { recursive: true });
  calls.length = 0;
  const { report, paths } = await run(dir, c, options);
  assert.deepEqual(calls, []);
  assert.deepEqual(
    report.trials.map((trial) => trial.candidateId),
    ["A"],
  );
  const records = (await readFile(paths.ledger, "utf8")).trim().split("\n").map(JSON.parse);
  assert.equal(
    records.findLast((record) => record.event === "stopped").payload.reason,
    "time_budget",
  );
  assert.ok(records.find((record) => record.event === "decision").payload.spentMs >= 5);
});

test("FU-089 a resume refuses a redacted incumbent metric", async () => {
  const dir = await root();
  const c = contract("fu089r");
  const provenance = Object.fromEntries(
    ["contractHash", "evaluatorHash", "environmentHash", "policyHash"].map((name, index) => [
      name,
      `sha256:${String(index + 1).repeat(64)}`,
    ]),
  );
  provenance.policyHash = hash(c.policy);
  const ledger = new AppendOnlyLedger(join(dir, "2026-03-01-fu089r-ledger.jsonl"), {
    runId: c.runId,
    provenance,
  });
  await ledger.append("decision", {
    candidateId: "A",
    parentId: "baseline",
    decision: "keep",
    payload: { status: "ok", metrics: { score_token: "not a number" } },
  });
  assert.match(await readFile(ledger.path, "utf8"), /"score_token":"\[REDACTED\]"/);
  await assert.rejects(
    run(dir, c, { ...provenance, candidates: [], evaluate: byTable({ baseline: 1 }) }),
    /refusing to resume/,
  );
});

test("FU-089 the time of a trial whose evaluator or validator throws is counted", async () => {
  for (const thrower of ["evaluate", "validate"]) {
    const dir = await root();
    const c = contract(`fu089-${thrower}`, {
      budget: { maxTrials: 10, maxProposals: 10, timeoutMs: 5 },
      policy: policy({ hardGates: [valid, hidden] }),
    });
    const calls = [];
    const step = (name) => async (candidate) => {
      if (candidate.id === "baseline") return ok({ score: 1 });
      calls.push(`${name} ${candidate.id}`);
      if (name !== thrower) return ok({ score: 2 });
      await new Promise((resolve) => setTimeout(resolve, 20));
      throw new Error("blip");
    };
    const options = {
      candidates: [{ id: "A" }, { id: "B" }],
      evaluate: step("evaluate"),
      validate: step("validate"),
    };
    // A validator error leaves optimize; an evaluator error is quarantined.
    if (thrower === "validate") await assert.rejects(run(dir, c, options), /blip/);
    else await run(dir, c, options);
    calls.length = 0;
    // For the evaluator case, drop the report so that the run resumes.
    await rm(join(dir, `2026-03-01-fu089-${thrower}-report.json`), { force: true });
    const { paths } = await run(dir, c, options);
    assert.deepEqual(calls, [], thrower);
    assert.match(await readFile(paths.ledger, "utf8"), /"reason":"time_budget"/, thrower);
  }
});

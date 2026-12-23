import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyCiGreen, verifyCompletion, verifyGitClean } from "../scripts/verify-completion.mjs";
import { digest, loadSchemaRegistry } from "../lib/schema-runtime/index.mjs";

const plan = { schema: "csm-plan/1", planId: "p1", tasks: [{ taskId: "T001" }, { ordinal: 2 }] };
const base = () => ({
  schema: "csm-completion-verdict/1",
  schemaRevision: 1,
  planId: "p1",
  verdict: "complete",
  reviewers: [
    { id: "r1", verdict: "complete", evidence: "ran the battery" },
    { id: "r2", verdict: "complete", evidence: "re-ran the signal" },
  ],
  tasks: [
    { id: "T001", verdict: "complete", evidence: "committed" },
    { id: "2", verdict: "blocked-deps", evidence: "dep blocked" },
  ],
});

test("a complete multi-reviewer verdict with per-task evidence passes", () => {
  assert.deepEqual(verifyCompletion({ plan, verdict: base() }), {
    schema: "csm-completion-verdict/1",
    ok: true,
    reason: "ok",
    tasks: 2,
    planBound: false,
  });
});

test("an invalid verdict shape is refused by the schema", () => {
  const v = base();
  v.reviewers = [{ id: "r1", verdict: "complete", evidence: "x" }];
  assert.equal(verifyCompletion({ plan, verdict: v }).ok, false);
});

test("fewer than two independent reviewers is refused", () => {
  const v = base();
  v.reviewers = [
    { id: "same", verdict: "complete", evidence: "a" },
    { id: "same", verdict: "complete", evidence: "b" },
  ];
  assert.equal(verifyCompletion({ plan, verdict: v }).reason, "reviewers-not-independent");
});

test("a non-complete reviewer or verdict is refused", () => {
  const a = base();
  a.reviewers[1].verdict = "incomplete";
  assert.equal(verifyCompletion({ plan, verdict: a }).reason, "reviewer-incomplete");
  const b = base();
  b.verdict = "incomplete";
  assert.equal(verifyCompletion({ plan, verdict: b }).reason, "verdict-incomplete");
});

test("a plan task with no terminal verdict is refused", () => {
  const v = base();
  v.tasks = [{ id: "T001", verdict: "complete", evidence: "committed" }];
  const result = verifyCompletion({ plan, verdict: v });
  assert.equal(result.ok, false);
  assert.deepEqual(result.missing, ["2"]);
});

test("a complete task with empty evidence is refused", () => {
  const v = base();
  v.tasks[0] = { id: "T001", verdict: "complete", evidence: "  " };
  assert.deepEqual(verifyCompletion({ plan, verdict: v }).missing, ["T001(no-evidence)"]);
});

test("plan/verdict id mismatch is refused", () => {
  const v = base();
  v.planId = "other";
  assert.equal(verifyCompletion({ plan, verdict: v }).reason, "plan-id-mismatch");
});

test("git-clean passes on an empty porcelain and fails when dirty", () => {
  const clean = verifyGitClean({ run: () => ({ status: 0, stdout: "" }) });
  assert.equal(clean.ok, true);
  const dirty = verifyGitClean({ run: () => ({ status: 0, stdout: " M scripts/x.mjs\n" }) });
  assert.equal(dirty.reason, "git-dirty");
  assert.equal(
    verifyGitClean({ run: () => ({ status: 1, stdout: "" }) }).reason,
    "git-unavailable",
  );
});

test("ci-green resolves HEAD and requires a completed success run for the sha", () => {
  const green = verifyCiGreen({
    sha: "HEAD",
    run: (cmd, _args) => {
      if (cmd === "git") return { status: 0, stdout: "abc123def\n" };
      return {
        status: 0,
        stdout: JSON.stringify([
          { headSha: "abc123def", status: "completed", conclusion: "success" },
          { headSha: "old", status: "completed", conclusion: "failure" },
        ]),
      };
    },
  });
  assert.equal(green.ok, true);
  const notGreen = verifyCiGreen({
    sha: "abc123def",
    run: (cmd) =>
      cmd === "gh"
        ? {
            status: 0,
            stdout: JSON.stringify([
              { headSha: "abc123def", status: "in_progress", conclusion: "" },
            ]),
          }
        : { status: 0, stdout: "abc123def\n" },
  });
  assert.equal(notGreen.reason, "ci-not-green");
  const unavailable = verifyCiGreen({ sha: "abc", run: () => ({ status: 1, stdout: "" }) });
  assert.equal(unavailable.reason, "ci-unavailable");
});

test("E-09: a verdict in which nothing was done is refused", () => {
  const v = base();
  v.tasks = [
    { id: "T001", verdict: "blocked-deps", evidence: "" },
    { id: "2", verdict: "blocked-deps", evidence: "" },
  ];
  assert.equal(verifyCompletion({ plan, verdict: v }).ok, false);
  v.tasks = v.tasks.map((task) => ({ ...task, evidence: "blocked" }));
  assert.equal(verifyCompletion({ plan, verdict: v }).reason, "no-task-complete");
});

test("E-09: blocked-deps needs evidence and an unfinished dependency", () => {
  const v = base();
  v.tasks[1].evidence = " ";
  assert.deepEqual(verifyCompletion({ plan, verdict: v }).missing, ["2(no-evidence)"]);
  const declared = {
    ...plan,
    tasks: [
      { taskId: "T001", dependsOn: [] },
      { taskId: "2", dependsOn: ["T001"] },
    ],
  };
  assert.deepEqual(verifyCompletion({ plan: declared, verdict: base() }).missing, [
    "2(unjustified-block)",
  ]);
});

test("E-09: duplicate task verdicts are refused, not last-wins", () => {
  const v = base();
  v.tasks.unshift({ id: "T001", verdict: "incomplete", evidence: "broken" });
  assert.equal(verifyCompletion({ plan, verdict: v }).reason, "duplicate-task-verdict");
});

const ghRuns = (runs) => () => ({ status: 0, stdout: JSON.stringify(runs) });
const ran = (conclusion, extra = {}) => ({
  headSha: "abc123",
  status: "completed",
  conclusion,
  ...extra,
});

test("E-20a: one successful run does not mask another failed run for the sha", () => {
  for (const runs of [
    [ran("failure"), ran("success")],
    [ran("success", { workflowName: "ci" }), ran("failure", { workflowName: "release" })],
    [ran("skipped", { workflowName: "ci" })],
  ])
    assert.equal(verifyCiGreen({ sha: "abc123", run: ghRuns(runs) }).reason, "ci-not-green");
});

test("E-20a: a later run of the same workflow and event supersedes an earlier one", () => {
  const same = { workflowName: "ci", event: "push" };
  const runs = [
    ran("success", { ...same, createdAt: "2026-12-02T00:00:00Z" }),
    ran("cancelled", { ...same, createdAt: "2026-12-01T00:00:00Z" }),
  ];
  assert.equal(verifyCiGreen({ sha: "abc123", run: ghRuns(runs) }).ok, true);
});

test("E-09: a plan that names no planId or no tasks cannot be completed", () => {
  const verdict = { ...base(), tasks: [] };
  for (const vacuous of [{ hello: 1 }, {}, { tasks: [] }, { planId: "", tasks: [] }]) {
    const result = verifyCompletion({ plan: vacuous, verdict });
    assert.equal(result.reason, "plan-id-missing", JSON.stringify(vacuous));
    assert.equal(result.ok, false);
  }
  for (const vacuous of [
    { planId: "p1" },
    { planId: "p1", tasks: [] },
    { planId: "p1", tasks: {} },
  ]) {
    const result = verifyCompletion({ plan: vacuous, verdict });
    assert.equal(result.reason, "no-task-complete", JSON.stringify(vacuous));
    assert.equal(result.ok, false);
  }
});

const bound = (over = {}) => ({
  ...base(),
  schema: "csm-completion-verdict/2",
  schemaRevision: 2,
  planDigest: digest(plan),
  ...over,
});

test("E-09: a /2 verdict is bound to the plan it reviewed", () => {
  assert.deepEqual(verifyCompletion({ plan, verdict: bound() }), {
    schema: "csm-completion-verdict/2",
    ok: true,
    reason: "ok",
    tasks: 2,
    planBound: true,
  });
  const edited = { ...plan, tasks: [{ taskId: "T001", title: "changed" }, { ordinal: 2 }] };
  assert.equal(verifyCompletion({ plan: edited, verdict: bound() }).reason, "plan-digest-mismatch");
  const { planDigest: _planDigest, ...unbound } = bound();
  assert.equal(verifyCompletion({ plan, verdict: unbound }).reason, "verdict-schema-invalid");
});

test("E-09: both verdict revisions are registered", async () => {
  const registry = await loadSchemaRegistry();
  assert.deepEqual(registry.validate("csm-completion-verdict/1", base()).errors, []);
  assert.deepEqual(registry.validate("csm-completion-verdict/2", bound()).errors, []);
});

test("E-09: the CLI says that a /1 verdict is not bound to the plan content", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "verify-completion-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const run = (verdict) => {
    writeFileSync(join(directory, "plan.json"), JSON.stringify(plan));
    writeFileSync(join(directory, "verdict.json"), JSON.stringify(verdict));
    const cli = join(import.meta.dirname, "..", "scripts", "verify-completion.mjs");
    return spawnSync(
      process.execPath,
      [cli, "--plan", join(directory, "plan.json"), "--verdict", join(directory, "verdict.json")],
      { encoding: "utf8" },
    );
  };
  const first = run(base());
  assert.equal(first.status, 0);
  assert.match(first.stdout, /not bound to the plan's content/);
  assert.equal(run(bound()).stdout, "verify-completion: ok\n");
});

const circular = (tasks) => ({
  plan: { planId: "p1", tasks: [{ taskId: "T1", dependsOn: [] }, ...tasks] },
  ids: ["T1", ...tasks.map((task) => task.taskId)],
});

test("E-09: blocked tasks cannot justify each other", () => {
  for (const [tasks, expected] of [
    [
      [
        { taskId: "T2", dependsOn: ["T3"] },
        { taskId: "T3", dependsOn: ["T2"] },
        { taskId: "T4", dependsOn: ["T2"] },
      ],
      ["T2(blocked-cycle)", "T3(blocked-cycle)", "T4(blocked-cycle)"],
    ],
    [[{ taskId: "T2", dependsOn: ["T2"] }], ["T2(blocked-cycle)"]],
  ]) {
    const { plan: looped, ids } = circular(tasks);
    const entries = ids.map((id) => ({
      id,
      verdict: id === "T1" ? "complete" : "blocked-deps",
      evidence: "seen",
    }));
    for (const verdict of [
      { ...base(), tasks: entries },
      bound({ tasks: entries, planDigest: digest(looped) }),
    ])
      assert.deepEqual(verifyCompletion({ plan: looped, verdict }).missing, expected);
  }
});

const seen = (id, verdict = "complete") => ({ id, verdict, evidence: "seen" });

test("FU-101: every failure of a /2 verdict is labelled /2", () => {
  const anonymous = { tasks: plan.tasks };
  const empty = { planId: "p1", tasks: [] };
  const cases = [
    ["verdict-schema-invalid", { extra: 1 }],
    ["reviewers-not-independent", { reviewers: [seen("same"), seen("same")] }],
    ["reviewer-incomplete", { reviewers: [seen("r1"), seen("r2", "incomplete")] }],
    ["verdict-incomplete", { verdict: "incomplete" }],
    ["plan-id-missing", {}, anonymous],
    ["plan-id-mismatch", { planId: "other" }],
    ["plan-digest-mismatch", { planDigest: digest({ planId: "p1" }) }],
    ["duplicate-task-verdict", { tasks: [seen("T001"), seen("T001")] }],
    ["tasks-incomplete", { tasks: [seen("T001")] }],
    ["no-task-complete", { tasks: [], planDigest: digest(empty) }, empty],
  ];
  for (const [reason, over, against = plan] of cases) {
    const result = verifyCompletion({ plan: against, verdict: bound(over) });
    assert.equal(result.reason, reason);
    assert.equal(result.ok, false, reason);
    assert.equal(result.schema, "csm-completion-verdict/2", reason);
  }
});

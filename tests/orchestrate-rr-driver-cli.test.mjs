"use strict";

// Repo-review regressions for scripts/run-orchestrator.mjs and the trace policy
// (A-06, A-09, A-10a, A-11, A-18). Each driver run uses a throwaway cwd, so
// evidence and trace files never land in the repository.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

import { approachFor } from "./helpers-final-review.mjs";
import { resolveTracePolicy } from "../scripts/lib/trace-enforcement.mjs";

const exec = promisify(execFile);
const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const driverPath = join(repoRoot, "scripts", "run-orchestrator.mjs");

async function withSandbox(body) {
  const dir = await mkdtemp(join(tmpdir(), "rr-driver-"));
  try {
    await body(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function runDriver(cwd, args, extraEnv = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("CSM_")) delete env[key];
  Object.assign(env, {
    CSM_TRACE_LOG: join(cwd, "trace.jsonl"),
    XDG_CONFIG_HOME: join(cwd, "xdg"),
    ...extraEnv,
  });
  try {
    const { stdout, stderr } = await exec(process.execPath, [driverPath, ...args], {
      cwd,
      env,
      encoding: "utf8",
      timeout: 90_000,
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code ?? 1, stdout: error.stdout ?? "", stderr: error.stderr ?? "" };
  }
}

async function runApproach(dir, approach) {
  await writeFile(join(dir, "approach.json"), JSON.stringify(approach));
  await writeFile(
    join(dir, "host.mjs"),
    `export default () => ({ async invokeSiblingSkill() {
  return { status: "failed", failure: { class: "child", code: "boom", message: "tests failed" } };
} });\n`,
  );
  return runDriver(dir, [
    "--approach",
    "approach.json",
    "--host",
    "host.mjs",
    "--allow-host-dispatch",
    "--quiet-progress",
  ]);
}

const scanApproach = (runId) => ({
  ...approachFor(runId, "rr"),
  signals: { capabilities: ["csm-scan"], inputs: [] },
});

test("A-06: a run that ends without success exits non-zero", async () => {
  await withSandbox(async (dir) => {
    const result = await runApproach(dir, scanApproach("run-rr-driver-failed"));
    assert.match(result.stdout, /status: (FAILED|BLOCKED|INCOMPLETE)/);
    assert.equal(result.code, 1, result.stdout + result.stderr);
  });
});

test("A-06: a crashed run exits non-zero and prints the underlying error", async () => {
  await withSandbox(async (dir) => {
    const approach = scanApproach("run-rr-driver-crash");
    approach.phases[0].dependencies = ["P9"];
    const result = await runApproach(dir, approach);
    assert.match(result.stdout, /reason: unhandled-exception/);
    assert.match(result.stderr, /crash: .*unknown dependency/);
    assert.equal(result.code, 1);
  });
});

// Stub agent CLI: AGENT_MODE=silent exits 3 without writing anything.
const AGENT = `#!/usr/bin/env node
const fs = require("node:fs");
fs.appendFileSync(process.env.SPAWN_LOG, "spawn\\n");
if (process.env.AGENT_MODE === "silent") process.exit(3);
const envelope = JSON.parse(fs.readFileSync(process.env.CSM_AGENT_SESSION_ENVELOPE, "utf8"));
const identity = {};
for (const key of ["invocationId", "parentRunId", "childRunId", "phaseId", "edgeId", "skill"])
  identity[key] = envelope[key];
fs.writeFileSync(process.env.CSM_AGENT_SESSION_CHILD_OUTPUT, JSON.stringify({
  ...identity,
  schema: "csm-build-output/1",
  attempt: Number(process.env.CSM_AGENT_SESSION_ATTEMPT),
  status: process.env.AGENT_MODE === "incomplete" ? "failed" : "completed",
  requestIdentity: identity,
  inputSchemaDigest: envelope.inputSchemaDigest,
  outputSchemaDigest: envelope.outputSchemaDigest,
  output: { plan: fs.readFileSync(process.env.SPAWN_LOG, "utf8").length },
}));
`;

const plan = (runId) => ({
  schema: "csm-plan/1",
  schemaRevision: 1,
  planId: "rr-driver-plan",
  runId,
  owner: "test",
  status: "complete",
  goal: "repo-review regression fixture",
});

async function bypassSandbox(dir) {
  await mkdir(join(dir, "wt", ".git"), { recursive: true });
  const agent = join(dir, "agent.js");
  await writeFile(agent, AGENT);
  await chmod(agent, 0o755);
  await writeFile(join(dir, "spawns.log"), "");
  const env = {
    CSM_AGENT_SESSION_EXEC: "1",
    CSM_AGENT_SESSION_AGENT_CLI: agent,
    CSM_AGENT_SESSION_WORKTREE_ROOT: join(dir, "wt"),
    CSM_AGENT_SESSION_TIMEOUT_MS: "20000",
    CSM_AGENT_SESSION_POLL_INTERVAL_MS: "50",
    SPAWN_LOG: join(dir, "spawns.log"),
  };
  const spawns = async () =>
    (await readFile(env.SPAWN_LOG, "utf8")).split("\n").filter(Boolean).length;
  return { env, spawns };
}

// An approvals module that returns a fully valid grant, then applies `mutation`.
const approvalsModule = (mutation) => `export default async ({ phase, node, childRunId }) => {
  const approval = {
    schema: "csm-orchestrate-approval/2",
    approvalId: "approval-rr",
    binding: {
      parentRunId: phase.runId,
      childRunId,
      phaseId: phase.phaseId,
      edgeId: "edge-" + node.nodeId,
    },
    scope: [...(node.approvalScope ?? [])],
    approvedDigest: node.capabilityDigest,
    approvedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    status: "approved",
  };
  ${mutation}
  return approval;
};
`;

const BAD_APPROVALS = [
  ["expired", `approval.expiresAt = "2000-01-01T00:00:00.000Z";`, /approval-expired/],
  ["no expiry", `delete approval.expiresAt;`, /approval-expired/],
  ["other run", `approval.binding.parentRunId = "run-other";`, /approval-binding-mismatch/],
  ["empty scope", `approval.scope = [];`, /approval-scope-mismatch/],
  ["other digest", `approval.approvedDigest = "sha256:" + "0".repeat(64);`, /digest-mismatch/],
  ["consumed", `approval.consumedAt = new Date().toISOString();`, /approval-consumed/],
  ["revoked", `approval.revokedAt = new Date().toISOString();`, /approval-revoked/],
];

test("A-09: the bypass gate rejects approvals that do not authorise this dispatch", async () => {
  await withSandbox(async (dir) => {
    const { env, spawns } = await bypassSandbox(dir);
    for (const [index, [label, mutation, code]] of BAD_APPROVALS.entries()) {
      await writeFile(join(dir, "plan.json"), JSON.stringify(plan(`run-rr-appr-${index}`)));
      await writeFile(join(dir, `approvals-${index}.mjs`), approvalsModule(mutation));
      const result = await runDriver(
        dir,
        ["--plan", "plan.json", "--approvals", `approvals-${index}.mjs`],
        env,
      );
      assert.equal(await spawns(), 0, `${label}: the agent must not be spawned`);
      assert.equal(result.code, 1, label);
      assert.match(result.stderr, code, label);
    }
    await writeFile(join(dir, "plan.json"), JSON.stringify(plan("run-rr-appr-good")));
    await writeFile(join(dir, "approvals-good.mjs"), approvalsModule(""));
    const good = await runDriver(
      dir,
      ["--plan", "plan.json", "--approvals", "approvals-good.mjs"],
      env,
    );
    assert.equal(good.code, 0, good.stderr);
    assert.equal(await spawns(), 1);
  });
});

// The same id on every call, bound to whatever run asks.
const FIXED_APPROVAL = approvalsModule("");

test("A-09: an approval that authorised a spawn is refused on --resume and by other runs", async () => {
  await withSandbox(async (dir) => {
    const { env, spawns } = await bypassSandbox(dir);
    await writeFile(join(dir, "approvals.mjs"), FIXED_APPROVAL);
    const args = ["--plan", "plan.json", "--approvals", "approvals.mjs"];
    await writeFile(join(dir, "plan.json"), JSON.stringify(plan("run-rr-once")));
    const first = await runDriver(dir, args, { ...env, AGENT_MODE: "silent" });
    assert.equal(first.code, 1);
    assert.equal(await spawns(), 1);
    const resumed = await runDriver(dir, [...args, "--resume"], env);
    assert.equal(resumed.code, 1, resumed.stdout);
    assert.match(resumed.stderr, /approval-consumed/);
    await writeFile(join(dir, "plan.json"), JSON.stringify(plan("run-rr-once-other")));
    const other = await runDriver(dir, args, env);
    assert.match(other.stderr, /approval-consumed/);
    assert.equal(await spawns(), 1);
  });
});

test("A-09: two processes cannot both consume one approval", async () => {
  await withSandbox(async (dir) => {
    const { env, spawns } = await bypassSandbox(dir);
    await writeFile(join(dir, "approvals.mjs"), FIXED_APPROVAL);
    const results = await Promise.all(
      ["a", "b", "c", "d"].map(async (name) => {
        await writeFile(join(dir, `${name}.json`), JSON.stringify(plan(`run-rr-race-${name}`)));
        const args = ["--plan", `${name}.json`, "--approvals", "approvals.mjs"];
        return runDriver(dir, args, env);
      }),
    );
    assert.equal(await spawns(), 1);
    assert.equal(results.filter((r) => /approval-consumed/.test(r.stderr)).length, 3);
  });
});

test("A-09: the approval test hook grants a new id for every attempt", async () => {
  await withSandbox(async (dir) => {
    const { env, spawns } = await bypassSandbox(dir);
    env.CSM_AGENT_SESSION_APPROVED = "1";
    await writeFile(join(dir, "plan.json"), JSON.stringify(plan("run-rr-hook")));
    await runDriver(dir, ["--plan", "plan.json"], { ...env, AGENT_MODE: "silent" });
    const resumed = await runDriver(dir, ["--plan", "plan.json", "--resume"], env);
    assert.equal(resumed.code, 0, resumed.stderr);
    assert.equal(await spawns(), 2);
    const records = await readdir(
      join(dir, ".agents", "evidence", "orchestrator", "consumed-approvals"),
    );
    assert.equal(records.length, 2);
  });
});

test("X-C-1: the driver behaves the same through a symlinked checkout path", async () => {
  await withSandbox(async (dir) => {
    const link = join(dir, "checkout");
    await symlink(repoRoot, link);
    const run = (script) =>
      exec(process.execPath, [script], { cwd: dir, encoding: "utf8" }).then(
        () => ({ code: 0, stderr: "" }),
        (error) => ({ code: error.code, stderr: error.stderr }),
      );
    const real = await run(driverPath);
    const linked = await run(join(link, "scripts", "run-orchestrator.mjs"));
    assert.equal(real.code, 1);
    assert.equal(linked.code, 1);
    assert.match(linked.stderr, /usage: run-orchestrator\.mjs/);
  });
});

test("B-17: the driver says why a sandbox run without a publisher has no artifacts", async () => {
  const { sandboxNoArtifactsHint } = await import("../scripts/run-orchestrator.mjs");
  const config = { enabled: true, workerSource: "x" };
  assert.match(sandboxNoArtifactsHint("no-artifacts", config), /publishOutput.*\.mjs.*\.json/s);
  assert.equal(sandboxNoArtifactsHint("tests-failed", config), null);
  assert.equal(sandboxNoArtifactsHint("no-artifacts", null), null);
  assert.equal(
    sandboxNoArtifactsHint("no-artifacts", { ...config, publishOutput: async () => ({}) }),
    null,
  );
  const usage = await runDriver(repoRoot, []);
  assert.match(usage.stderr, /publishOutput.*\.mjs.*no-artifacts/);
});

test("A-10a: --resume of a completed bypass run does not dispatch again", async () => {
  await withSandbox(async (dir) => {
    const { env, spawns } = await bypassSandbox(dir);
    env.CSM_AGENT_SESSION_APPROVED = "1";
    await writeFile(join(dir, "plan.json"), JSON.stringify(plan("run-rr-resume-done")));
    assert.equal((await runDriver(dir, ["--plan", "plan.json"], env)).code, 0);
    const resumed = await runDriver(dir, ["--plan", "plan.json", "--resume"], {
      ...env,
      AGENT_MODE: "silent",
    });
    assert.equal(await spawns(), 1, "a completed run must not be dispatched again");
    assert.match(resumed.stdout, /status: completed/);
    assert.equal(resumed.code, 0, resumed.stderr);
  });
});

test("A-10a: --resume never accepts the child output of an earlier dispatch", async () => {
  await withSandbox(async (dir) => {
    const { env, spawns } = await bypassSandbox(dir);
    env.CSM_AGENT_SESSION_APPROVED = "1";
    await writeFile(join(dir, "plan.json"), JSON.stringify(plan("run-rr-resume-stale")));
    // First session writes a child output whose status is not completed.
    const first = await runDriver(dir, ["--plan", "plan.json"], {
      ...env,
      AGENT_MODE: "incomplete",
    });
    assert.equal(first.code, 1);
    const resumed = await runDriver(dir, ["--plan", "plan.json", "--resume"], {
      ...env,
      AGENT_MODE: "silent",
    });
    assert.equal(await spawns(), 2);
    assert.equal(resumed.code, 1, resumed.stdout);
    const result = JSON.parse(
      await readFile(
        join(
          dir,
          ".agents",
          "evidence",
          "orchestrator",
          "run-rr-resume-stale",
          "bypass-result.json",
        ),
        "utf8",
      ),
    );
    assert.equal(result.failure.code, "agent-session-exited", "the new session's outcome counts");
    const evidence = join(dir, "wt", ".agents", "evidence", "run-rr-resume-stale-child");
    const stale = (await readdir(evidence)).filter((name) =>
      name.startsWith("child-output.json.stale-"),
    );
    assert.equal(stale.length, 1, "the earlier output is kept as evidence");
    const kept = JSON.parse(await readFile(join(evidence, stale[0]), "utf8"));
    assert.equal(kept.status, "failed");
    assert.ok(!(await readdir(evidence)).includes("child-output.json"));
  });
});

const request = (runId, artifactRef) => ({
  schema: "csm-orchestrate-request/1",
  schemaRevision: 1,
  requestId: "rr-request",
  runId,
  kind: "execute-plan",
  prompt: "run the plan",
  artifactRef,
});

test("A-11: an execute-plan request hands the referenced plan to the agent", async () => {
  await withSandbox(async (dir) => {
    const { env } = await bypassSandbox(dir);
    env.CSM_AGENT_SESSION_APPROVED = "1";
    await mkdir(join(dir, "plans"));
    await writeFile(join(dir, "plans", "real-work-csm.json"), JSON.stringify(plan("run-rr-ref")));
    await writeFile(
      join(dir, "req.json"),
      JSON.stringify(request("run-rr-req", "plans/real-work-csm.json")),
    );
    const result = await runDriver(dir, ["--request", "req.json"], env);
    assert.equal(result.code, 0, result.stderr);
    const prompt = await readFile(
      join(dir, "wt", ".agents", "evidence", "run-rr-req-child", "session-prompt.md"),
      "utf8",
    );
    assert.match(prompt, /^Plan file \(implement this saved CSM plan\): .*real-work-csm\.json$/m);
  });
});

test("A-11: an execute-plan request without a usable plan reference never spawns", async () => {
  await withSandbox(async (dir) => {
    const { env, spawns } = await bypassSandbox(dir);
    env.CSM_AGENT_SESSION_APPROVED = "1";
    await writeFile(join(dir, "not-a-plan.json"), JSON.stringify(request("run-rr-x", null)));
    for (const [index, ref] of [null, "plan", "missing.json", "not-a-plan.json"].entries()) {
      await writeFile(join(dir, "req.json"), JSON.stringify(request(`run-rr-bad-${index}`, ref)));
      const result = await runDriver(dir, ["--request", "req.json"], env);
      assert.equal(result.code, 1, String(ref));
      assert.match(result.stderr, /artifactRef/, String(ref));
    }
    assert.equal(await spawns(), 0);
  });
});

test("A-18: a mistyped CSM_TRACE_ENFORCE never silently weakens enforcement", () => {
  const warnings = [];
  const resolve = (value) =>
    resolveTracePolicy({
      env: { CSM_TRACE_ENFORCE: value },
      warn: (message) => warnings.push(message),
    });
  for (const value of ["Required", "REQUIRED", " required "])
    assert.equal(resolve(value), "required", value);
  assert.equal(resolve("OFF"), "off");
  assert.equal(warnings.length, 0);
  assert.equal(resolve(""), "auto");
  for (const value of ["require", "on"]) assert.equal(resolve(value), "required", value);
  assert.equal(warnings.length, 2);
  assert.match(warnings[0], /CSM_TRACE_ENFORCE.*require/);
});

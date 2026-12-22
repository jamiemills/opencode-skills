#!/usr/bin/env node
"use strict";

// T013: deterministic completion verifier. Given a csm plan and a typed
// multi-reviewer verdict, it asserts (a) >= 2 independent reviewers all return
// `complete`, and (b) every plan task carries a terminal per-task verdict with
// evidence. A /2 verdict also carries the digest of the plan it reviewed; a /1
// verdict is not bound to the plan's content and the output says so. `--git-clean` asserts the tree has no uncommitted changes; a CI
// mode is deferred to the landing step. Exit codes: 0 ok, 2 not-ok, 1 usage.

import { readFileSync, realpathSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { createSchemaValidator, digest } from "../lib/schema-runtime/index.mjs";

export const VERDICT_SCHEMA = "csm-completion-verdict/1";
export const TERMINAL_TASK_VERDICTS = Object.freeze(["complete", "blocked-deps"]);
export const BOUND_VERDICT_SCHEMA = "csm-completion-verdict/2";
const VERDICT_SCHEMA_PATHS = Object.freeze({
  [VERDICT_SCHEMA]: "schemas/csm-completion-verdict.schema.json",
  [BOUND_VERDICT_SCHEMA]: "schemas/csm-completion-verdict.v2.schema.json",
});

function loadVerdictValidator(id) {
  const schema = JSON.parse(
    readFileSync(new URL(`../${VERDICT_SCHEMA_PATHS[id]}`, import.meta.url), "utf8"),
  );
  return createSchemaValidator({ schemas: [schema] });
}

// Blocked tasks in or behind a dependency cycle among blocked tasks: nothing
// outside the cycle is unfinished, so the block justifies itself.
function selfBlocked(tasks, byId) {
  const blocked = new Map(
    tasks
      .filter((task) => byId.get(taskIdOf(task))?.verdict === "blocked-deps")
      .map((task) => [taskIdOf(task), [task.dependsOn ?? []].flat().map(String)]),
  );
  for (let changed = true; changed;) {
    changed = false;
    for (const [id, deps] of blocked) {
      if (deps.some((dep) => blocked.has(dep))) continue;
      blocked.delete(id);
      changed = true;
    }
  }
  return blocked;
}

function taskIdOf(task) {
  return String(task?.taskId ?? task?.id ?? task?.ordinal ?? "");
}

// Pure verdict over already-parsed plan + verdict objects.
export function verifyCompletion({ plan, verdict } = {}) {
  if (!plan || typeof plan !== "object")
    return { schema: VERDICT_SCHEMA, ok: false, reason: "plan-missing" };
  if (!verdict || typeof verdict !== "object")
    return { schema: VERDICT_SCHEMA, ok: false, reason: "verdict-missing" };

  const revision = verdict.schema === BOUND_VERDICT_SCHEMA ? BOUND_VERDICT_SCHEMA : VERDICT_SCHEMA;
  const valid = loadVerdictValidator(revision).validate(revision, verdict);
  if (!valid.valid) return { schema: VERDICT_SCHEMA, ok: false, reason: "verdict-schema-invalid" };

  const reviewers = verdict.reviewers ?? [];
  const distinct = new Set(reviewers.map((r) => r.id));
  if (reviewers.length < 2 || distinct.size < 2)
    return { schema: VERDICT_SCHEMA, ok: false, reason: "reviewers-not-independent" };
  if (reviewers.some((r) => r.verdict !== "complete"))
    return { schema: VERDICT_SCHEMA, ok: false, reason: "reviewer-incomplete" };
  if (verdict.verdict !== "complete")
    return { schema: VERDICT_SCHEMA, ok: false, reason: "verdict-incomplete" };
  if (typeof plan.planId !== "string" || plan.planId === "")
    return { schema: VERDICT_SCHEMA, ok: false, reason: "plan-id-missing" };
  if (verdict.planId !== plan.planId)
    return { schema: VERDICT_SCHEMA, ok: false, reason: "plan-id-mismatch" };
  const planBound = revision === BOUND_VERDICT_SCHEMA;
  if (planBound && verdict.planDigest !== digest(plan))
    return { schema: revision, ok: false, reason: "plan-digest-mismatch" };

  const byId = new Map((verdict.tasks ?? []).map((t) => [String(t.id), t]));
  if (byId.size !== (verdict.tasks ?? []).length)
    return { schema: VERDICT_SCHEMA, ok: false, reason: "duplicate-task-verdict" };
  const done = (id) => byId.get(String(id))?.verdict === "complete";
  const tasks = Array.isArray(plan.tasks) ? plan.tasks : [];
  const circular = selfBlocked(tasks, byId);
  const missing = [];
  for (const task of tasks) {
    const id = taskIdOf(task);
    const entry = byId.get(id);
    if (!entry) {
      missing.push(id);
      continue;
    }
    if (!TERMINAL_TASK_VERDICTS.includes(entry.verdict)) {
      missing.push(id);
      continue;
    }
    if ((entry.evidence ?? "").trim().length === 0) missing.push(`${id}(no-evidence)`);
    else if (circular.has(id)) missing.push(`${id}(blocked-cycle)`);
    // A declared dependency list must actually contain something unfinished.
    else if (
      entry.verdict === "blocked-deps" &&
      Array.isArray(task.dependsOn) &&
      task.dependsOn.every(done)
    )
      missing.push(`${id}(unjustified-block)`);
  }
  if (missing.length)
    return { schema: VERDICT_SCHEMA, ok: false, reason: "tasks-incomplete", missing };
  // A plan with no tasks has had nothing done either.
  if (!tasks.some((task) => done(taskIdOf(task))))
    return { schema: VERDICT_SCHEMA, ok: false, reason: "no-task-complete" };
  return { schema: revision, ok: true, reason: "ok", tasks: tasks.length, planBound };
}

export function verifyGitClean({ cwd = process.cwd(), run = spawnSync } = {}) {
  const result = run("git", ["status", "--porcelain"], { cwd, encoding: "utf8" });
  if (result.status !== 0) return { schema: VERDICT_SCHEMA, ok: false, reason: "git-unavailable" };
  const dirty = String(result.stdout ?? "").trim();
  if (dirty.length > 0)
    return {
      schema: VERDICT_SCHEMA,
      ok: false,
      reason: "git-dirty",
      dirty: dirty.split("\n").length,
    };
  return { schema: VERDICT_SCHEMA, ok: true, reason: "ok" };
}

// Only the newest run of each workflow+event pair speaks for it. Runs that name
// no workflow cannot be shown to supersede one another, so each one counts.
function latestPerWorkflow(runs) {
  const latest = new Map();
  for (const [index, entry] of runs.entries()) {
    const key = entry.workflowName ? `${entry.workflowName}\u0000${entry.event}` : index;
    const held = latest.get(key);
    if (!held || String(entry.createdAt) > String(held.createdAt)) latest.set(key, entry);
  }
  return [...latest.values()];
}

// T015: assert CI for `sha` on `branch` is green: every workflow run for it has
// completed successfully (or was skipped) and at least one succeeded. Reads the
// runs via `gh`; if `gh` is unavailable the check fails closed.
export function verifyCiGreen({ sha, branch = "main", cwd = process.cwd(), run = spawnSync } = {}) {
  let resolved = sha;
  if (!resolved || resolved === "HEAD") {
    const head = run("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" });
    if (head.status !== 0) return { schema: VERDICT_SCHEMA, ok: false, reason: "git-unavailable" };
    resolved = String(head.stdout ?? "").trim();
  }
  const listed = run(
    "gh",
    [
      "run",
      "list",
      "--branch",
      branch,
      "--limit",
      "30",
      "--json",
      "headSha,status,conclusion,workflowName,event,createdAt",
    ],
    { cwd, encoding: "utf8" },
  );
  if (listed.status !== 0) return { schema: VERDICT_SCHEMA, ok: false, reason: "ci-unavailable" };
  let runs;
  try {
    runs = JSON.parse(String(listed.stdout ?? "[]"));
  } catch {
    return { schema: VERDICT_SCHEMA, ok: false, reason: "ci-unparseable" };
  }
  const forSha = runs.filter((r) => String(r.headSha ?? "").startsWith(resolved));
  if (forSha.length === 0)
    return { schema: VERDICT_SCHEMA, ok: false, reason: "ci-pending", sha: resolved };
  const latest = latestPerWorkflow(forSha);
  const green =
    latest.some((r) => r.conclusion === "success") &&
    latest.every((r) => r.status === "completed" && ["success", "skipped"].includes(r.conclusion));
  return green
    ? { schema: VERDICT_SCHEMA, ok: true, reason: "ok", sha: resolved }
    : { schema: VERDICT_SCHEMA, ok: false, reason: "ci-not-green", sha: resolved };
}

function parseArgs(argv) {
  const flags = { mode: "verdict" };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--git-clean") {
      flags.mode = "git-clean";
      continue;
    }
    if (token === "--ci-green") {
      flags.mode = "ci-green";
      continue;
    }
    if (!token.startsWith("--")) continue;
    const name = token.slice(2);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--"))
      throw new TypeError(`--${name} needs a value`);
    flags[name] = value;
    i += 1;
  }
  return flags;
}

export function runVerifyCompletionCli({ argv = process.argv.slice(2), cwd = process.cwd() } = {}) {
  const flags = parseArgs(argv);
  if (flags.mode === "git-clean") return verifyGitClean({ cwd });
  if (flags.mode === "ci-green") return verifyCiGreen({ sha: flags.sha, cwd });
  if (typeof flags.plan !== "string" || typeof flags.verdict !== "string")
    throw new TypeError("usage: verify-completion --plan <path> --verdict <path> | --git-clean");
  const plan = JSON.parse(readFileSync(flags.plan, "utf8"));
  const verdict = JSON.parse(readFileSync(flags.verdict, "utf8"));
  return verifyCompletion({ plan, verdict });
}

// Compare real paths: through a symlinked checkout argv[1] and import.meta.url
// differ, and the CLI would exit 0 without running.
function isMain() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  try {
    const result = runVerifyCompletionCli({});
    process.stdout.write(
      `verify-completion: ${result.reason}${result.missing ? ` (${result.missing.join(", ")})` : ""}${
        result.planBound === false
          ? ` (${VERDICT_SCHEMA} is not bound to the plan's content: a plan changed after review is not detected; use ${BOUND_VERDICT_SCHEMA} with planDigest)`
          : ""
      }\n`,
    );
    process.exit(result.ok ? 0 : 2);
  } catch (error) {
    process.stderr.write(`${error?.message ?? error}\n`);
    process.exit(1);
  }
}

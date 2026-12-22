"use strict";

// Regression tests for the agent-session executor (review findings A-08, B-06, B-07).

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { digest } from "../lib/schema-runtime/index.mjs";
import { createCsmBuildAgentSessionExecutor } from "../scripts/lib/agent-session-executor.mjs";

process.env.CSM_AGENT_SESSION_EXEC = "1";

const REQUEST = Object.freeze({
  invocationId: "invocation-rr",
  parentRunId: "run-rr-parent",
  childRunId: "run-rr-child",
  phaseId: "phase-rr",
  edgeId: "edge-rr",
  skill: "csm-build",
  attempt: 0,
  input: {},
  inputSchema: "request/1",
  inputSchemaDigest: digest("rr-input"),
  outputSchema: "csm-build-output/1",
  outputSchemaDigest: digest("rr-output"),
});

// Stub agent prelude: `out` is a valid child output, `p` the path to write it to.
const PRELUDE = `const fs = require("node:fs");
const e = JSON.parse(fs.readFileSync(process.env.CSM_AGENT_SESSION_ENVELOPE, "utf8"));
const out = JSON.stringify({ ...e, attempt: 0, status: "completed", output: { n: 1 } });
const p = process.env.CSM_AGENT_SESSION_CHILD_OUTPUT;`;

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "csm-rr-exec-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const worktree = join(root, "wt");
  await mkdir(join(worktree, ".git"), { recursive: true });
  let count = 0;
  const agent = async (body) => {
    const file = join(root, `agent-${(count += 1)}.cjs`);
    await writeFile(file, `#!${process.execPath}\n${PRELUDE}\n${body}\n`);
    await chmod(file, 0o755);
    return file;
  };
  const run = (agentCli, options = {}, request = REQUEST) =>
    createCsmBuildAgentSessionExecutor({
      agentCli,
      worktreeRoot: worktree,
      pollIntervalMs: 25,
      timeoutMs: 20_000,
      ...options,
    }).execute(request);
  return { root, worktree, agent, run };
}

test("A-08: an agent that writes the prompt's exact JSON shape is accepted", async (t) => {
  const { agent, run } = await fixture(t);
  const cli = await agent(`
const prompt = fs.readFileSync(process.argv[4], "utf8");
let shape = prompt.split("\`\`\`json\\n")[1].split("\\n\`\`\`")[0];
for (const field of ["invocationId", "parentRunId", "childRunId", "phaseId", "edgeId"])
  shape = shape.replace('"' + field + '": "<from envelope>"', '"' + field + '": "' + e[field] + '"');
const doc = JSON.parse(shape);
doc.inputSchemaDigest = e.inputSchemaDigest;
doc.outputSchemaDigest = e.outputSchemaDigest;
fs.writeFileSync(p, JSON.stringify(doc));`);
  const result = await run(cli);
  assert.equal(result.status, "completed", result.failure?.message);
});

test("A-08: a wrong or missing identity is still refused", async (t) => {
  const { agent, run } = await fixture(t);
  for (const mutate of [
    `doc.requestIdentity = { ...e, childRunId: "run-other" };`,
    `doc.requestIdentity = e; doc.childRunId = "run-other";`,
    ``,
  ]) {
    const cli = await agent(`
const doc = { attempt: 0, status: "completed", inputSchemaDigest: e.inputSchemaDigest, outputSchemaDigest: e.outputSchemaDigest };
${mutate}
fs.writeFileSync(p, JSON.stringify(doc));`);
    const result = await run(cli);
    assert.equal(result.status, "failed", mutate);
    assert.equal(result.failure.code, "agent-session-child-invalid");
  }
});

test("B-06: a child output left by an earlier session is never accepted", async (t) => {
  const { worktree, agent, run } = await fixture(t);
  const first = await run(await agent(`fs.writeFileSync(p, out);`));
  assert.equal(first.status, "completed", first.failure?.message);
  const canonical = join(worktree, ".agents", "evidence", REQUEST.childRunId, "child-output.json");
  assert.ok(existsSync(canonical), "the accepted output stays at its durable path");

  const second = await run(await agent(`process.exit(7);`));
  assert.equal(second.status, "failed");
  assert.equal(second.failure.code, "agent-session-exited");
  assert.equal(existsSync(canonical), false, "the earlier output is not left as this run's");
});

test("B-06: a writer from an earlier session cannot satisfy a later one", async (t) => {
  const { root, agent, run } = await fixture(t);
  const seen = join(root, "paths");
  const record = `fs.appendFileSync(${JSON.stringify(seen)}, p + "\\n");`;
  await run(await agent(`${record} process.exit(7);`));
  await run(await agent(`${record} process.exit(7);`));
  const [one, two] = (await readFile(seen, "utf8")).trim().split("\n");
  assert.ok(two, "both sessions ran");
  assert.notEqual(one, two);
});

const git = (cwd, ...args) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
    cwd,
    stdio: "ignore",
  });

async function repository(dir) {
  await mkdir(dir, { recursive: true });
  git(dir, "init", "-q");
  git(dir, "commit", "-q", "--allow-empty", "-m", "init");
  return dir;
}

test("B-06: a derived worktree path is reused only for this repository and branch", async (t) => {
  const { root, agent, run } = await fixture(t);
  const repoRoot = await repository(join(root, "repo"));
  const cli = await agent(`fs.writeFileSync(p, out);`);
  const options = (parentDir) => ({ worktreeRoot: null, repoRoot, parentDir });
  const request = { ...REQUEST, input: { goalSlug: "goal" } };

  const foreign = join(root, "foreign");
  await repository(join(foreign, "goal"));
  const refusedForeign = await run(cli, options(foreign), request);
  assert.equal(refusedForeign.failure?.code, "agent-session-worktree-failed");

  const wrongBranch = join(root, "wrong-branch");
  git(repoRoot, "worktree", "add", "-q", "-b", "other", join(wrongBranch, "goal"));
  const refusedBranch = await run(cli, options(wrongBranch), request);
  assert.equal(refusedBranch.failure?.code, "agent-session-worktree-failed");

  const good = join(root, "good");
  git(repoRoot, "worktree", "add", "-q", "-b", "wt/goal", join(good, "goal"));
  const reused = await run(cli, options(good), request);
  assert.equal(reused.status, "completed", reused.failure?.message);
});

test("B-06: long goals sharing a 60-character prefix get different worktrees", async (t) => {
  const { root, agent, run } = await fixture(t);
  const slugs = [];
  const wtSessionScript = join(root, "wt-session-stub.cjs");
  const seen = join(root, "slugs");
  await writeFile(
    wtSessionScript,
    `require("node:fs").appendFileSync(${JSON.stringify(seen)}, process.argv[3] + "\\n"); process.exit(1);`,
  );
  const cli = await agent(`fs.writeFileSync(p, out);`);
  for (const suffix of ["alpha", "beta"])
    await run(
      cli,
      { worktreeRoot: null, parentDir: join(root, "none"), repoRoot: root, wtSessionScript },
      { ...REQUEST, input: { goalSlug: `${"g".repeat(60)}-${suffix}` } },
    );
  slugs.push(...(await readFile(seen, "utf8")).trim().split("\n"));
  assert.notEqual(slugs[0], slugs[1]);
  for (const slug of slugs) assert.match(slug, /^[a-z0-9][a-z0-9-]{0,59}$/);
});

test("B-07: a child output written in two chunks is read only when whole", async (t) => {
  const { agent, run } = await fixture(t);
  const cli = await agent(`
const fd = fs.openSync(p, "w");
fs.writeSync(fd, out.slice(0, 20));
setTimeout(() => fs.writeSync(fd, out.slice(20)), 700);`);
  const result = await run(cli);
  assert.equal(result.status, "completed", result.failure?.message);
});

const writeLater = (file) =>
  `setTimeout(() => require("node:fs").writeFileSync(${JSON.stringify(file)}, "x"), 1500)`;

test("B-07: the child and its descendants are stopped before a result is returned", async (t) => {
  const { root, agent, run } = await fixture(t);
  const late = join(root, "late.txt");
  const lateChild = join(root, "late-grandchild.txt");
  const cli = await agent(`
require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(writeLater(lateChild))}], { stdio: "inherit" });
fs.writeFileSync(p, out);
${writeLater(late)};`);
  const result = await run(cli, { exitGraceMs: 100 });
  assert.equal(result.status, "completed", result.failure?.message);
  await new Promise((resolve) => setTimeout(resolve, 2200));
  assert.equal(existsSync(late), false);
  assert.equal(existsSync(lateChild), false);
});

test("B-07: unreadable output from an exited child is reported as invalid at once", async (t) => {
  const { agent, run } = await fixture(t);
  const result = await run(await agent(`fs.writeFileSync(p, "not json");`));
  assert.equal(result.failure?.code, "agent-session-child-invalid");
});

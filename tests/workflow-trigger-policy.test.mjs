import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = join(fileURLToPath(new URL("..", import.meta.url)));
const workflowRoot = join(root, ".github", "workflows");

test("ordinary CI triggers cannot reach a publication command", async () => {
  const ci = await readFile(join(workflowRoot, "ci.yml"), "utf8");
  assert.match(ci, /\n  push:\n/);
  assert.match(ci, /\n  pull_request:\n/);
  assert.doesNotMatch(ci, /npm\s+publish|pnpm\s+publish|yarn\s+publish|pages deploy/i);
  assert.doesNotMatch(ci, /\bpublish\b/i);
  assert.match(ci, /contents:\s*read/);
});

test("wt/** worktree branches never trigger the ordinary CI pipeline on push", async () => {
  const ci = await readFile(join(workflowRoot, "ci.yml"), "utf8");
  // branches-ignore must be in YAML block form (key on its own line, list
  // items indented) so the trigger is a literal pattern list, not a flow-map
  // accident that workflows parse differently.
  assert.match(
    ci,
    /\n  push:\n(?:[ \t]*#.*\n)*    branches-ignore:\n      - ['"]wt\/\*\*['"]\n/,
    "push must carry a block-form branches-ignore for wt/**",
  );
  assert.match(ci, /\n  pull_request:\n(?!\s+branches)/, "pull_request must stay unfiltered");
  // wt/** pushes must not silently disable pull_request triggers either: the
  // pull_request key must still be present as its own top-level trigger.
  assert.match(ci, /\n  pull_request:\n/);
});

test("any future workflow containing publication is manually triggerable only", async () => {
  for (const name of await readdir(workflowRoot)) {
    if (!name.endsWith(".yml") && !name.endsWith(".yaml")) continue;
    const content = await readFile(join(workflowRoot, name), "utf8");
    if (!/npm\s+publish|pnpm\s+publish|yarn\s+publish|pages deploy/i.test(content)) continue;
    assert.match(content, /\n  workflow_dispatch:\s*(?:#.*)?\n/);
    assert.doesNotMatch(content, /\n  push:\s*(?:#.*)?\n|\n  pull_request:\s*(?:#.*)?\n/);
  }
});

test("CO-23: no workflow file holds an unusual line break or control character", async () => {
  const names = await readdir(workflowRoot);
  assert.ok(names.length >= 3, "the workflow directory must have been read");
  const violations = [];
  for (const name of names)
    violations.push(...characterViolations(name, await readFile(join(workflowRoot, name), "utf8")));
  assert.deepEqual(violations, []);
});

// A self-hosted runner can be registered for this repository, so which runner a
// job may select is policy. Every `runs-on` must name a GitHub-hosted image. The
// one exception is the single job of macos-portability.yml, whose expression
// tests/ci-gates-policy.test.mjs pins exactly. A runner's own labels (`macOS`,
// `ARM64`) select a self-hosted machine without the word `self-hosted`, so this
// is an allowlist of values, not a search for that word.
const HOSTED_IMAGE = /^(?:ubuntu|macos|windows)-(?:latest|\d+(?:\.\d+)?)$/;
const PINNED_RUNNER_WORKFLOW = "macos-portability.yml";

// The runner checks below read lines, not YAML (there is no YAML dependency), so
// a workflow must first keep to the block shape that reading assumes: `jobs:`
// alone on its line, each job id alone on a line at two spaces, each job key at
// four. A `jobs` map or a job written as a flow mapping, another indent or an
// escaped key is refused, and so is a key not in these lists (`strategy`, for
// one) until the list is extended on purpose. `shapeViolations` does not check
// what follows a listed key other than `jobs` on its line, so `env: { A: b }`
// and `steps: [{ run: "true" }]` pass it. What a `runs-on` line may hold is
// decided in `runnerViolations`.
const TOP_KEY = /^(?:name|on|permissions|env|concurrency|defaults|jobs):(?: |$)/;
const JOB_ID = /^ {2}[A-Za-z_][\w-]*:\s*(?:#.*)?$/;
const JOB_KEY =
  /^ {4}(?:name|needs|if|runs-on|timeout-minutes|permissions|environment|steps|env|continue-on-error):(?: |$)/;

function shapeViolations(name, lines) {
  const violations = [];
  let first = true;
  let inJobs = false;
  // null outside a job; "open" until the job's first key has set its indent.
  let job = null;
  for (const line of lines.filter((candidate) => candidate.trim())) {
    const indent = line.length - line.trimStart().length;
    let allowed = true;
    if (indent === 0) {
      inJobs = line.startsWith("jobs:");
      job = null;
      allowed = inJobs ? /^jobs:\s*(?:#.*)?$/.test(line) : TOP_KEY.test(line);
    } else if (first) {
      allowed = false; // an indented document would hide its top-level keys
    } else if (inJobs && indent === 2) {
      allowed = JOB_ID.test(line);
      job = allowed ? "open" : null;
    } else if (inJobs) {
      if (job === null || indent < 4) allowed = false;
      else if (indent === 4 || job === "open") allowed = JOB_KEY.test(line);
      if (job === "open") job = "keys";
    }
    first = false;
    if (!allowed) violations.push(`${name}: unexpected workflow shape: ${line.trim()}`);
  }
  return violations;
}

// A workflow parser may end a line at a character these checks do not split on
// (YAML 1.1 lists U+0085, U+2028 and U+2029), which would hide a key inside what
// reads here as a comment. So a workflow may hold no control character but tab,
// line feed and carriage return with line feed, and neither U+2028 nor U+2029.
const UNUSUAL_CHARACTER = /(?!\t|\n|\r\n)[\p{Cc}\u2028\u2029]/gu;

function characterViolations(name, content) {
  return Array.from(content.matchAll(UNUSUAL_CHARACTER), (match) => {
    const line = content.slice(0, match.index).split("\n").length;
    const code = match[0].codePointAt(0).toString(16).toUpperCase().padStart(4, "0");
    return `${name}:${line}: refused character U+${code}`;
  });
}

function runnerViolations(name, content) {
  const lines = content.split(/\r\n?|\n/).filter((line) => !/^\s*#/.test(line));
  const violations = [...characterViolations(name, content), ...shapeViolations(name, lines)];
  const values = [];
  for (const line of lines.filter((candidate) => /runs-on/i.test(candidate))) {
    const value = /^ {4}runs-on: (\S.*)$/.exec(line)?.[1];
    if (value === undefined)
      violations.push(`${name}: runs-on is not one plain line: ${line.trim()}`);
    else values.push(value);
  }
  if (name === PINNED_RUNNER_WORKFLOW) {
    if (values.length !== 1)
      violations.push(`${name}: expected exactly one job, found ${values.length}`);
  } else {
    for (const value of values) {
      if (!HOSTED_IMAGE.test(value))
        violations.push(`${name}: runs-on is not a GitHub-hosted image: ${value}`);
    }
  }
  // A job that calls a reusable workflow takes its runner from that workflow.
  for (const line of lines.filter((candidate) => /^ {4}["']?uses["']?\s*:/.test(candidate))) {
    violations.push(`${name}: a job calls a reusable workflow: ${line.trim()}`);
  }
  return violations;
}

const job = (body) => `jobs:\n  build:\n${body}\n    steps:\n      - run: "true"\n`;

test("X3-ORCH-3: only the pinned macOS portability job may select a runner that is not GitHub-hosted", async () => {
  const violations = [];
  let workflows = 0;
  for (const name of await readdir(workflowRoot)) {
    if (!name.endsWith(".yml") && !name.endsWith(".yaml")) continue;
    workflows += 1;
    violations.push(...runnerViolations(name, await readFile(join(workflowRoot, name), "utf8")));
  }
  assert.ok(workflows >= 3, "the workflow directory must have been read");
  assert.deepEqual(
    violations,
    [],
    "review any new runner selection for this public repository, then extend this test on purpose",
  );
});

test("X3-ORCH-3: the runner allowlist refuses each way a job can reach a self-hosted machine", () => {
  const refused = {
    "label list": "    runs-on: [self-hosted, macOS, ARM64]",
    "self-hosted alone": "    runs-on: self-hosted",
    "runner labels without the word self-hosted": "    runs-on: [macOS, ARM64]",
    "one runner label": "    runs-on: macOS",
    "block list": "    runs-on:\n      - self-hosted\n      - macOS",
    "runner group": "    runs-on:\n      group: mac",
    "matrix expression": "    runs-on: ${{ matrix.os }}",
    "quoted key": '    "runs-on": self-hosted',
    "trailing comment": "    runs-on: self-hosted # ubuntu-24.04",
    "flow list of a hosted image": "    runs-on: [ubuntu-24.04]",
    "flow mapping": "    runs-on: { group: x }",
    "reusable workflow": "    uses: other/repo/.github/workflows/build.yml@main",
    // X4-ORCH-1: shapes that hide a runner selection from a line-by-line check.
    "flow-style job": 'jobs:\n  build: { uses: "other/repo/.github/workflows/build.yml@main" }\n',
    "job id at an unusual indent":
      "jobs:\n   build:\n      uses: other/repo/.github/workflows/build.yml@main\n",
    "job keys at an unusual indent":
      "jobs:\n  build:\n      uses: other/repo/.github/workflows/build.yml@main\n",
    "escaped key": 'jobs:\n  build:\n    "runs\\x2Don": self-hosted\n    steps: []\n',
    "indented document":
      '  jobs:\n    build: { uses: "other/repo/.github/workflows/build.yml@main" }\n',
    "flow-style jobs": 'jobs: { build: { uses: "other/repo/.github/workflows/build.yml@main" } }\n',
    "carriage return line breaks":
      "jobs:\r  build:\r    uses: other/repo/.github/workflows/build.yml@main\r",
    // The key allowlist refuses a later key on purpose, harmless or not, until
    // somebody reviews it and extends the list here.
    "job key not yet listed": "    runs-on: ubuntu-24.04\n    strategy:\n      fail-fast: false",
  };
  for (const [label, body] of Object.entries(refused)) {
    const workflow = /^ *jobs:/.test(body) ? body : job(body);
    assert.notDeepEqual(runnerViolations("rogue.yml", workflow), [], label);
  }
  // CO-23: a character that may end a line for the parser, but not for these
  // checks, can hide a selection inside what reads here as a comment.
  for (const point of [0x85, 0x2028, 0x2029]) {
    const hidden = `# note${String.fromCodePoint(point)}    runs-on: self-hosted`;
    const code = `U+${point.toString(16).toUpperCase().padStart(4, "0")}`;
    assert.deepEqual(
      runnerViolations("rogue.yml", job(`    runs-on: ubuntu-24.04\n    ${hidden}`)),
      [`rogue.yml:4: refused character ${code}`],
      code,
    );
  }
  // The pinned workflow may hold one job only: a second one is not covered by the pin.
  const second = `${job("    runs-on: macos-15")}  second:\n    runs-on: self-hosted\n`;
  assert.notDeepEqual(runnerViolations(PINNED_RUNNER_WORKFLOW, second), []);
  for (const image of ["ubuntu-24.04", "ubuntu-latest", "macos-15", "windows-2025"]) {
    assert.deepEqual(runnerViolations("ci.yml", job(`    runs-on: ${image}`)), [], image);
  }
  // X4-ORCH-1: after these listed keys a flow mapping or a flow list is accepted.
  const flowValues = {
    "job env": job("    runs-on: ubuntu-24.04\n    env: { A: b }"),
    "top-level permissions": `permissions: { contents: read }\n${job("    runs-on: ubuntu-24.04")}`,
    "top-level on": `on: { push: { branches: [main] } }\n${job("    runs-on: ubuntu-24.04")}`,
    "job steps": 'jobs:\n  build:\n    runs-on: ubuntu-24.04\n    steps: [{ run: "true" }]\n',
  };
  for (const [label, workflow] of Object.entries(flowValues))
    assert.deepEqual(runnerViolations("ci.yml", workflow), [], label);
  // A comment that mentions a runner is not a selection.
  assert.deepEqual(
    runnerViolations("ci.yml", `# runs-on: self-hosted\n${job("    runs-on: ubuntu-24.04")}`),
    [],
  );
});

test("J-05c: the macOS portability target runs a real pack", () => {
  const recipe = execFileSync("make", ["-n", "test-macos-portability"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.match(recipe, /tests\/integration\/pack-sources\.test\.mjs/);
});

// Guards for CI/Makefile gates that must be able to fail, suites that must be
// wired, and documentation statements that must match the code.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// A workflow parser may end a line at a character these checks do not split on
// (YAML 1.1 lists U+0085, U+2028 and U+2029), so no test reads a workflow that
// holds one, or any control character but tab, line feed and CR with LF.
const UNUSUAL_CHARACTER = /(?!\t|\n|\r\n)[\p{Cc}\u2028\u2029]/u;

function assertUsualCharacters(name, content) {
  const found = UNUSUAL_CHARACTER.exec(content);
  if (!found) return;
  const line = content.slice(0, found.index).split("\n").length;
  const code = found[0].codePointAt(0).toString(16).toUpperCase().padStart(4, "0");
  assert.fail(`${name}:${line}: refused character U+${code}`);
}

async function read(name) {
  const content = await readFile(path.join(ROOT, name), "utf8");
  if (name.startsWith(".github")) assertUsualCharacters(name, content);
  return content;
}

// An outer `make test` exports MAKEFLAGS and friends; a nested make must not
// inherit them. Git variables from hooks must not redirect temp repositories.
const cleanEnv = (extra = {}) => {
  const env = { ...process.env, ...extra };
  for (const name of Object.keys(env))
    if (/^(MAKE|MFLAGS|GIT_)/.test(name) && !(name in extra)) delete env[name];
  return env;
};

const dryRun = (target) =>
  execFileSync("make", ["-n", target], { cwd: ROOT, env: cleanEnv(), encoding: "utf8" });

// Minimal reader for the two-space job layout these workflows use.
function jobBlock(workflow, job) {
  const lines = workflow.split("\n");
  const start = lines.indexOf(`  ${job}:`);
  if (start === -1) return null;
  let end = start + 1;
  while (end < lines.length && !/^ {2}[a-zA-Z]/.test(lines[end])) end += 1;
  return lines.slice(start, end).join("\n");
}

function stepRun(workflow, stepName) {
  const lines = workflow.split("\n");
  const start = lines.findIndex((line) => line.trim() === `- name: ${stepName}`);
  if (start === -1) return null;
  const indent = lines[start].indexOf("-");
  for (let i = start + 1; i < lines.length; i += 1) {
    if (lines[i].trim() && lines[i].search(/\S/) <= indent) break;
    const match = /^(\s*)run:\s*(.*)$/.exec(lines[i]);
    if (!match) continue;
    if (match[2] !== "|") return match[2];
    const body = [];
    for (let j = i + 1; j < lines.length; j += 1) {
      if (lines[j].trim() && lines[j].search(/\S/) <= match[1].length) break;
      body.push(lines[j].slice(match[1].length + 2));
    }
    return body.join("\n");
  }
  return null;
}

async function withTempDir(run) {
  const dir = await mkdtemp(path.join(tmpdir(), "ci-gates-"));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function stubNode(dir, packBody) {
  const bin = path.join(dir, "bin");
  await mkdir(bin);
  const file = path.join(bin, "node");
  await writeFile(
    file,
    `#!/bin/sh\ncase "$1" in\n  scripts/pack-bootstrap.mjs)\n${packBody}\n    ;;\n  *) exit 0 ;;\nesac\n`,
  );
  await chmod(file, 0o755);
  return bin;
}

const runDeterministic = (packBody) =>
  withTempDir(async (dir) => {
    const bin = await stubNode(dir, packBody);
    return spawnSync("make", ["test-deterministic"], {
      cwd: ROOT,
      env: cleanEnv({ PATH: `${bin}:${process.env.PATH}`, COUNTER: path.join(dir, "count") }),
      encoding: "utf8",
    });
  });

const SUMMARY = `    printf 'tarball: x\\nsha256: abc\\nbytes: 1\\nfiles: 1\\n'`;

test("J-02: test-deterministic passes for a stable packer", async () => {
  const result = await runDeterministic(SUMMARY);
  assert.equal(result.status, 0, result.stderr);
});

test("J-02: test-deterministic fails when the packer crashes", async () => {
  const result = await runDeterministic("    echo 'pack refused' >&2; exit 1");
  assert.notEqual(result.status, 0, "a crashing packer must fail the gate");
});

test("J-02: test-deterministic fails when the packer crashes after its summary", async () => {
  const result = await runDeterministic(`${SUMMARY}\n    exit 1`);
  assert.notEqual(result.status, 0);
});

test("J-02: test-deterministic fails when the packer prints no summary", async () => {
  const result = await runDeterministic("    exit 0");
  assert.notEqual(result.status, 0, "two empty summaries must not compare as deterministic");
});

test("J-02: test-deterministic fails when two packs differ", async () => {
  const result = await runDeterministic(
    `    echo x >>"$COUNTER"\n    printf 'sha256: %s\\nbytes: 1\\nfiles: 1\\n' "$(wc -l <"$COUNTER")"`,
  );
  assert.notEqual(result.status, 0);
});

test("CO-23: a workflow with an unusual line break or control character is refused", () => {
  for (const point of [0x85, 0x2028, 0x2029, 0x0d, 0x0c, 0x00]) {
    const code = `U+${point.toString(16).toUpperCase().padStart(4, "0")}`;
    const content = `on:\n  push:\n# note${String.fromCodePoint(point)}jobs:\n`;
    assert.throws(
      () => assertUsualCharacters("rogue.yml", content),
      { message: `rogue.yml:3: refused character ${code}` },
      code,
    );
  }
  assertUsualCharacters("ci.yml", "on:\r\n\tpush:\n");
});

test("J-05c: an informational macOS workflow runs the portability smoke subset", async () => {
  // Its own workflow: a macOS job GitHub cancels for lack of a hosted runner
  // fails the run it belongs to, even with continue-on-error.
  const ci = await read(".github/workflows/ci.yml");
  assert.equal(jobBlock(ci, "macos-portability"), null, "ci.yml must not hold the macOS job");
  assert.doesNotMatch(ci, /runs-on: macos-/);
  assert.doesNotMatch(jobBlock(ci, "required"), /macos/);
  const workflow = await read(".github/workflows/macos-portability.yml");
  assert.match(
    workflow,
    /^on:\n {2}push:\n(?: {4}#.*\n)* {4}branches-ignore:\n {6}- "wt\/\*\*"\n {2}pull_request:\n/m,
  );
  assert.match(workflow, /^permissions:\n {2}contents: read\n/m);
  const job = jobBlock(workflow, "macos-portability");
  assert.ok(job, "macos-portability.yml must define the macos-portability job");
  // GitHub-hosted unless the Mac is asked for. With the workflow unmodified,
  // pull requests and other people's pushes stay GitHub-hosted; the workflow
  // header says what the expression cannot stop, and what does.
  const header = workflow.slice(0, workflow.search(/^on:$/m)).replace(/\n# ?/g, " ");
  assert.doesNotMatch(header, /only ever runs/);
  for (const words of [
    /With this file unmodified/,
    /cannot stop a pull request[^.]*write access[^.]*adds a workflow/,
    /approval requirement[^.]*outside contributors/,
    /runner stopped or unregistered/,
  ])
    assert.match(header, words);
  assert.match(
    workflow,
    /^ {2}workflow_dispatch:\n {4}inputs:\n {6}runner:\n(?: {8}.*\n)*? {8}options: \[github, mac\]\n {8}default: github\n/m,
  );
  const runsOn = job.match(/^ {4}runs-on: (.*)$/m)?.[1];
  assert.equal(
    runsOn,
    "${{ github.event_name != 'pull_request' && github.actor == github.repository_owner && " +
      "(inputs.runner || vars.CI_RUNNER) == 'mac' && " +
      `fromJSON('["self-hosted","macOS","ARM64"]') || 'macos-15' }}`,
  );
  // On the Mac nothing may land in its owner's home directory.
  const isolate = job.match(
    /- name: Keep Corepack and the pnpm store inside the job[^]*?(?=\n {6}- name:)/,
  )?.[0];
  assert.ok(isolate, "the self-hosted isolation step must exist");
  assert.match(isolate, /if: runner\.environment == 'self-hosted'/);
  assert.match(isolate, /COREPACK_HOME=\$RUNNER_TEMP\/corepack/);
  assert.match(isolate, /npm_config_store_dir=\$RUNNER_TEMP\/pnpm-store/);
  assert.ok(
    job.indexOf("Keep Corepack and the pnpm store") < job.indexOf("run: corepack enable"),
    "isolation must come before Corepack runs",
  );
  assert.match(job, /permissions:\n\s+contents: read/);
  assert.match(job, /timeout-minutes: \d+/);
  assert.doesNotMatch(job, /continue-on-error/, "a failure must show on this workflow");
  assert.match(job, /run: make test-macos-portability\n/);
  assert.match(job, /run: make regen-check(\n|$)/);
  for (const use of job.match(/uses: \S+/g)) assert.match(use, /@[0-9a-f]{40}$/);
  const recipe = dryRun("test-macos-portability");
  for (const file of [
    "tests/durable-json-safety.test.mjs",
    "tests/artifact-resolver*.test.mjs",
    "tests/wt-session.test.mjs",
    "tests/wt-session-cleanup.test.mjs",
    "tests/temp-registry.test.mjs",
  ])
    assert.ok(recipe.includes(file), `smoke subset must run ${file}`);
});

test("CO-3: a self-hosted run masks the Mac's account, home paths and host names first", async () => {
  // The repository is public, so its job logs are too. A step printed before
  // the mask is printed unmasked, so the mask must be the first one.
  const job = jobBlock(await read(".github/workflows/macos-portability.yml"), "macos-portability");
  const steps = job
    .slice(job.indexOf("\n    steps:\n") + "\n    steps:\n".length)
    .split("\n")
    .filter((line) => line.trim() && !/^\s*#/.test(line))
    .join("\n");
  const first = steps.split(/\n(?= {6}- )/)[0];
  const name = /^ {6}- name: (Keep the Mac's account and home paths out of the log.*)$/m.exec(
    first,
  )?.[1];
  assert.ok(name, `the first step must be the mask step, found:\n${first}`);
  assert.match(first, /^ {8}if: runner\.environment == 'self-hosted'$/m);
  const body = stepRun(job, name);
  assert.ok(body, "the mask step must have a run body");
  assert.doesNotMatch(body, /set\s+-[a-z]*x|xtrace/, "tracing would print the values unmasked");
  await withTempDir(async (temp) => {
    const dir = await realpath(temp);
    // HOME is a symlink, so the given and the resolved path differ. The "%"
    // checks the escaping that the workflow command needs.
    const resolved = path.join(dir, "real%home");
    const home = path.join(dir, "link-home");
    await mkdir(resolved);
    await symlink(resolved, home);
    const bin = path.join(dir, "bin");
    await mkdir(bin);
    for (const [command, script] of [
      ["id", `case "$1" in -un) echo stub-account ;; -F) echo "Stub Full Name" ;; esac`],
      ["hostname", `if [ "$1" = -s ]; then echo stub-host; else echo stub-host.invalid; fi`],
      ["scutil", `echo "Stub $2"`],
    ])
      await writeFile(path.join(bin, command), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    const result = spawnSync("bash", ["-e", "-c", body], {
      cwd: dir,
      env: cleanEnv({ HOME: home, PATH: `${bin}:${process.env.PATH}` }),
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(
      result.stdout.trimEnd().split("\n"),
      [
        home,
        resolved.replaceAll("%", "%25"),
        "stub-account",
        "Stub Full Name",
        "stub-host.invalid",
        "stub-host",
        "Stub ComputerName",
        "Stub LocalHostName",
      ].map((value) => `::add-mask::${value}`),
    );
  });
});

test("J-12b: make test runs both producer-validation suites", () => {
  const recipe = dryRun("test");
  assert.ok(recipe.includes("csm-review/test/producer-validation.test.mjs"));
  assert.ok(recipe.includes("csm-review-python/test/producer-validation.test.mjs"));
});

test("J-10: the provenance workflow builds the artifact it verifies", async () => {
  const workflow = await read(".github/workflows/release-provenance-check.yml");
  const build = stepRun(workflow, "Build the release artifact into the staging tree");
  assert.ok(build, "a step must create the artifact under .release-staging");
  assert.ok(
    workflow.indexOf("Verify clean checkout") < workflow.indexOf("Build the release artifact") &&
      workflow.indexOf("Build the release artifact") < workflow.indexOf("Verify artifact digest"),
  );
  await withTempDir(async (dir) => {
    const name = "jamiemills-csm-skills-bootstrap-0.1.0.tgz";
    const bin = await stubNode(
      dir,
      `    printf bytes >"$STUB_TARBALL"; printf 'tarball: %s\\n' "$STUB_TARBALL"`,
    );
    await writeFile(path.join(bin, "git"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const result = spawnSync("bash", ["-eo", "pipefail", "-c", build], {
      cwd: dir,
      env: cleanEnv({
        PATH: `${bin}:${process.env.PATH}`,
        STUB_TARBALL: path.join(dir, name),
        RUNNER_TEMP: dir,
      }),
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(await readdir(path.join(dir, ".release-staging")), [name]);
  });
  const runbook = await read("bootstrap/publication-runbook.md");
  assert.match(runbook, /\.release-staging\/jamiemills-csm-skills-bootstrap-0\.1\.0\.tgz/);
});

// Run the CI whitespace step exactly as written, inside a throwaway repository.
async function whitespaceGate(scenario) {
  const workflow = await read(".github/workflows/ci.yml");
  const run = stepRun(workflow, "Check patch whitespace");
  return withTempDir(async (dir) => {
    const git = (...args) =>
      execFileSync("git", args, { cwd: dir, env: cleanEnv(), encoding: "utf8" }).trim();
    const commit = async (file, content) => {
      await writeFile(path.join(dir, file), content);
      git("add", "--", file);
      git("commit", "-qm", file);
      return git("rev-parse", "HEAD");
    };
    git("init", "-q", "-b", "main");
    git("config", "user.name", "t");
    git("config", "user.email", "t@example.invalid");
    git("config", "commit.gpgsign", "false");
    await cp(path.join(ROOT, "Makefile"), path.join(dir, "Makefile"));
    await cp(path.join(ROOT, ".github"), path.join(dir, ".github"), { recursive: true });
    const env = await scenario({ git, commit });
    const result = spawnSync("bash", ["-eo", "pipefail", "-c", run], {
      cwd: dir,
      env: cleanEnv(env),
      encoding: "utf8",
    });
    return { status: result.status, output: `${result.stdout}${result.stderr}` };
  });
}

const DIRTY = "x = 1   \n";
const CLEAN = "x = 1\n";
const ZERO = "0".repeat(40);

test("J-15: a pushed range with a whitespace error fails", async () => {
  const result = await whitespaceGate(async ({ commit }) => {
    const before = await commit("base", CLEAN);
    await commit("bad", DIRTY);
    await commit("tip", CLEAN);
    return { CSM_WS_EVENT: "push", CSM_WS_BEFORE: before };
  });
  assert.notEqual(result.status, 0, result.output);
  assert.match(result.output, /bad:1: trailing whitespace/);
});

test("J-15: pre-existing whitespace history does not fail a clean push", async () => {
  const result = await whitespaceGate(async ({ commit }) => {
    const before = await commit("old-bad", DIRTY);
    await commit("tip", CLEAN);
    return { CSM_WS_EVENT: "push", CSM_WS_BEFORE: before };
  });
  assert.equal(result.status, 0, result.output);
});

test("J-15: a new branch is checked from its merge base with the default branch", async () => {
  const result = await whitespaceGate(async ({ git, commit }) => {
    const base = await commit("old-bad", DIRTY);
    git("update-ref", "refs/remotes/origin/main", base);
    git("checkout", "-qb", "topic");
    await commit("bad", DIRTY);
    await commit("tip", CLEAN);
    return { CSM_WS_EVENT: "push", CSM_WS_BEFORE: ZERO, CSM_WS_DEFAULT_BRANCH: "main" };
  });
  assert.notEqual(result.status, 0, result.output);
  assert.match(result.output, /bad:1:/);
  assert.doesNotMatch(result.output, /old-bad/);
});

test("J-15: an unknown before-commit still checks the tip commit", async () => {
  const result = await whitespaceGate(async ({ commit }) => {
    await commit("base", CLEAN);
    await commit("bad", DIRTY);
    return { CSM_WS_EVENT: "push", CSM_WS_BEFORE: "1".repeat(40) };
  });
  assert.notEqual(result.status, 0, result.output);
});

test("J-15: a pull request merge ref is checked against its base parent only", async () => {
  for (const [content, expected] of [
    [DIRTY, false],
    [CLEAN, true],
  ]) {
    const result = await whitespaceGate(async ({ git, commit }) => {
      await commit("base", CLEAN);
      git("checkout", "-qb", "topic");
      await commit("topic", content);
      git("checkout", "-q", "main");
      await commit("main-bad", DIRTY);
      git("merge", "-q", "--no-ff", "-m", "merge", "topic");
      return { CSM_WS_EVENT: "pull_request" };
    });
    assert.equal(result.status === 0, expected, result.output);
  }
});

test("J-15: the gates job fetches the history the range check needs", async () => {
  const job = jobBlock(await read(".github/workflows/ci.yml"), "gates");
  assert.match(job, /fetch-depth: 0/);
});

test("L-05a: every frozen install ignores a parent pnpm workspace", async () => {
  const recipe = dryRun("install");
  const sources = [recipe];
  for (const name of await readdir(path.join(ROOT, ".github", "workflows")))
    sources.push(await read(path.join(".github", "workflows", name)));
  const installs = sources.join("\n").match(/pnpm install --[^\n&|]*/g);
  assert.ok(installs.length >= 3);
  for (const command of installs) assert.match(command, /--ignore-workspace/, command);
});

test("J-16: the publishing defect list records D1 and D2 as fixed", async () => {
  const doc = await read("PUBLISHING-DEFECTS.md");
  for (const id of ["D1", "D2"]) {
    const section = new RegExp(`^## ${id} [\\s\\S]*?(?=^## )`, "m").exec(doc)?.[0];
    assert.match(section ?? "", /\*\*Status: fixed\.\*\*/, `${id} must be marked fixed`);
  }
  assert.match(doc, /- \[x\] D1 /);
  // The status is only true while the source stays fixed.
  assert.match(await read("csm-plan/SKILL.md"), /^description: "/m);
});

test("A-17: docs do not claim an orchestrator evaluator, receipt or loop guard", async () => {
  const model = await read("docs/enforcement-model.md");
  const agents = await read("AGENTS.md");
  assert.doesNotMatch(model, /node\/run-boundary evaluator at each phase\/node boundary/);
  assert.doesNotMatch(model, /at every node\/run boundary the orchestrator evaluates/);
  assert.doesNotMatch(agents, /csm-review, and csm-orchestrate each enforce completion/);
  assert.match(model, /csm-orchestrate has no per-cycle independent evaluator/);
  assert.match(agents, /csm-orchestrate has no per-cycle evaluator/);
  const spike = await read("docs/enforcement-evaluator-spike.md");
  assert.doesNotMatch(spike, /csm-orchestrate\s+over\s+its\s+cursor\s+and\s+per-node\s+receipts/);
  assert.match(spike, /csm-orchestrate\s+has\s+no\s+per-cycle\s+loop\s+guard/);
  assert.doesNotMatch(model, /each carries its own guard\/receipt tests/);
  // Ground truth for the corrected text: the only call site is the failure path.
  const orchestrator = await read("csm-orchestrate/lib/index.mjs");
  assert.equal(orchestrator.match(/evaluateRunRemainder\(/g).length, 1);
  const skill = (await read("csm-orchestrate/SKILL.md")).replace(/\s+/g, " ");
  assert.doesNotMatch(skill, /At every node\/run boundary/i);
  assert.doesNotMatch(skill, /resumes from an explicit pointer/);
  assert.match(skill, /nothing reads the pointer/i);
  const flatModel = model.replace(/\s+/g, " ");
  assert.doesNotMatch(flatModel, /final status comes from the later gates/);
  assert.match(flatModel, /final review is skipped/);
  // Ground truth: a superseded failure returns before the final review.
  assert.match(
    orchestrator,
    /if \(supersededFailure\) \{[\s\S]{0,200}?return emitTerminalReceipt\(/,
  );
});

test("D-13b: docs describe owned-path commits and do not offer a hook bypass", async () => {
  for (const name of ["AGENTS.md", "README.md", "docs/worktree-hygiene.md"]) {
    const doc = await read(name);
    assert.doesNotMatch(doc, /(expects|requires) a fully staged tree/, name);
    assert.doesNotMatch(doc, /bypass(?:ing)? with\s+`?(?:git commit )?--no-verify/, name);
    assert.match(doc, /git commit --only -- <(?:owned )?paths>/, name);
  }
  // FU-105: the checks above also pass on the text from before the owned-path
  // form was allowed, so pin the statement that only the current text makes.
  for (const name of ["AGENTS.md", "docs/worktree-hygiene.md"]) {
    const doc = (await read(name)).replace(/\s+/g, " ");
    assert.match(doc, /unstaged guard allows this form/, name);
  }
});

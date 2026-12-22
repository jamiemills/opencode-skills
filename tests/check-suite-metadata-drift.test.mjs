import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { checkMetadataDrift, checkPayloadDrift } from "../scripts/check-suite.mjs";

const REPO = fileURLToPath(new URL("..", import.meta.url));

// A metadata-mapped source (payload/lib/**) that changes without re-running
// pack-bootstrap must surface as drift. This is the T006 blind spot: only
// scripts/regen.mjs verifyPayloadParity previously caught it.
test("a metadata-mapped source change is reported as payload drift", () => {
  const root = mkdtempSync(join(tmpdir(), "csm-metadata-drift-"));
  const srcRel = join("lib", "consumer-adapters");
  const destRel = join("bootstrap", "package", "payload", "lib", "consumer-adapters");
  mkdirSync(join(root, srcRel), { recursive: true });
  mkdirSync(join(root, destRel), { recursive: true });
  writeFileSync(join(root, srcRel, "index.mjs"), "export const a = 1;\n");
  writeFileSync(join(root, destRel, "index.mjs"), "export const a = 1;\n");

  const freshDiffs = checkMetadataDrift(root).filter((issue) => issue.startsWith("DIFF"));
  assert.deepEqual(freshDiffs, [], "no drift when the payload matches the source");

  writeFileSync(join(root, srcRel, "index.mjs"), "export const a = 2;\n");
  const staleDiffs = checkMetadataDrift(root).filter((issue) => issue.startsWith("DIFF"));
  assert.ok(
    staleDiffs.some((issue) => issue.includes("payload/lib/consumer-adapters/index.mjs")),
    `expected a DIFF for the changed metadata source, got: ${JSON.stringify(staleDiffs)}`,
  );
});

test("a missing metadata payload file is reported", () => {
  const root = mkdtempSync(join(tmpdir(), "csm-metadata-missing-"));
  const srcRel = join("lib", "consumer-adapters");
  mkdirSync(join(root, srcRel), { recursive: true });
  writeFileSync(join(root, srcRel, "index.mjs"), "export const a = 1;\n");
  const missing = checkMetadataDrift(root).filter((issue) =>
    issue.startsWith("MISSING-IN-PAYLOAD"),
  );
  assert.ok(
    missing.some((issue) => issue.includes("payload/lib/consumer-adapters/index.mjs")),
    `expected a MISSING-IN-PAYLOAD, got: ${JSON.stringify(missing)}`,
  );
});

// ---------------------------------------------------------------------------
// L-08c: the drift gate must see the same source set as the packer (git's
// tracked files), not whatever a filesystem walk finds.

// One skills-mapped and one metadata-mapped source dir, packed and in step.
const SOURCE_DIRS = [
  { src: "csm-upload/lib", dest: "payload/skills/csm-upload/lib" },
  { src: "lib/publication", dest: "payload/lib/publication" },
];

function driftFixture(t, { withGit }) {
  const root = mkdtempSync(join(tmpdir(), "csm-source-set-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (rel, content) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), content);
  };
  for (const { src, dest } of SOURCE_DIRS) {
    put(`${src}/index.mjs`, "export const a = 1;\n");
    put(`bootstrap/package/${dest}/index.mjs`, "export const a = 1;\n");
  }
  put(".gitignore", ".env\n");
  if (withGit) {
    git(root, ["init", "-q"]);
    git(root, ["add", "-A"]);
  }
  // Only the two fixture dirs: the fixture deliberately packs nothing else.
  const issues = () =>
    checkPayloadDrift(root).filter((issue) =>
      SOURCE_DIRS.some(({ src, dest }) => issue.includes(src) || issue.includes(dest)),
    );
  return { root, put, issues };
}

test("L-08c: a git-ignored file in a mapped source dir is not payload drift", (t) => {
  const { put, issues } = driftFixture(t, { withGit: true });
  assert.deepEqual(issues(), []);
  for (const { src } of SOURCE_DIRS) put(`${src}/.env`, "PLACEHOLDER=1\n");
  assert.deepEqual(issues(), []);
});

test("L-08c: a git-ignored file already copied into the payload is still drift", (t) => {
  const { put, issues } = driftFixture(t, { withGit: true });
  for (const { src, dest } of SOURCE_DIRS) {
    put(`${src}/.env`, "PLACEHOLDER=1\n");
    put(`bootstrap/package/${dest}/.env`, "PLACEHOLDER=1\n");
  }
  const found = issues();
  assert.equal(found.length, 2, JSON.stringify(found));
  assert.ok(
    found.every((issue) => issue.startsWith("UNEXPECTED")),
    JSON.stringify(found),
  );
});

test("L-08c: a symlink in a mapped source dir is reported, with or without git", (t) => {
  for (const withGit of [true, false]) {
    const { root, issues } = driftFixture(t, { withGit });
    for (const { src } of SOURCE_DIRS) symlinkSync("index.mjs", join(root, src, "linked.mjs"));
    if (withGit) git(root, ["add", "-A"]);
    assert.deepEqual(
      issues().toSorted(),
      SOURCE_DIRS.map(({ src }) => `SYMLINK-SOURCE ${src}/linked.mjs`).toSorted(),
      `withGit=${withGit}`,
    );
  }
});

test("L-08c: an untracked, unignored file in a mapped source dir still fails", (t) => {
  const { put, issues } = driftFixture(t, { withGit: true });
  for (const { src } of SOURCE_DIRS) put(`${src}/new.mjs`, "export const b = 1;\n");
  assert.deepEqual(
    issues().toSorted(),
    SOURCE_DIRS.map(
      ({ src }) => `UNTRACKED-SOURCE ${src}/new.mjs (git add it, then repack)`,
    ).toSorted(),
  );
});

// Single-file mappings: a supporting file, a SKILL.md, and both metadata files.
const SINGLE_SOURCES = [
  "csm-scan/scripts/scan.mjs",
  "csm-scan/SKILL.md",
  "lib/progress-tracker.mjs",
  "LICENSE",
];

function singleSourceFixture(t) {
  const root = mkdtempSync(join(tmpdir(), "csm-single-source-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const rel of SINGLE_SOURCES) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), "x\n");
  }
  mkdirSync(join(root, "bootstrap", "package", "payload", "skills"), { recursive: true });
  writeFileSync(join(root, "bootstrap", "skill-manifest.json"), '{"skills":["csm-scan"]}\n');
  git(root, ["init", "-q"]);
  git(root, ["add", "-A"]);
  const issues = () =>
    [...checkPayloadDrift(root), ...checkMetadataDrift(root)].filter(
      (issue) =>
        /^(UNTRACKED|SYMLINK)-SOURCE /.test(issue) &&
        SINGLE_SOURCES.some((rel) => issue.split(" ")[1] === rel),
    );
  return { root, issues };
}

const untracked = (rel) => `UNTRACKED-SOURCE ${rel} (git add it, then repack)`;

test("L-08c: an untracked single-file source is reported, ignored or not", (t) => {
  const { root, issues } = singleSourceFixture(t);
  assert.deepEqual(issues(), []);
  git(root, ["rm", "-q", "--cached", ...SINGLE_SOURCES]);
  const expected = SINGLE_SOURCES.map(untracked).toSorted();
  assert.deepEqual([...new Set(issues())].toSorted(), expected);
  // The packer refuses an ignored single-file source too: it is not tracked.
  writeFileSync(join(root, ".gitignore"), `${SINGLE_SOURCES.join("\n")}\n`);
  assert.deepEqual([...new Set(issues())].toSorted(), expected);
});

test("L-08c: a symlinked single-file source is reported", (t) => {
  const { root, issues } = singleSourceFixture(t);
  for (const rel of SINGLE_SOURCES) {
    rmSync(join(root, rel));
    symlinkSync("elsewhere", join(root, rel));
  }
  git(root, ["add", "-A"]);
  assert.deepEqual(
    [...new Set(issues())].toSorted(),
    SINGLE_SOURCES.map((rel) => `SYMLINK-SOURCE ${rel}`).toSorted(),
  );
});

// ---------------------------------------------------------------------------
// Gate fail-open regressions: one git copy of the tracked tree, several planted
// defects, one gate run. Assertions name specific FAIL lines, so they do not
// depend on the rest of the copy being clean.

let planted = null;
let output = "";

function git(cwd, args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout;
}

function plant(rel, content) {
  mkdirSync(dirname(join(planted, rel)), { recursive: true });
  writeFileSync(join(planted, rel), content);
}

function failLines(pattern) {
  return output.split("\n").filter((line) => line.startsWith("FAIL:") && line.includes(pattern));
}

const BAD_SIGNAL_PLAN = JSON.stringify({
  schema: "csm-plan/2",
  status: "ready",
  control: { status: "ready" },
  tasks: [
    { taskId: "T001", acceptanceSignal: "Run `if then` and expect exit 0." },
    { taskId: "T002", acceptanceSignal: "gh run view <run-id> reports success." },
    { taskId: "T003", acceptanceSignal: "node --test tests/x.test.mjs exits 0 (all pass)." },
  ],
});

let docName = "";

before(() => {
  planted = mkdtempSync(join(tmpdir(), "csm-gate-regressions-"));
  const tracked = git(REPO, ["ls-files", "-z"]).split("\0").filter(Boolean);
  for (const rel of tracked) {
    mkdirSync(dirname(join(planted, rel)), { recursive: true });
    cpSync(join(REPO, rel), join(planted, rel));
  }
  // D-06: non-ASCII names (git C-quotes them without -z); one is created NFD.
  plant(".agents/plans/café-csm.md", "garbage, not a plan\n");
  plant(".agents/plans/nfd-cafe\u0301-csm.md", "garbage, not a plan\n");
  plant(".agents/reviews/café-review.md", "garbage, not a review\n");
  plant(".agents/approaches/café-approach.md", "garbage, not an approach\n");
  plant(".agents/research/café-research.md", "garbage, not research\n");
  plant("tests/café.test.mjs", "");
  // D-20c: a second artifact sharing an indexed basename.
  docName = tracked.find((f) => /^\.agents\/docs\/[^/]+\.md$/.test(f)).split("/")[2];
  plant(`.agents/docs/sub/${docName}`, "x\n");
  // E-20c: an open JSON plan with defective acceptance signals.
  plant(".agents/plans/zz-planted-csm.json", BAD_SIGNAL_PLAN);
  // J-12a: an unwired skill test, and tests covered by directory-run targets.
  plant("csm-review/test/zz-unwired.test.mjs", "");
  plant("csm-scan/test/zz-covered.test.mjs", "");
  plant("csm-ddd/test/zz-covered.test.mjs", "");
  plant("csm-autoresearch/test/zz-covered.test.mjs", "");
  plant("csm-browse/tests/unit/zz-covered.test.mjs", "");
  git(planted, ["init", "-q"]);
  git(planted, ["add", "-A"]);
  const run = spawnSync(
    process.execPath,
    [join(REPO, "scripts", "check-suite.mjs"), "--root", planted],
    {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  output = `${run.stdout}${run.stderr}`;
});

after(() => {
  if (planted !== null) rmSync(planted, { recursive: true, force: true });
});

test("D-06: tracked files with non-ASCII names are validated, indexed and wired", () => {
  for (const [kind, rel] of [
    ["plan", ".agents/plans/café-csm.md"],
    ["review", ".agents/reviews/café-review.md"],
    ["approach", ".agents/approaches/café-approach.md"],
    ["research", ".agents/research/café-research.md"],
  ]) {
    assert.ok(failLines(`${kind} corpus ${rel}`).length > 0, `${rel} was not validated`);
    assert.ok(failLines(`index: ${rel} has no bullet`).length > 0, `${rel} was not index-checked`);
  }
  assert.ok(failLines("orphan tests: tests/café.test.mjs").length > 0, "unwired test missed");
  assert.ok(
    output.split("\n").some((l) => l.startsWith("FAIL: plan corpus") && l.includes("nfd-caf")),
    "a decomposed (NFD) file name skipped the plan corpus",
  );
});

test("D-20c: one index bullet does not cover a second file with the same basename", () => {
  const lines = failLines(docName).filter((line) => line.includes("has no bullet line"));
  assert.equal(lines.length, 1, `expected one unindexed duplicate, got ${JSON.stringify(lines)}`);
});

test("E-20c: open JSON plans have their acceptance signals linted", () => {
  const lines = failLines(".agents/plans/zz-planted-csm.json task ");
  assert.ok(
    lines.some((l) => l.includes("T001") && l.includes("bash -n failed")),
    output,
  );
  assert.ok(lines.some((l) => l.includes("T002") && l.includes("placeholder token <run-id>")));
  assert.ok(!lines.some((l) => l.includes("T003")), "prose is not a bash syntax error");
  // The pinned legacy exemptions hold for the committed bytes only.
  assert.equal(failLines(".agents/plans/2026-09-13-skills-sh-publish-csm.json task").length, 0);
});

test("J-12a: skill test files must be wired; directory-run targets count as wiring", () => {
  assert.equal(failLines("orphan tests: csm-review/test/zz-unwired.test.mjs").length, 1, output);
  assert.deepEqual(
    failLines("zz-covered.test.mjs").filter((line) => line.startsWith("FAIL: orphan tests:")),
    [],
  );
});

test("D-20c: no committed codemod is stale", () => {
  const stale = git(REPO, ["ls-files", "-z", "--", "scripts/patch-*.mjs", "scripts/split-*.mjs"])
    .split("\0")
    .filter(Boolean)
    .filter((rel) => existsSync(join(REPO, rel)))
    .filter((rel) => spawnSync(process.execPath, [rel, "--check"], { cwd: REPO }).status !== 0);
  assert.deepEqual(stale, []);
});

import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { checkMetadataDrift } from "../scripts/check-suite.mjs";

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

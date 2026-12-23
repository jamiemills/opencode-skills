// What could not be seen is disclosed (F-09, F-11), a failed or partial scan
// is not "observed" (G1-03), and repository config does not reword git's
// output (G1-16).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { buildDataModel } from "../lib/scan/deep/data/model.mjs";
import { scan as scanGit } from "../lib/scan/deep/git.mjs";
import { scan as scanGovernance } from "../lib/scan/deep/governance/scanner.mjs";
import { scan as scanPractices } from "../lib/scan/deep/practices/scanner.mjs";
import { enrich } from "../lib/scan/enrich.mjs";
import { createReporter } from "../lib/scan/report/reporter.mjs";
import { commandBroker, defaultRunner } from "../lib/scan/shared/command.mjs";
import { validate } from "../lib/scan/validate.mjs";
import { git, reasons, SCRIPT, scanRepo, temp } from "./helpers/rr-g1-pipeline.mjs";

const FILES = Object.freeze({ "a.py": "x = 1\n" });

// A broker whose one named command times out.
const failing = (id) => ({
  execute: async (command, options) => {
    if (command === id) throw new Error("timed out");
    return commandBroker.execute(command, options);
  },
});

test("F-09 a damaged repository leaves git facts unverified and says why", async (t) => {
  const repo = temp(t, FILES);
  mkdirSync(join(repo, ".git"));
  const { dimensions, expectedClaimCoverage } = await scanRepo(t, repo);
  assert.equal(dimensions.git.confidence, "unverified");
  assert.equal(dimensions.git.findings.isGit, true);
  assert.equal(dimensions.git.findings.commitStyle, "unverified");
  for (const name of ["git", "practices", "governance"]) {
    assert.ok(reasons(dimensions[name]).includes("GIT_UNAVAILABLE"), name);
    assert.notEqual(dimensions[name].confidence, "observed", name);
  }
  assert.equal(expectedClaimCoverage.complete, 0);
});

test("F-09 a directory that is not a repository is reported as such", async (t) => {
  const { dimensions, expectedClaimCoverage } = await scanRepo(t, temp(t, FILES));
  assert.equal(dimensions.git.findings.isGit, false);
  assert.equal(dimensions.git.findings.overview, "No git repository detected");
  assert.deepEqual(reasons(dimensions.practices), []);
  assert.equal(expectedClaimCoverage.incomplete, 0);
});

test("F-09 one failing git query marks that fact, not an empty history", async (t) => {
  const repo = temp(t, FILES);
  git(repo, "init", "-q");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "feat: init");
  const { findings } = await scanGit(repo, {}, failing("git:log-oneline-200"));
  assert.equal(findings.commitStyle, "unverified");
  assert.equal(findings.searchSpace.complete, false);
  assert.deepEqual(reasons({ findings }), ["GIT_QUERY_FAILED"]);
  for (const scan of [scanPractices, scanGovernance]) {
    const result = await scan(repo, {}, failing("git:rev-parse-abbrev-head"));
    assert.ok(reasons(result).includes("GIT_UNAVAILABLE"));
    assert.equal(result.findings.searchSpace.complete, false);
  }
});

test("F-09 an unborn branch is not a git failure", async (t) => {
  const repo = temp(t, FILES);
  git(repo, "init", "-q");
  const { dimensions, expectedClaimCoverage } = await scanRepo(t, repo);
  assert.deepEqual(reasons(dimensions.git), []);
  assert.deepEqual(reasons(dimensions.practices), []);
  assert.equal(expectedClaimCoverage.incomplete, 0);
});

test(
  "F-11 an unreadable directory is disclosed in NORMS.json",
  { skip: process.getuid?.() === 0 },
  async (t) => {
    const repo = temp(t, { ...FILES, "sec/b.py": "y = 1\n" });
    chmodSync(join(repo, "sec"), 0);
    let scanned;
    try {
      scanned = await scanRepo(t, repo);
    } finally {
      chmodSync(join(repo, "sec"), 0o755);
    }
    const { dimensions, expectedClaimCoverage } = scanned;
    for (const name of ["structure", "api", "security"]) {
      assert.ok(reasons(dimensions[name]).includes("ENUMERATION_INCOMPLETE"), name);
      assert.equal(dimensions[name].findings.searchSpace.complete, false, name);
      assert.notEqual(dimensions[name].confidence, "observed", name);
    }
    assert.ok(expectedClaimCoverage.incomplete > 0);
  },
);

test("F-11 an unavailable git-tracked list is disclosed", async (t) => {
  const repo = temp(t, FILES);
  git(repo, "init", "-q");
  const commandRunner = {
    run: (executable, argv, options) =>
      argv[0] === "ls-files"
        ? Promise.resolve({ status: 128, stdout: "", stderr: "fatal: index file corrupt" })
        : defaultRunner.run(executable, argv, options),
  };
  const { dimensions, expectedClaimCoverage } = await scanRepo(t, repo, { commandRunner });
  assert.ok(reasons(dimensions.structure).includes("GIT_TRACKED_LIST_UNAVAILABLE"));
  assert.ok(expectedClaimCoverage.incomplete > 0);
});

function dataModel(space, reason) {
  return buildDataModel({
    records: [],
    edges: [],
    diagnostics: [{ path: "scan-failure", status: "unverified", reason, line: null }],
    searchSpace: {
      supported: true,
      readable: false,
      complete: false,
      capped: false,
      error: true,
      malformed: false,
      ambiguous: false,
      filesInspected: 0,
      fileLimit: 4096,
      bytesInspected: 0,
      byteLimit: 16 * 1024 * 1024,
      recordsInspected: 0,
      recordLimit: 20000,
      omittedCount: 0,
      ...space,
    },
  });
}

async function verdict(findings) {
  const result = await validate(
    await enrich([{ dimension: "data", signal: "high", findings }], {}),
  );
  return { ...result.findings[0], needsRetry: result.needsRetry };
}

test("G1-03 a scanner that failed and read nothing is unverified with coverage 0", async () => {
  const result = await verdict(dataModel({}, "SCANNER_FAILURE"));
  assert.equal(result.confidence, "unverified");
  assert.equal(result.coverage, 0);
  assert.deepEqual(result.needsRetry, ["data"]);
});

test("G1-03 a partial rejection is below observed and 100, with its reason", async () => {
  const result = await verdict(dataModel({ readable: true, error: false }, "INVALID_RECORD"));
  assert.equal(result.confidence, "incomplete");
  assert.equal(result.coverage, 99);
  assert.deepEqual(reasons(result), ["INVALID_RECORD"]);
});

for (const [key, value] of [
  ["color.ui", "always"],
  ["color.branch", "always"],
  ["color.diff", "always"],
  ["i18n.logOutputEncoding", "UTF-16"],
]) {
  test(`G1-16 repository-local ${key}=${value} does not change classification`, async (t) => {
    const repo = temp(t);
    git(repo, "init", "-q", "-b", "main");
    for (const message of ["feat: a", "fix: b", "docs: c"]) {
      git(repo, "commit", "-q", "--allow-empty", "-m", message);
    }
    git(repo, "branch", "feature/x");
    const plain = (await scanGit(repo, {})).findings;
    git(repo, "config", key, value);
    assert.deepEqual((await scanGit(repo, {})).findings, plain);
  });
}

test("FU-065 the console coverage line matches the written artifact", async (t) => {
  // A backslash name is left out of the evidence, which lowers coverage.
  const repo = temp(t, { ...FILES, "src/a\\b.py": "y = 1\n" });
  const lines = [];
  const reporter = createReporter({ out: { write: (line) => lines.push(line) } });
  const { dimensions } = await scanRepo(t, repo, { reporter });
  const printed = lines.filter((line) => line.includes("Detection coverage: "));
  assert.equal(printed.length, 1);
  const written = Object.fromEntries(
    Object.values(dimensions).map(({ dimension, coverage }) => [dimension, coverage]),
  );
  assert.ok(written.api < 100, "the omitted name lowers coverage");
  assert.deepEqual(JSON.parse(printed[0].slice(printed[0].indexOf("{"))), written);
});

test("FU-049 a path over 512 characters is disclosed, not a scanner failure", (t) => {
  const deep = Array(6).fill("d".repeat(100)).join("/");
  const repo = temp(t, {
    ...FILES,
    [`${deep}/x.py`]: "y = 1\n",
    [`${deep}/x.sql`]: "CREATE TABLE a (id int primary key);\n",
  });
  const out = join(temp(t), "NORMS.json");
  // Throws unless the scan exits 0.
  execFileSync(process.execPath, [SCRIPT, "--repos", repo, "--out", out], { stdio: "pipe" });
  const { dimensions } = JSON.parse(readFileSync(out, "utf8")).payload.repositories[0];
  for (const entry of dimensions) {
    assert.ok(!reasons(entry).includes("SCANNER_FAILURE"), entry.dimension);
  }
  for (const name of ["api", "data", "maintainability"]) {
    const entry = dimensions.find(({ dimension }) => dimension === name);
    assert.ok(reasons(entry).includes("UNREPRESENTABLE_PATH"), name);
    assert.equal(entry.coverage, 99, name);
  }
});

// X-L-6: a run of the enforcement acceptance suite leaves nothing behind.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = dirname(HERE);
const EVIDENCE_DIR = join(".agents", "evidence", "enforcement");
const TRACKED_EVIDENCE = join(ROOT, EVIDENCE_DIR, "acceptance.json");
const readTracked = () => (existsSync(TRACKED_EVIDENCE) ? readFileSync(TRACKED_EVIDENCE) : null);
function evidenceStatus() {
  const result = spawnSync(
    "git",
    ["--no-optional-locks", "status", "--porcelain", "--", EVIDENCE_DIR],
    { cwd: ROOT, encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}
// Taken before any run in this file: the suite skips a rewrite when nothing
// stable changed, so a snapshot taken after an earlier run would miss it.
const EVIDENCE_AT_LOAD = readTracked();
const STATUS_AT_LOAD = evidenceStatus();

function runOneAssertion(env, pattern = "A4-mid-run-v1-build") {
  // One quick assertion is enough: the suite's after() hook still runs.
  return spawnSync(
    process.execPath,
    ["--test", `--test-name-pattern=${pattern}`, join(HERE, "enforcement-acceptance.test.mjs")],
    { encoding: "utf8", env },
  );
}

test("X-L-6: acceptance writes evidence only where asked and leaves no temp file", (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "csm-acceptance-clean-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, TMPDIR: dir, CSM_TRACE_LOG: join(dir, "trace.jsonl") };
  delete env.NODE_TEST_CONTEXT;
  delete env.CSM_ACCEPTANCE_EVIDENCE_PATH;

  const plain = runOneAssertion(env);
  assert.equal(plain.status, 0, plain.stdout + plain.stderr);
  assert.deepEqual(
    readdirSync(dir).filter((name) => name.startsWith("csm-enforcement-acceptance-")),
    [],
  );

  const evidence = join(dir, "kept.json");
  const asked = runOneAssertion({ ...env, CSM_ACCEPTANCE_EVIDENCE_PATH: evidence });
  assert.equal(asked.status, 0, asked.stdout + asked.stderr);
  assert.ok(readdirSync(dir).includes("kept.json"));
});

test("X-L-2: the orchestrate assertion removes its review artifact directory", (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "csm-acceptance-clean-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, TMPDIR: dir, CSM_TRACE_LOG: join(dir, "trace.jsonl") };
  delete env.NODE_TEST_CONTEXT;
  delete env.CSM_ACCEPTANCE_EVIDENCE_PATH;

  const run = runOneAssertion(env, "A1-csm-orchestrate");
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /A1-csm-orchestrate/, "the assertion that makes the directory ran");
  assert.deepEqual(
    readdirSync(dir).filter((name) => name.startsWith("csm-")),
    [],
  );
});

// Keep this last: it also covers, and undoes, a rewrite by the runs above.
test("CO-17 (L-02): a plain acceptance run leaves the tracked evidence file unchanged", (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "csm-acceptance-clean-")));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    // A failing run must not leave the tracked file rewritten.
    if (EVIDENCE_AT_LOAD === null) rmSync(TRACKED_EVIDENCE, { force: true });
    else if (!readTracked()?.equals(EVIDENCE_AT_LOAD))
      writeFileSync(TRACKED_EVIDENCE, EVIDENCE_AT_LOAD);
  });
  const env = { ...process.env, TMPDIR: dir, CSM_TRACE_LOG: join(dir, "trace.jsonl") };
  delete env.NODE_TEST_CONTEXT;
  delete env.CSM_ACCEPTANCE_EVIDENCE_PATH;

  const run = runOneAssertion(env);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /A4-mid-run-v1-build/, "the selected assertion ran");
  assert.deepEqual(readTracked(), EVIDENCE_AT_LOAD);
  assert.equal(evidenceStatus(), STATUS_AT_LOAD);
});

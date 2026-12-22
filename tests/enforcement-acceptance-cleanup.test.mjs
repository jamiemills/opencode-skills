// X-L-6: a run of the enforcement acceptance suite leaves nothing behind.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const HERE = dirname(fileURLToPath(import.meta.url));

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

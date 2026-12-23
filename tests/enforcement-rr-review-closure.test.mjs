// Regression tests for the csm-review loop guard (review findings E-02a, E-10).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  canSaveVerified,
  createEvaluatorReceipt,
  findingIsClosed,
  loopGuardDecision,
} from "../csm-review/lib/loop-closure.mjs";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const VERIFIED = { format: "csm-verification-status/1", status: "VERIFIED", unresolved: [] };
const CLOSED = {
  format: "csm-review-closure/1",
  disposition: "remediated",
  status: "closed",
  action: "fix-001",
  evidence: "the targeted test fails without the fix",
};
const record = (closure, over = {}) => ({
  schema: "csm-review-findings/2",
  schemaRevision: 2,
  findings: [{ id: "F-001", severity: "critical", ...(closure ? { closure } : {}) }],
  verificationStatus: VERIFIED,
  ...over,
});

const refused = (value, label) => {
  assert.equal(loopGuardDecision(value).code, 2, label);
  assert.equal(canSaveVerified(value), false, label);
  assert.notEqual(createEvaluatorReceipt(value).verdict, "complete", label);
};

test("E-02a: the review loop guard still runs when invoked through a symlinked path", () => {
  const dir = mkdtempSync(join(tmpdir(), "csm-rr-review-link-"));
  try {
    symlinkSync(ROOT, join(dir, "repo"), "dir");
    const path = join(dir, "record.json");
    writeFileSync(path, JSON.stringify(record(undefined)));
    const result = spawnSync(
      process.execPath,
      [join(dir, "repo/csm-review/lib/loop-closure.mjs"), "--record", path],
      { encoding: "utf8", env: { ...process.env, CSM_TRACE_LOG: join(dir, "trace.jsonl") } },
    );
    assert.equal(result.status, 2, `stdout=${result.stdout} stderr=${result.stderr}`);
    assert.match(result.stderr, /work remains/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("E-10: a complete closure still passes", () => {
  assert.equal(loopGuardDecision(record(CLOSED)).code, 0);
  assert.equal(canSaveVerified(record(CLOSED)), true);
});

test("E-10: an incomplete or unknown closure does not close a finding", () => {
  refused(record({ status: "closed" }), "status only");
  refused(record({ ...CLOSED, disposition: "ignored" }), "unknown disposition");
  for (const key of ["format", "action", "evidence"])
    refused(record({ ...CLOSED, [key]: undefined }), `missing ${key}`);
  refused(record({ ...CLOSED, evidence: "  " }), "blank evidence");
  // An INCOMPLETE save still needs an explicit, recognised disposition.
  const incomplete = { ...VERIFIED, status: "INCOMPLETE" };
  assert.equal(
    loopGuardDecision(
      record({ ...CLOSED, disposition: "ignored" }, { verificationStatus: incomplete }),
    ).code,
    2,
  );
});

test("E-10: unknown or missing schema revisions fail closed", () => {
  refused(
    record(undefined, { schema: "csm-review-findings/3", schemaRevision: "3" }),
    "revision /3",
  );
  refused(record(undefined, { schema: undefined, schemaRevision: undefined }), "no schema");
  refused(record(CLOSED, { schemaRevision: 3 }), "mismatched schemaRevision");
  const noFindings = { schema: "csm-review-findings/2", status: "complete" };
  assert.equal(loopGuardDecision(noFindings).code, 2, "findings array missing");
  assert.equal(loopGuardDecision({ schema: "csm-review-findings/3", status: "complete" }).code, 2);
});

test("E-10: an unrecognised verification status is not reconciled", () => {
  const open = { ...CLOSED, disposition: "unresolved", status: "open" };
  refused(record(open, { verificationStatus: { status: "DONE" } }), "DONE");
  assert.equal(loopGuardDecision({ verificationStatus: {} }).code, 2);
});

test("E-10: a VERIFIED claim needs a known revision and a findings array", () => {
  const map = { "F-001": { severity: "critical" } };
  refused({ verificationStatus: VERIFIED }, "bare VERIFIED");
  refused({ findings: map, verificationStatus: VERIFIED }, "no schema, findings map");
  refused(
    { schema: "csm-doctrine-findings/2", findings: map, verificationStatus: VERIFIED },
    "unknown schema, findings map",
  );
  for (const schema of ["csm-review-findings/2", "csm-doctrine-findings/1"]) {
    refused({ schema, findings: map, verificationStatus: VERIFIED }, `${schema} findings map`);
    refused({ schema, verificationStatus: VERIFIED }, `${schema} no findings`);
  }
  const incomplete = { ...VERIFIED, status: "INCOMPLETE" };
  assert.equal(loopGuardDecision({ verificationStatus: incomplete }).code, 2, "no schema");
  assert.equal(
    loopGuardDecision({
      schema: "csm-doctrine-findings/1",
      findings: map,
      verificationStatus: incomplete,
    }).code,
    2,
    "findings not an array",
  );
});

test("E-10: VERIFIED needs verificationStatus.unresolved to be an empty array", () => {
  for (const [label, unresolved] of [
    ["object", { tests: "3 failing" }],
    ["number", 3],
    ["boolean", true],
    ["string", "x"],
    ["empty string", ""],
    ["null", null],
    ["absent", undefined],
    ["non-empty array", ["x"]],
  ])
    refused(record(CLOSED, { verificationStatus: { ...VERIFIED, unresolved } }), label);
});

test("E-10: the frozen /1 revision keeps its meaning", () => {
  const v1 = JSON.parse(
    readFileSync(join(ROOT, "tests/fixtures/review-json/review-valid.json"), "utf8"),
  );
  assert.equal(loopGuardDecision(v1).code, 0);
  assert.equal(canSaveVerified(v1), true);
});

test("FU-094: a finding that is not a plain object is unresolved, without a throw", () => {
  for (const revision of [1, 2]) {
    for (const findings of [[null], [1], ["F-001"], [[]]]) {
      const value = {
        schema: `csm-review-findings/${revision}`,
        findings,
        verificationStatus: VERIFIED,
      };
      const label = `/${revision} ${JSON.stringify(findings)}`;
      refused(value, label);
      assert.match(loopGuardDecision(value).message, /findings=malformed/, label);
      assert.equal(findingIsClosed(findings[0], false), false, label);
      // An honest INCOMPLETE save cannot reconcile an unreadable finding either.
      const incomplete = { ...value, verificationStatus: { ...VERIFIED, status: "INCOMPLETE" } };
      assert.equal(loopGuardDecision(incomplete).code, 2, label);
    }
  }
});

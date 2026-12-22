import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { appendLedgerRow, readLedger, recoverLedger } from "../csm-make-tests/lib/ledger.mjs";

const digest = `sha256:${"a".repeat(64)}`;
const head = (terminal = false) => ({
  schema: "csm-make-tests-ledger/1",
  ledger: {
    artifactId: "ledger-history",
    owner: "csm-make-tests",
    runId: "run-history",
    commitSha: "abcdef1",
    terminal,
  },
  sourcePlan: { planId: "plan-1", taskId: "T001", planDigest: digest },
  recordedAt: "2026-12-22T00:00:00Z",
});
const cursor = (state, terminal = false) => ({
  ...head(terminal),
  rowType: "cursor",
  cursor: { state, cycle: 0, lastEntryId: null, nextTransition: "next" },
});
const entry = (state, overrides = {}) => ({
  ...head(),
  rowType: "entry",
  entry: {
    entryId: "entry-001",
    artifact: "tests/a.test.mjs",
    kind: "golden",
    approval: { state },
    verification: "pending",
    evidence: [{ id: "ev-001", kind: "test", status: "verified", digest }],
    ...overrides,
  },
});

async function withLedger(run) {
  const root = await mkdtemp(join(tmpdir(), "csm-ledger-history-"));
  try {
    await run(join(root, "ledger.jsonl"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("a cursor state can be revisited and the ledger stays readable and appendable", () =>
  withLedger(async (path) => {
    for (const state of ["CAPTURE", "TRIAGE", "CAPTURE"])
      await appendLedgerRow(path, cursor(state));
    assert.equal((await readLedger(path)).length, 3);
    await appendLedgerRow(path, cursor("VERIFY"));
    assert.equal((await recoverLedger(path)).cursor.cursor.state, "VERIFY");
  }));

test("an entry can move from pending to approved", () =>
  withLedger(async (path) => {
    await appendLedgerRow(path, entry("pending"));
    await appendLedgerRow(path, entry("approved"));
    const rows = await readLedger(path);
    assert.deepEqual(
      rows.map((row) => row.entry.approval.state),
      ["pending", "approved"],
    );
  }));

test("an entry ID cannot be rebound, and the refused row is never written", () =>
  withLedger(async (path) => {
    await appendLedgerRow(path, entry("pending"));
    const before = await readFile(path, "utf8");
    for (const override of [{ artifact: "tests/other.test.mjs" }, { kind: "perf" }])
      await assert.rejects(() => appendLedgerRow(path, entry("approved", override)), {
        code: "ledger-collision",
      });
    assert.equal(await readFile(path, "utf8"), before);
    await writeFile(
      path,
      before + JSON.stringify(entry("approved", { artifact: "tests/other.test.mjs" })) + "\n",
    );
    await assert.rejects(() => readLedger(path), { code: "ledger-collision" });
  }));

test("a running ledger can be finalised, after which it is immutable", () =>
  withLedger(async (path) => {
    await appendLedgerRow(path, cursor("CAPTURE"));
    await appendLedgerRow(path, cursor("STOP", true));
    assert.equal((await recoverLedger(path)).status, "terminal");
    await assert.rejects(() => appendLedgerRow(path, cursor("CAPTURE")), {
      code: "terminal-immutable",
    });
    const text = await readFile(path, "utf8");
    await writeFile(path, text + JSON.stringify(cursor("CAPTURE")) + "\n");
    await assert.rejects(() => readLedger(path), { code: "terminal-immutable" });
  }));

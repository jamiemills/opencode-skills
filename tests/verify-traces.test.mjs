"use strict";

import assert from "node:assert/strict";
import {
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { runVerifyTracesCli, verifyTraces } from "../scripts/verify-traces.mjs";

function fixture(lines = []) {
  const dir = mkdtempSync(join(tmpdir(), "csm-verify-traces-"));
  const file = join(dir, "trace.jsonl");
  if (lines.length) writeFileSync(file, `${lines.join("\n")}\n`);
  return { dir, file };
}

const record = (over = {}) =>
  JSON.stringify({
    runId: "run-a",
    actor: "csm-orchestrate",
    action: "checkpoint",
    target: "t",
    justification: "j",
    outcome: "ok",
    ts: "2026-09-26T00:00:00.000Z",
    kind: "action",
    ...over,
  });

test("a matching runId is ok", () => {
  const { dir, file } = fixture([record(), record({ runId: "run-b" })]);
  try {
    const result = verifyTraces({ file, runId: "run-a" });
    assert.equal(result.ok, true);
    assert.equal(result.matched, 1);
    assert.equal(result.firstTs, "2026-09-26T00:00:00.000Z");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an absent log is not-ok and the verifier does not create it", () => {
  const { dir, file } = fixture();
  try {
    const result = verifyTraces({ file, runId: "run-a" });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "log-absent");
    assert.equal(existsSync(file), false, "verifier never creates the log");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a foreign runId is not-ok", () => {
  const { dir, file } = fixture([record({ runId: "run-b" })]);
  try {
    assert.equal(verifyTraces({ file, runId: "run-a" }).reason, "no-trace-for-run");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a malformed line is a hard not-ok, never silently skipped", () => {
  const { dir, file } = fixture([record(), "{ not json"]);
  try {
    assert.equal(verifyTraces({ file, runId: "run-a" }).reason, "malformed-record");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the gate's own failure audit cannot satisfy the invariant", () => {
  const { dir, file } = fixture([record({ action: "trace-verification-failed" })]);
  try {
    const result = verifyTraces({ file, runId: "run-a" });
    assert.equal(result.ok, false);
    assert.equal(result.matched, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the CLI honors --file and reports exit-mapped ok", async () => {
  const { dir, file } = fixture([record()]);
  try {
    const lines = [];
    const result = await runVerifyTracesCli({
      argv: ["--run-id", "run-a", "--file", file],
      write: (line) => lines.push(line),
    });
    assert.equal(result.ok, true);
    assert.match(lines[0], /ok/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--expect-at-least 2 fails with one matching record", () => {
  const { dir, file } = fixture([record()]);
  try {
    assert.equal(verifyTraces({ file, runId: "run-a", expectAtLeast: 2 }).ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// D-15: a mistyped flag must not silently widen the check to "any record".
test("the CLI rejects unknown flags, positionals and empty values", async () => {
  const { dir, file } = fixture([record()]);
  try {
    for (const extra of [
      ["--runid", "does-not-exist"],
      ["does-not-exist"],
      ["--run-id=does-not-exist"],
      ["--run-id", ""],
      ["--expect-at-least", ""],
      ["--run-id", "run-a", "--run-id", "run-b"],
    ]) {
      await assert.rejects(
        () => runVerifyTracesCli({ argv: ["--file", file, ...extra], write: () => {} }),
        TypeError,
        extra.join(" "),
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a record lacking the trace schema fields is not a trace", () => {
  const { dir, file } = fixture([
    '{"runId":"z"}',
    record({ runId: "z", ts: "yesterday" }),
    record({ runId: "z", outcome: "" }),
  ]);
  try {
    const result = verifyTraces({ file, runId: "z" });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "no-trace-for-run");
    assert.equal(result.incomplete, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// D-16: nothing rotates the shared log, so size alone must never fail a run.
test("a log past 64 MiB is still verified", () => {
  const { dir, file } = fixture();
  try {
    const bulk = `${record({ runId: "other", justification: "é".repeat(512 * 1024) })}\n`;
    const fd = openSync(file, "w");
    for (let index = 0; index < 65; index += 1) writeSync(fd, bulk);
    writeSync(fd, `${record({ runId: "wanted" })}\n`);
    closeSync(fd);
    assert.ok(statSync(file).size > 64 * 1024 * 1024);
    const result = verifyTraces({ file, runId: "wanted" });
    assert.equal(result.ok, true, result.reason);
    assert.equal(result.matched, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an over-long line is malformed without being buffered whole", () => {
  const { dir, file } = fixture([record(), "x".repeat(17 * 1024 * 1024), record()]);
  try {
    const result = verifyTraces({ file, runId: "run-a" });
    assert.equal(result.reason, "malformed-record");
    assert.equal(result.malformed, 1);
    assert.equal(result.matched, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an unflagged malformed line and a trailing fragment still fail", () => {
  const { dir, file } = fixture([record(), '{"torn', record()]);
  try {
    assert.equal(verifyTraces({ file, runId: "run-a" }).reason, "malformed-record");
    writeFileSync(file, `${record()}\n{"torn`);
    assert.equal(verifyTraces({ file, runId: "run-a" }).reason, "malformed-record");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// G104 X-D-2: a symlinked path must not turn the gate into a silent success.
test("the CLI behaves the same through a symlinked checkout", () => {
  const dir = mkdtempSync(join(tmpdir(), "csm-verify-link-"));
  try {
    const link = join(dir, "link");
    symlinkSync(fileURLToPath(new URL("..", import.meta.url)), link);
    const args = ["--file", join(dir, "absent.jsonl"), "--run-id", "nope"];
    const run = spawnSync(process.execPath, [join(link, "scripts", "verify-traces.mjs"), ...args], {
      encoding: "utf8",
    });
    assert.equal(run.status, 2, run.stderr);
    assert.match(run.stdout, /verify-traces: /);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Regression tests for maintainability quadratic markers (G2-19a) and
// duplicate detection over repetitive files (G2-26).

import assert from "node:assert/strict";
import { test } from "node:test";

import { findDuplicateGroups } from "../lib/scan/deep/maintainability/duplicates.mjs";
import {
  detectDeadCodeConfigSignals,
  detectDeadCodeSourceSignals,
} from "../lib/scan/deep/maintainability/model.mjs";
import { tokenize } from "../lib/scan/deep/maintainability/tokenizer.mjs";

const elapsed = (run) => {
  const started = performance.now();
  run();
  return performance.now() - started;
};

test("G2-19a: dead-code markers stay linear on blank lines and open attributes", () => {
  // Unfixed: tens of seconds. Fixed: a few milliseconds.
  const blank = `${"\n".repeat(120_000)}x=1\n`;
  const open = "#[\n".repeat(60_000);
  const spent = elapsed(() => {
    detectDeadCodeSourceSignals({ path: "a.py", dialect: "python", text: blank });
    detectDeadCodeSourceSignals({ path: "a.rs", dialect: "rust", text: blank });
    detectDeadCodeSourceSignals({ path: "b.rs", dialect: "rust", text: open });
    detectDeadCodeConfigSignals({ path: "setup.cfg", text: blank });
  });
  assert.ok(spent < 5000, `took ${spent}ms`);
});

test("G2-19a: indented and multi-line markers are still counted", () => {
  const rust =
    "\n\n    #[allow(dead_code)]\r\n#![allow(\n    dead_code,\n)]\n  #[allow(unused_imports)]\n";
  assert.deepEqual(detectDeadCodeSourceSignals({ path: "a.rs", dialect: "rust", text: rust }), [
    { kind: "allow_dead_code", path: "a.rs", count: 2 },
    { kind: "unused_import", path: "a.rs", count: 1 },
  ]);
  const python = "\n\n  from a import b  # noqa: F401\nimport c #noqa\n";
  assert.deepEqual(detectDeadCodeSourceSignals({ path: "a.py", dialect: "python", text: python }), [
    { kind: "unused_import", path: "a.py", count: 2 },
  ]);
  assert.deepEqual(
    detectDeadCodeConfigSignals({ path: "setup.cfg", text: "\n  [tool.vulture]  \r\n" }),
    [{ kind: "vulture_config", path: "setup.cfg", count: 1 }],
  );
});

test("G2-26: two identical repetitive files are reported as duplicates", () => {
  const { tokens } = tokenize("x = 1\n".repeat(5000), "python");
  const result = findDuplicateGroups([
    { path: "a.py", tokens },
    { path: "b.py", tokens },
  ]);
  assert.equal(result.capped.occurrences, true, "the sampling stays disclosed");
  assert.deepEqual(
    result.groups.map((group) => group.spans),
    [
      [
        { path: "a.py", startLine: 1, endLine: 5000, tokenCount: 15000 },
        { path: "b.py", startLine: 1, endLine: 5000, tokenCount: 15000 },
      ],
    ],
  );
});

test("G2-19a: a long rust attribute is not cut off", () => {
  const lints = Array.from({ length: 200 }, (_, i) => `    clippy::some_long_lint_name_${i},\n`);
  const text = `#![allow(\n${lints.join("")}    dead_code,\n    unused_imports,\n${lints.join("")})]\n`;
  assert.deepEqual(detectDeadCodeSourceSignals({ path: "a.rs", dialect: "rust", text }), [
    { kind: "allow_dead_code", path: "a.rs", count: 1 },
    { kind: "unused_import", path: "a.rs", count: 1 },
  ]);
});

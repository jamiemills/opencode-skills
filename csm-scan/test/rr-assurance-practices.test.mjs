// Regression tests for negative practice values (G2-25).

import assert from "node:assert/strict";
import { test } from "node:test";

import { scan } from "../lib/scan/deep/practices/scanner.mjs";
import { withFixture } from "./harness.mjs";

const NO_GIT = { execute: async () => ({ ok: false, stdout: "" }) };

for (const [label, path, text, kind, raw] of [
  ["gate value", "quality/gates.conf", "MIN_COVERAGE=-1\n", "gate-value:mincoverage", "-1"],
  ["line-length", "ruff.toml", "line-length = -1\n", "line-length", "-1"],
  ["huge line-length", "ruff.toml", "line-length = 100000000\n", "line-length", "100000000"],
]) {
  test(`G2-25: an out-of-range ${label} does not fail the dimension`, async () => {
    await withFixture("rr-practices", { [path]: text, Makefile: "a:\n" }, async (root) => {
      const { findings } = await scan(root, {}, NO_GIT);
      const entry = findings.entries.find((e) => e.matchedKey.includes(`:${kind}:`));
      assert.ok(entry, `${kind} entry is retained`);
      assert.equal(entry.count === undefined || entry.count < 100000000, true);
      if (raw === "-1") assert.deepEqual([...entry.kinds], [raw]);
      assert.ok(findings.entries.some((e) => e.path === "Makefile"));
    });
  });
}

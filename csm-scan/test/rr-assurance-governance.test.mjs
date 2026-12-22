// Regression tests for CODEOWNERS handling (G2-24).

import assert from "node:assert/strict";
import { test } from "node:test";

import { parseCodeowners } from "../lib/scan/deep/governance/codeowners.mjs";
import { scan } from "../lib/scan/deep/governance/scanner.mjs";
import { withFixture } from "./harness.mjs";

const NO_GIT = { execute: async () => ({ ok: false, stdout: "" }) };

test("G2-24: underscore team slugs and trailing comments are accepted", () => {
  const parsed = parseCodeowners(
    "* @org/core\n*.js @org/web # frontend team\n/db/ @org/data_team\na\\#b @org/x\n",
    "CODEOWNERS",
  );
  assert.deepEqual(
    parsed.rules.map((r) => [r.pattern, [...r.owners]]),
    [
      ["*", ["@org/core"]],
      ["*.js", ["@org/web"]],
      ["db/", ["@org/data_team"]],
      ["a\\#b", ["@org/x"]],
    ],
  );
  assert.deepEqual(parsed.diagnostics, []);
});

for (const [label, files, winner, shadowed] of [
  [
    ".github wins",
    {
      ".github/CODEOWNERS": "* @a\n",
      CODEOWNERS: "* @b\n*.js @c\n",
      "docs/CODEOWNERS": "* @d\n",
    },
    ".github/CODEOWNERS",
    ["CODEOWNERS", "docs/CODEOWNERS"],
  ],
  [
    "root beats docs",
    { CODEOWNERS: "* @b\n", "docs/CODEOWNERS": "* @d\n*.js @e\n" },
    "CODEOWNERS",
    ["docs/CODEOWNERS"],
  ],
]) {
  test(`G2-24: only the first CODEOWNERS location is used (${label})`, async () => {
    await withFixture("rr-owners", files, async (root) => {
      const { findings } = await scan(root, {}, NO_GIT);
      assert.equal(findings.ownership.files, 1);
      assert.equal(findings.ownership.patterns, 1);
      assert.equal(findings.ownership.assigneeCount, 1);
      assert.deepEqual(
        findings.entries.filter((e) => e.category === "ownership").map((e) => e.path),
        [winner],
      );
      assert.deepEqual(
        findings.diagnostics.filter((d) => d.reason === "SHADOWED").map((d) => d.path),
        shadowed,
      );
    });
  });
}

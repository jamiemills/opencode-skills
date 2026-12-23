// G2-22 (tsconfig JSONC, CI job ids, env names, README sections), G2-19b
// (quadratic gate-id regex) and G2-23 (case-insensitive duplicate docs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { runScanner, withFixture } from "./harness.mjs";

const deep = (name) => fileURLToPath(new URL(`../lib/scan/deep/${name}.mjs`, import.meta.url));
const TS = { files: ["tsconfig.json", "a.ts"], ecosystems: { all: ["typescript"] } };

test("G2-22: tsconfig.json with comments and trailing commas is parsed", async () => {
  const tsconfig = `{
  // strictness
  "compilerOptions": {
    "strict": true, /* block */
    "paths": { "@/*": ["src/*"], },
    "baseUrl": "http://not-a-comment",
  },
}
`;
  await withFixture("rr-ops-ts", { "tsconfig.json": tsconfig, "a.ts": "1\n" }, async (dir) => {
    const r = await runScanner(deep("config"), dir, TS);
    assert.equal(r.findings.typescript.strict, true);
    assert.deepEqual(r.findings.typescript.paths, { "@/*": ["src/*"] });
    assert.equal(r.findings.typescript.baseUrl, "http://not-a-comment");
  });
});

test("G2-22: CI job ids come from the jobs block only", async () => {
  const workflow =
    "name: x\non:\n  push:\n  pull_request:\nconcurrency:\n  group:\njobs:\n    build:\n        runs-on: x\n";
  await withFixture("rr-ops-jobs", { ".github/workflows/ci.yml": workflow }, async (dir) => {
    const r = await runScanner(deep("config"), dir);
    assert.deepEqual(r.findings.ci.jobs, ["build"]);
  });
});

test("G2-22: .env.example names containing digits are counted", async () => {
  const env = "AWS_S3_BUCKET=\nOAUTH2_ID=\nAPP_NAME=\n";
  await withFixture("rr-ops-env", { ".env.example": env }, async (dir) => {
    const r = await runScanner(deep("config"), dir);
    assert.deepEqual(r.findings.envVars[0].vars, ["AWS_S3_BUCKET", "OAUTH2_ID", "APP_NAME"]);
  });
});

test("G2-22: README sections skip fenced code and include setext headings", async () => {
  const readme = `---
title: front matter
---

Title
=====

Usage
-----

\`\`\`sh
# comment one
# comment two
\`\`\`

~~~~
## also code
~~~~

## Third

- item
---

| a |
---
`;
  await withFixture("rr-ops-readme", { "README.md": readme }, async (dir) => {
    const r = await runScanner(deep("documentation"), dir, { files: ["README.md"] });
    assert.equal(r.findings.readme.sections, 3);
  });
});

test("G2-19b: a long undotted token does not stall the reference-doc scan", async () => {
  const big = `${"x\n".repeat(120)}${"a".repeat(200_000)}\n`;
  await withFixture("rr-ops-redos", { "BIG.md": big }, async (dir) => {
    const started = performance.now();
    await runScanner(deep("documentation"), dir, { files: ["BIG.md"] });
    const elapsed = performance.now() - started;
    // Quadratic matching needs well over 10s here; linear needs milliseconds.
    assert.ok(elapsed < 5000, `took ${Math.round(elapsed)}ms`);
  });
});

test("G2-19b: stable gate IDs are still recognised", async () => {
  const doc = `${"x\n".repeat(120)}qg.lint.run sec.scan, 2build.unit-test.\n`;
  await withFixture("rr-ops-ids", { "QUALITY_GATES.md": doc }, async (dir) => {
    const r = await runScanner(deep("documentation"), dir, { files: ["QUALITY_GATES.md"] });
    assert.deepEqual(r.findings.referenceDocs.docs[0].markers, ["stable gate IDs"]);
  });
});

test("G2-23: one reference doc is listed once, under its on-disk name", async () => {
  const doc = "# gates\n".repeat(120);
  for (const name of ["QUALITY_GATES.md", "quality_gates.md"]) {
    await withFixture("rr-ops-case", { [name]: doc }, async (dir) => {
      const r = await runScanner(deep("documentation"), dir, { files: [name] });
      assert.deepEqual(
        r.findings.referenceDocs.docs.map((d) => d.path),
        [name],
      );
    });
  }
});

test("FU-062 a named Business Source License is not reported as permissive", async () => {
  for (const [text, expected] of [
    ["Apache License 2.0 applies to clients. Server: Business Source License.", "BUSL-1.1"],
    ["Some files under Apache 2.0; others BUSL-1.1 (BSL 1.1).", "BUSL-1.1"],
    ["MIT License\n\nPermission is hereby granted, free of charge", "MIT"],
    ["Apache License\nVersion 2.0, January 2004", "Apache-2.0"],
  ]) {
    await withFixture("rr-ops-busl", { LICENSE: text }, async (dir) => {
      const r = await runScanner(deep("documentation"), dir, { files: ["LICENSE"] });
      assert.equal(r.findings.license.name, expected, text);
    });
  }
});

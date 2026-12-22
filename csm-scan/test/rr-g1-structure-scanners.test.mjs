// Structure-scanner gaps: C4 ids, path aliases, repository-wide totals,
// blank-line runs, Rustdoc attribution and licence classification.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { runScanner, withFixture } from "./harness.mjs";
import { redactArtifactValue } from "../lib/scan/shared/privacy.mjs";

const deep = (name) => fileURLToPath(new URL(`../lib/scan/deep/${name}.mjs`, import.meta.url));

const scanFixture = (scanner, files, overview = {}) =>
  withFixture("rr-g1-structure", files, async (dir) => {
    const result = await runScanner(deep(scanner), dir, {
      files: Object.keys(files),
      ...overview,
    });
    return result.findings;
  });

const JWT = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiJwbGFudGVkIn0", "c2lnbmF0dXJldmFsdWU"].join(".");

test("F-02 C4 ids carry no email or token remnant and stay unique", async () => {
  const names = [
    "src/jane.doe@corp.example.js",
    "src/john.roe@corp.example.js",
    `src/${JWT}.js`,
    "src/plain.js",
  ];
  const files = { "package.json": '{"name":"x","main":"index.js"}', "index.js": "1\n" };
  for (const name of names) files[name] = "export function f() {}\n";
  const run = async () => scanFixture("architecture", files);
  const findings = await run();
  const published = redactArtifactValue(findings);
  for (const key of ["c4Component", "c4Code", "c4Container"]) {
    assert.doesNotMatch(published[key], /jane|john|roe|corp|eyJ|planted/i, key);
  }
  const ids = [...findings.c4Component.matchAll(/Component\(([^,]+),/g)].map((m) => m[1]);
  assert.equal(ids.length, 4);
  assert.equal(new Set(ids).size, ids.length, `ids collide: ${ids}`);
  for (const id of ids) assert.match(id, /^[A-Za-z0-9_-]+$/);
  assert.equal((await run()).c4Component, findings.c4Component);
});

test("X-G1-7 a .js specifier through a path alias resolves to the .ts source", async () => {
  const findings = await scanFixture("architecture", {
    "package.json": "{}",
    "tsconfig.json": '{"compilerOptions":{"baseUrl":".","paths":{"@/*":["src/*"]}}}',
    "src/a.ts": "import q from '@/util.js';\n",
    "src/util.ts": "export default 1;\n",
  });
  assert.deepEqual(findings.importGraph.graph["src/a.ts"], ["src/util.ts"]);
});

test("G1-17 import style, TypeScript annotations and comment density cover every file", async () => {
  const files = { "package.json": '{"name":"x"}' };
  for (let i = 0; i < 100; i += 1) {
    files[`src/m${String(i).padStart(3, "0")}.ts`] =
      i < 60
        ? `export interface I${i} {}\nimport a from 'a';\n`
        : `export type T${i} = string;\nconst r = require('r');\n// c\n`;
  }
  const overview = {
    languages: ["TypeScript"],
    ecosystems: { primary: "typescript", all: ["typescript"] },
  };
  const findings = await scanFixture("conventions", files, overview);
  assert.equal(findings.importStyle.type, "Mixed (ESM + CJS)");
  assert.equal(findings.importStyle.esmCount, 60);
  assert.equal(findings.importStyle.cjsCount, 40);
  assert.equal(findings.tsAnnotations.interfaceCount, 60);
  assert.equal(findings.tsAnnotations.typeCount, 40);
  assert.match(findings.commentDensity, /\(40 comment lines /);
  const docs = await scanFixture("documentation", files, overview);
  assert.equal(docs.commentRatio.commentLines, 40);
});

const singleEcosystem = (ecosystem, language) => ({
  languages: [language],
  ecosystems: { primary: ecosystem, all: [ecosystem] },
});

test("X-G1-5 blank-line runs are linear in conventions and the Rust import scan", async () => {
  // CR alone also starts a line under the `m` flag.
  const runs = ["\n".repeat(80_000), "\r".repeat(80_000)];
  const cases = [
    ["conventions", "src/a.ts", singleEcosystem("typescript", "TypeScript")],
    ["conventions", "src/a.py", singleEcosystem("python", "Python")],
    ["architecture", "src/lib.rs", singleEcosystem("rust", "Rust")],
  ];
  for (const [scanner, file, shape, run] of cases.flatMap((c) => runs.map((r) => [...c, r]))) {
    const source = file.endsWith(".py") ? `def f():${run}pass\n` : `a${run}b\n`;
    const files = { [file]: source };
    if (file.endsWith(".rs")) files["Cargo.toml"] = '[package]\nname = "x"\n';
    const start = performance.now();
    await scanFixture(scanner, files, shape);
    const ms = performance.now() - start;
    assert.ok(ms < 4000, `${scanner} ${file}: ${Math.round(ms)} ms`);
  }
});

test("W19/rustdoc-stray-bracket a trailing // ] comment is not an attribute end", async () => {
  const coverage = async (...source) => {
    const findings = await scanFixture(
      "conventions",
      { "src/lib.rs": `${source.join("\n")}\n` },
      { languages: ["Rust"], ecosystems: { primary: "rust", all: ["rust"] } },
    );
    return findings.docstrings.coverage.Rust;
  };
  const stray = await coverage(
    "/// documented",
    "pub struct A; // ]",
    "pub struct B;",
    "/// documented",
    "pub struct C;",
  );
  assert.match(stray, /\(2\/3 items/);
  // A real multi-line attribute still ends at its bracket, comments and all.
  const derive = await coverage(
    "/// documented",
    "#[derive(",
    "    Debug, // [",
    ')] // see "]"',
    "pub struct C;",
  );
  assert.match(derive, /\(1\/1 items/);
});

test("X-G2a-5 a Business Source License is not reported as its change licence", async () => {
  const parameters =
    "Parameters\n\nChange Date: 2030-01-01\nChange License: Apache License, Version 2.0\n";
  for (const text of [
    `Business Source License 1.1\n\n${parameters}`,
    `${parameters}\nBusiness Source License 1.1\n`,
  ]) {
    const findings = await scanFixture("documentation", { LICENSE: text });
    assert.equal(findings.license.name, "BUSL-1.1");
  }
  const apache = await scanFixture("documentation", {
    LICENSE: "Apache License\nVersion 2.0, January 2004\n",
  });
  assert.equal(apache.license.name, "Apache-2.0");
});

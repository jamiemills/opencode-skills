// Regression tests for the assurance dimension (G2-05..G2-08, G2-18).

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  extractAssuranceArtifact,
  classifyAssurancePath,
} from "../lib/scan/deep/assurance/parsers.mjs";
import { scan, scanAssurance } from "../lib/scan/deep/assurance/scanner.mjs";
import { assertFindingsPrivacy } from "../lib/scan/pipeline/run.mjs";
import { withFixture } from "./harness.mjs";

const json = (value) => JSON.stringify(value);
const pinsOf = (records) =>
  records
    .filter((r) => r.category === "pin")
    .map((r) => `${r.details.package}@${r.details.version}`);
const sourcesOf = (records) => records.filter((r) => r.category === "source").map((r) => r.details);
const textExtract = (path, text) =>
  extractAssuranceArtifact({ path, text, value: null, format: "text" });
const jsonExtract = (path, value) =>
  extractAssuranceArtifact({ path, text: "", value, format: "json" });
const npmLock = (prefix, count) =>
  json({
    lockfileVersion: 3,
    packages: Object.fromEntries(
      Array.from({ length: count }, (_, i) => [
        `node_modules/${prefix}-${i}`,
        { version: "1.0.0" },
      ]),
    ),
  });
const gate = (model) =>
  assertFindingsPrivacy({
    repos: [{ deep: [{ dimension: "assurance", findings: model }] }],
    global: {},
  });

test("G2-05: scoped npm package names are recorded, not treated as owner identities", async () => {
  const files = {
    "package.json": json({ dependencies: { "@types/node": "20.1.0", lodash: "4.17.21" } }),
    "yarn.lock": '"@babel/core@^7.0.0":\n  version "7.24.0"\n',
  };
  await withFixture("rr-scoped", files, async (root) => {
    const result = await scanAssurance({ root, files: Object.keys(files) });
    assert.deepEqual(
      result.artifacts.map((a) => a.status),
      ["parsed", "parsed"],
    );
    assert.deepEqual(pinsOf(result.model.pin).toSorted(), [
      "%40babel/core@7.24.0",
      "%40types/node@20.1.0",
      "lodash@4.17.21",
    ]);
    // The downstream pipeline privacy gate accepts the model unchanged.
    gate(result.model);
  });
});

test("G2-05: an email in a dependency name is still withheld", async () => {
  const files = { "package.json": json({ dependencies: { "a@example.test": "1.0.0" } }) };
  await withFixture("rr-email", files, async (root) => {
    const result = await scanAssurance({ root, files: Object.keys(files) });
    assert.equal(result.artifacts[0].status, "unverified");
    assert.equal(result.model.pin.length, 0);
  });
});

test("G2-06: the privacy budget applies per record, not to the accumulated total", async () => {
  const files = {};
  for (let i = 0; i < 8; i++) files[`s${i}/package-lock.json`] = npmLock(`p${i}`, 400);
  await withFixture("rr-locks", files, async (root) => {
    const result = await scanAssurance({ root, files: Object.keys(files) });
    assert.deepEqual(
      result.artifacts.filter((a) => a.status !== "parsed"),
      [],
    );
    assert.equal(result.model.lock.length, 8);
    assert.equal(result.model.diagnostics.filter((d) => d.reason === "PRIVACY").length, 0);
    // 3200 pins exceed the 2048 cap, which is disclosed.
    assert.equal(result.model.summary.pins, 2048);
    assert.equal(result.model.summary.capped.pins, true);
  });
});

test("G2-06: a large scan() result still passes the pipeline privacy gate", async () => {
  const files = { "package-lock.json": npmLock("p", 2000) };
  await withFixture("rr-gate", files, async (root) => {
    const { findings } = await scan(root, { files: Object.keys(files) });
    gate(findings);
    assert.equal(findings.summary.capped.pins, true);
    assert.equal(findings.cappedTotal, true);
    assert.equal(findings.lock.length, 1);
    assert.ok(findings.summary.pins > 1000);
  });
});

const sbom = (count) =>
  json({
    bomFormat: "CycloneDX",
    specVersion: "1.6",
    components: Array.from({ length: count }, (_, i) => ({
      type: "library",
      name: `p${i}`,
      version: "1.0.0",
      purl: `pkg:npm/p${i}@1.0.0`,
      licenses: [{ license: { id: "MIT" } }],
    })),
  });

for (const count of [600, 2500]) {
  test(`G2-06: a ${count}-component SBOM is projected`, async () => {
    await withFixture("rr-sbom", { "bom.json": sbom(count) }, async (root) => {
      const result = await scanAssurance({ root, files: ["bom.json"] });
      assert.deepEqual(result.model.diagnostics, []);
      assert.equal(result.model.sbom[0].details.projection.componentCount, count);
      assert.equal(result.model.sbom[0].details.projection.packageCoordinates.length, count);
      gate(result.model);
    });
  });
}

test("G2-06: an over-bound SBOM is disclosed as capped, not malformed", async () => {
  await withFixture("rr-sbom-cap", { "bom.json": sbom(5000) }, async (root) => {
    const result = await scanAssurance({ root, files: ["bom.json"] });
    assert.deepEqual(result.model.diagnostics, [
      { path: "bom.json", status: "capped", reason: "CAP" },
    ]);
    assert.equal(result.model.sbom[0].details.projection.componentCount, 5000);
  });
});

test("G2-06: a rejected SBOM is not reported as parsed", async () => {
  const files = {
    "bom.json": json({ bomFormat: "CycloneDX", components: [{ name: "alice@example.test" }] }),
  };
  await withFixture("rr-sbom-bad", files, async (root) => {
    const result = await scanAssurance({ root, files: ["bom.json"] });
    assert.equal(result.artifacts[0].status, "malformed");
    assert.equal(result.model.sbom.length, 0);
  });
});

test("G2-07: more artifacts than the cap are capped and disclosed, not fatal", async () => {
  const files = {};
  for (let i = 0; i < 257; i++) {
    files[`p${String(i).padStart(3, "0")}/package.json`] = json({ name: "x" });
  }
  await withFixture("rr-many", files, async (root) => {
    const { model, artifacts, searchSpace } = await scanAssurance({
      root,
      files: Object.keys(files),
    });
    assert.equal(model.manifest.length, 256);
    assert.equal(artifacts.filter((a) => a.status === "capped").length, 1);
    assert.deepEqual(model.diagnostics, [
      { path: "p256/package.json", status: "capped", reason: "CAP" },
    ]);
    assert.equal(searchSpace.capped, true);
    assert.equal(searchSpace.complete, false);
    assert.equal(searchSpace.omittedCount, 1);
    assert.equal(model.summary.capped.files, true);
  });
});

test("G2-07: presence-only artifacts over the cap are also disclosed", async () => {
  const files = Array.from({ length: 300 }, (_, i) => `p${i}/LICENSE`);
  await withFixture("rr-presence", { LICENSE: "x" }, async (root) => {
    const { model, searchSpace } = await scanAssurance({ root, files });
    assert.equal(searchSpace.capped, true);
    assert.equal(searchSpace.omittedCount, 44);
    assert.equal(model.summary.capped.files, true);
  });
});

test("G2-08: unquoted yarn.lock headers own their versions", () => {
  const { records } = textExtract(
    "yarn.lock",
    [
      "# yarn lockfile v1",
      "",
      '"@babel/core@^7.0.0":',
      '  version "7.24.0"',
      "",
      "lodash@^4.17.21:",
      '  version "4.17.21"',
      "  dependencies:",
      '    version "^9.9.9"',
      "",
      "express@^4.18.0, express@^4.0.0:",
      '  version "4.18.2"',
      "",
    ].join("\n"),
  );
  assert.deepEqual(pinsOf(records), ["%40babel/core@7.24.0", "lodash@4.17.21", "express@4.18.2"]);
});

test("G2-08: Yarn Berry lockfiles yield pins", () => {
  const { records, diagnostics } = textExtract(
    "yarn.lock",
    [
      "__metadata:",
      "  version: 8",
      "",
      '"app@workspace:.":',
      "  version: 0.0.0-use.local",
      "",
      '"lodash@npm:^4.17.20, lodash@npm:^4.17.21":',
      "  version: 4.17.21",
      '  resolution: "lodash@npm:4.17.21"',
      "",
      '"alias-name@npm:string-width@^4.2.0":',
      "  version: 4.2.3",
      "",
    ].join("\n"),
  );
  assert.deepEqual(pinsOf(records), ["lodash@4.17.21", "string-width@4.2.3"]);
  assert.deepEqual(diagnostics, []);
});

test("G2-08: an unrecognised yarn.lock entry is disclosed and attributes nothing", () => {
  const { records, diagnostics } = textExtract(
    "yarn.lock",
    'lodash@^4:\n  version "4.0.0"\n\nnot a header\n  version "9.9.9"\n',
  );
  assert.deepEqual(pinsOf(records), ["lodash@4.0.0"]);
  assert.deepEqual(diagnostics, [
    { path: "yarn.lock", status: "unsupported", reason: "UNRECOGNIZED_ENTRY" },
  ]);
});

test("G2-18: npm lock keeps package scope", () => {
  const { records } = jsonExtract("package-lock.json", {
    lockfileVersion: 3,
    packages: {
      "": { version: "1.0.0" },
      "node_modules/@types/node": { version: "20.1.0" },
      "node_modules/a/node_modules/@babel/core": { version: "7.0.0" },
    },
  });
  assert.deepEqual(pinsOf(records), ["%40types/node@20.1.0", "%40babel/core@7.0.0"]);
});

test("G2-18: lockfileVersion 1 yields pins", () => {
  const { records } = jsonExtract("package-lock.json", {
    lockfileVersion: 1,
    dependencies: {
      lodash: {
        version: "4.17.21",
        resolved: "https://registry.npmjs.org/lodash/-/lodash-4.17.21.tgz",
        dependencies: { "@s/nested": { version: "1.0.0" } },
      },
      fork: { version: "git+https://github.com/o/fork.git#abc" },
    },
  });
  assert.deepEqual(pinsOf(records).toSorted(), ["%40s/nested@1.0.0", "lodash@4.17.21"]);
  assert.deepEqual(
    sourcesOf(records)
      .map((s) => `${s.kind}:${s.host}`)
      .toSorted(),
    ["git:github.com", "registry:registry.npmjs.org"],
  );
});

test("G2-18: an unknown npm lock layout is disclosed", () => {
  const { diagnostics } = jsonExtract("package-lock.json", { lockfileVersion: 99 });
  assert.deepEqual(diagnostics, [
    { path: "package-lock.json", status: "unsupported", reason: "UNKNOWN_SCHEMA" },
  ]);
});

test("G2-18: requirements extras, = form index options and wildcards", () => {
  const { records } = textExtract(
    "requirements.txt",
    "--index-url=https://pypi.corp.example/simple\nrequests[security]==2.31.0\nflask==2.*\n",
  );
  assert.deepEqual(pinsOf(records), ["requests@2.31.0"]);
  assert.deepEqual(sourcesOf(records), [
    { host: "pypi.corp.example", kind: "index", label: "index" },
  ]);
  const py = textExtract(
    "pyproject.toml",
    '[project]\ndependencies = ["requests[security]==2.31.0", "flask==2.*"]\n',
  );
  assert.deepEqual(pinsOf(py.records), ["requests@2.31.0"]);
});

test("G2-18: Cargo sources are labelled by what they are", () => {
  const lock = ["registry+https://github.com/rust-lang/crates.io-index"]
    .concat("sparse+https://index.crates.io/", "git+https://github.com/o/x#abc")
    .concat("registry+https://crates.corp.example/index")
    .map((source, i) => `[[package]]\nname = "x${i}"\nversion = "1.0.0"\nsource = "${source}"\n`)
    .join("\n");
  const { records } = textExtract("Cargo.lock", lock);
  assert.deepEqual(
    sourcesOf(records).map((s) => `${s.kind}:${s.host}:${s.label}`),
    [
      "registry:github.com:crates.io",
      "registry:index.crates.io:crates.io",
      "git:github.com:git",
      "registry:crates.corp.example:registry",
    ],
  );
});

test("G2-18: source files and prose are not licence files", () => {
  for (const path of [
    "src/license.js",
    "license_check.py",
    "app/notice-banner.tsx",
    "docs/copyright.md",
    "src/licence-manager.go",
    "LICENSE.PY",
    "src/NOTICE.TS",
  ]) {
    assert.equal(classifyAssurancePath(path), null, path);
  }
  for (const path of [
    "LICENSE",
    "LICENSE.md",
    "license.txt",
    "LICENSE-MIT",
    "LICENSE-Apache-2.0",
    "LICENSE_1_0.txt",
    "COPYING.LESSER",
    "NOTICE",
    "COPYRIGHT.md",
    "UNLICENSE",
    "LICENCE.rst",
    "LICENSE-binary",
    "NOTICE-binary",
    "LICENSE.en.md",
    "LICENSE-dual",
    "LICENSE-dual.md",
    "LICENSE.OpenSSL",
    "LICENSE-docs",
    "LICENSE_font.txt",
    "Notice.txt",
    "notice.txt",
    "Copyright.txt",
    "copyright",
    "notice.md",
    "debian/copyright",
    "vendor/x/Notice.txt",
  ]) {
    assert.equal(classifyAssurancePath(path)?.kind, "license", path);
  }
});

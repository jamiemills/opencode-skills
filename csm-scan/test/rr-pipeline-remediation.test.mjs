// Regression tests for the repo-review findings on the csm-scan pipeline
// (F-02, F-05, F-06, F-08, F-12, F-13, F-14, F-15, F-16, F-20).
//
// Every secret-shaped string is assembled at runtime from fragments.

import "./helpers/rr-g1-isolate-config.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { createNormsArtifact, validateNormsArtifact } from "../lib/scan/norms.mjs";
import { assertFindingsPrivacy, runExpandedPipeline } from "../lib/scan/pipeline/run.mjs";
import { DIMENSION_REGISTRY } from "../lib/scan/registry/dimensions.mjs";
import { assertArtifactRedacted, redactArtifactValue } from "../lib/scan/shared/privacy.mjs";

const execFileAsync = promisify(execFile);
const SKILL = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(SKILL, "scripts", "scan.mjs");

const GH_TOKEN = ["gh", "p_"].join("") + "a1B2".repeat(9);
const AWS_KEY = ["AK", "IA"].join("") + "ABCD".repeat(4);
const PASSWORD_A = ["s3cret", "pw"].join("");
const PASSWORD_B = ["hunter2", "pass"].join("");
const MAIL = ["jane.doe", "corp.example"].join("@");

// Canonical (symlink-free) temp root so the tests do not depend on how the
// platform links its temp directory.
function temp(t, files = {}) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "csm-scan-rr-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  return dir;
}

async function scan(t, repos, options = {}) {
  const out = join(temp(t), "NORMS.json");
  const result = await runExpandedPipeline({ repos, out, ...options });
  return { ...result, text: readFileSync(out, "utf8") };
}

function findingsFor(repos) {
  return {
    generated: "2026-01-01",
    repos: repos.map(({ name, findings = {} }) => ({
      overview: { name, path: `repo/${name}` },
      deep: DIMENSION_REGISTRY.map(({ id }, index) => ({
        dimension: id,
        signal: "low",
        confidence: "observed",
        coverage: 0,
        findings: index === 0 ? findings : {},
      })),
    })),
  };
}

test("F-02: planted secrets, URL passwords and emails never reach NORMS.json", async (t) => {
  const repo = temp(t, {
    "package.json": JSON.stringify({
      name: "rr-secrets",
      dependencies: {
        express: `git+https://alice:${PASSWORD_A}@github.com/a/express.git`,
        "left-pad": `https://x-access-token:${GH_TOKEN}@github.com/a/b.tgz`,
        "@scope/pkg": "^1.2.3",
      },
      scripts: { test: `TOKEN=${GH_TOKEN} node --test` },
    }),
    "src/a.js": `import x from "https://bob:${PASSWORD_B}@host.example/x.js";\n`,
    [`src/${GH_TOKEN}.test.js`]: "export const a = 1;\n",
    [`src/${AWS_KEY}.js`]: "export const b = 1;\n",
    [`${MAIL}/mod.py`]: "x = 1\n",
  });
  const { text, artifact } = await scan(t, [repo]);
  for (const secret of [GH_TOKEN, AWS_KEY, PASSWORD_A, PASSWORD_B, MAIL]) {
    assert.equal(text.includes(secret), false, `artifact leaks ${secret.slice(0, 6)}`);
  }
  assert.ok(text.includes("@scope/pkg"), "scoped dependency names survive redaction");
  assert.equal(artifact.privacy.status, "passed");
  assert.equal(validateNormsArtifact(artifact).valid, true);
});

test("F-02: redaction covers object keys and keeps colliding keys", () => {
  const artifact = createNormsArtifact(
    findingsFor([{ name: MAIL, findings: { [MAIL]: 1, [`x.${MAIL}`]: 2, [GH_TOKEN]: 3 } }]),
  );
  const text = JSON.stringify(artifact);
  assert.equal(text.includes(MAIL) || text.includes(GH_TOKEN), false);
  assert.deepEqual(
    Object.values(artifact.repositories[0].dimensions[0].findings).toSorted(),
    [1, 2, 3],
  );
});

test("F-02: privacy status 'passed' is not accepted on an unredacted artifact", () => {
  const artifact = createNormsArtifact(findingsFor([{ name: "clean" }]));
  artifact.repositories[0].dimensions[0].findings = { note: GH_TOKEN };
  assert.ok(validateNormsArtifact(artifact).errors.includes("privacy"));
});

const ABSOLUTE_PATH_TRIGGERS = {
  "package main": { "package.json": '{"name":"a","main":"/index.js"}' },
  "bin and start script": {
    "package.json": '{"name":"a","bin":"/bin/x","scripts":{"start":"/usr/bin/env node a.js"}}',
  },
  "import specifier": { "a.js": 'import x from "/abs/x.js";\n', "package.json": '{"name":"p"}' },
  "workflow name": {
    ".github/workflows/ci.yml":
      "name: deploy to /prod\non: [push]\njobs:\n  b:\n    runs-on: ubuntu-latest\n    steps: []\n",
  },
};

for (const [label, files] of Object.entries(ABSOLUTE_PATH_TRIGGERS)) {
  test(`F-05: an absolute path in a ${label} is redacted, not fatal`, async (t) => {
    const { text } = await scan(t, [temp(t, files)]);
    assert.ok(text.includes("[redacted]"));
    assert.equal(/\/index\.js|\/abs\/x\.js|\/prod\b|\/usr\/bin/.test(text), false);
  });
}

test("F-06: thousands of repeated event emitters do not abort the scan", async (t) => {
  const files = {};
  for (let file = 0; file < 30; file += 1) {
    files[`f${file}.js`] = Array.from(
      { length: 100 },
      (_, i) => `e.emit("evt_${file}_${i}");`,
    ).join("\n");
  }
  const { global } = await scan(t, [temp(t, files)]);
  assert.equal(global.identityTable.repositories.length, 1);
});

test("F-06: an over-long package name does not abort the scan", async (t) => {
  const repo = temp(t, { "package.json": JSON.stringify({ name: "n".repeat(600) }) });
  const { global } = await scan(t, [repo]);
  assert.deepEqual(global.identityTable.repositories[0].packageCoordinates, []);
});

test("F-08: NORMS.json carries no internal _repoPath and no host path", async (t) => {
  const repo = temp(t, { "src/a.js": "export const a = 1;\n" });
  const { text } = await scan(t, [repo]);
  assert.equal(text.includes("_repoPath"), false);
  assert.equal(text.includes(repo), false);
});

test("F-12: SKILL.md does not claim claim records that NORMS.json lacks", async (t) => {
  const { text } = await scan(t, [temp(t, { "a.js": "export const a = 1;\n" })]);
  assert.equal(/"claimId"|"evidenceId"|"not_detected"/.test(text), false);
  const doc = readFileSync(join(SKILL, "SKILL.md"), "utf8");
  assert.match(doc, /`NORMS\.json` does not carry these records/);
});

test("F-13: the CLI loads skill-local plugins", async (t) => {
  const root = temp(t);
  const repoRoot = join(SKILL, "..");
  const registry = JSON.parse(readFileSync(join(repoRoot, "schemas", "registry.json"), "utf8"));
  const schemaPaths = JSON.stringify(registry).match(/[\w./-]+\.schema\.json/g);
  for (const path of ["csm-scan/lib", "csm-scan/scripts", "lib", "schemas", ...schemaPaths]) {
    cpSync(join(repoRoot, path), join(root, path), { recursive: true });
  }
  symlinkSync(join(repoRoot, "node_modules"), join(root, "node_modules"));
  const plugin = {
    id: "rrlang",
    apiVersion: 1,
    label: "RR language",
    aliases: [],
    providers: [
      {
        id: "PRV-rrlang-v1",
        apiVersion: 1,
        dimensions: [{ dimensionId: "DIM-stack-v1", categories: ["language"] }],
      },
    ],
    rules: [
      {
        id: "RUL-rrlang-stack-v1",
        label: "RR source",
        dimensionId: "DIM-stack-v1",
        category: "language",
        extensions: [".rrlang"],
      },
    ],
  };
  const pluginDir = join(root, "csm-scan", "plugins", "rrlang");
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(join(pluginDir, "plugin.json"), JSON.stringify(plugin));
  const repo = temp(t, { "main.rrlang": "x\n" });
  const out = join(temp(t), "NORMS.json");
  await execFileAsync(process.execPath, [
    join(root, "csm-scan", "scripts", "scan.mjs"),
    "--repos",
    repo,
    "--out",
    out,
  ]);
  const { payload } = JSON.parse(readFileSync(out, "utf8"));
  assert.deepEqual(
    payload.plugins.map(({ id }) => id),
    ["rrlang"],
  );
});

test("F-14: a repository named twice is scanned once", async (t) => {
  const repo = temp(t, { "a.js": "export const a = 1;\n" });
  const { artifact } = await scan(t, [repo, `${repo}/.`]);
  assert.equal(artifact.source.repositoryCount, 1);
});

test("F-14: two directories of one work tree with one package name can be scanned", async (t) => {
  const root = temp(t, {
    "a/package.json": '{"name":"same"}',
    "b/package.json": '{"name":"same"}',
  });
  await execFileAsync("git", ["init", "-q"], { cwd: root });
  const { artifact } = await scan(t, [join(root, "a"), join(root, "b")]);
  assert.equal(artifact.source.repositoryCount, 2);
});

test("F-15: an --out path through a symbolic link is refused before the scan", async (t) => {
  const dir = temp(t);
  mkdirSync(join(dir, "real"));
  symlinkSync(join(dir, "real"), join(dir, "linked"));
  const phases = [];
  const reporter = new Proxy({}, { get: (_target, name) => () => phases.push(name) });
  await assert.rejects(
    runExpandedPipeline({
      repos: [temp(t)],
      out: join(dir, "linked", "NORMS.json"),
      reporter,
    }),
    (error) => error.code === "symlink",
  );
  assert.deepEqual(phases, []);
});

test(
  "F-15: an --out path under the macOS /tmp system link is written",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const dir = mkdtempSync("/tmp/csm-scan-rr-");
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const out = join(dir, "NORMS.json");
    await runExpandedPipeline({ repos: [temp(t, { "a.js": "1;\n" })], out });
    assert.match(readFileSync(out, "utf8"), /csm-envelope/);
  },
);

test("F-16: repositories are ordered by code unit, not by the host locale", () => {
  const artifact = createNormsArtifact(findingsFor([{ name: "öl" }, { name: "zz" }]));
  assert.deepEqual(
    artifact.repositories.map(({ source }) => source.name),
    ["zz", "öl"],
  );
});

test("F-20: --repos with no value is an error, not a scan of the cwd", async (t) => {
  const cwd = temp(t, { "a.js": "export const a = 1;\n" });
  await assert.rejects(
    execFileAsync(process.execPath, [SCRIPT, "--repos"], { cwd }),
    (error) => error.code === 2 && /--repos requires at least one path/.test(error.stderr),
  );
  assert.throws(() => readFileSync(join(cwd, "NORMS.json")));
});

// Redacting one span can expose another, so redaction must reach a fixed point.
test("F-02: a token glued to a password label does not abort the scan", async (t) => {
  const glued = `${AWS_KEY}password=x`;
  const repo = temp(t, {
    "package.json": JSON.stringify({ name: "g", main: glued }),
    [`src/${glued}.js`]: "1;\n",
  });
  const { text, artifact } = await scan(t, [repo, temp(t, { "a.js": "1;\n" })]);
  assert.equal(text.includes(AWS_KEY), false);
  assert.equal(artifact.source.repositoryCount, 2);
});

test("F-02: colliding redacted keys with a trailing label stay redacted", () => {
  const value = redactArtifactValue({ [`${MAIL} token=`]: 1, [`x${MAIL} token=`]: 2 });
  assert.deepEqual(Object.values(value).toSorted(), [1, 2]);
  assert.doesNotThrow(() => assertArtifactRedacted(value));
});

// The patterns backtrack quadratically, so no single match may see an
// unbounded string.
test("F-02: an over-long line is redacted whole instead of being matched", () => {
  for (const unit of ["a-", "http://", "ghp_", "token   "]) {
    const value = redactArtifactValue(`head\n${unit.repeat(50_000)}\ntail`);
    assert.equal(value, "head\n[redacted]\ntail", unit);
    assert.doesNotThrow(() => assertArtifactRedacted(value));
  }
});

test("F-02: long multi-line text keeps its content and loses its secrets", () => {
  const filler = "|-- src/module.js\n".repeat(2000);
  assert.equal(redactArtifactValue(filler), filler);
  const value = redactArtifactValue(`${filler}mail ${MAIL}\n${filler}`);
  assert.equal(value, `${filler}mail [redacted]\n${filler}`);
});

test("F-02: a secret split from its label at a segment boundary is not kept", () => {
  for (let lines = 500; lines < 530; lines += 1) {
    const text = `${"123456789012345\n".repeat(lines)}password:\n${PASSWORD_B}\n${"x\n".repeat(9000)}`;
    assert.equal(redactArtifactValue(text).includes(PASSWORD_B), false, `at ${lines}`);
  }
});

test("F-06: the model privacy gate rejects an over-long string before matching it", () => {
  const { repos } = findingsFor([{ name: "long" }]);
  repos[0].deep.find(({ dimension }) => dimension === "DIM-api-v1").dimension = "api";
  repos[0].deep.find(({ dimension }) => dimension === "api").findings = {
    note: "a-".repeat(30_000),
  };
  assert.throws(
    () => assertFindingsPrivacy({ repos, global: null }),
    (error) => error.code === "PRIVACY_LEAK",
  );
});

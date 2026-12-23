// File names the evidence contract could not express (G2-01, X-G2a-1).
import assert from "node:assert/strict";
import { sep } from "node:path";
import { test } from "node:test";

import { ASSURANCE_LIMITS } from "../lib/scan/deep/assurance/model.mjs";
import { scanAssurance } from "../lib/scan/deep/assurance/scanner.mjs";
import { DEPLOYMENT_LIMITS } from "../lib/scan/deep/deployment/model.mjs";
import { scanDeploymentTopology } from "../lib/scan/deep/deployment/scanner.mjs";
import { omittedByName } from "../lib/scan/shared/artifacts.mjs";
import { assertArtifactRedacted, redactArtifactValue } from "../lib/scan/shared/privacy.mjs";
import { enumerate } from "../lib/scan/shared/enum.mjs";
import { git, reasons, scanRepo, temp } from "./helpers/rr-g1-pipeline.mjs";

const PY = (name) => `def ${name}(a):\n    if a:\n        return 1\n    return 0\n`;
const LONG = `${Array(6).fill("d".repeat(100)).join("/")}/x.py`;

function functionNames(dimension) {
  const names = new Set();
  const walk = (value) => {
    if (value === null || typeof value !== "object") return;
    if (typeof value.functionName === "string") names.add(value.functionName);
    Object.values(value).forEach(walk);
  };
  walk(dimension.findings);
  return [...names].toSorted();
}

test("G2-01 files with a space or non-ASCII name are analysed and appear in evidence", async (t) => {
  const repo = temp(t, {
    "src/my module.py": PY("spaced"),
    "src/café.py": PY("accented"),
    ".agents/plans/my plan.md": "# p\n",
  });
  git(repo, "init", "-q");
  git(repo, "add", "-A");
  const { dimensions, expectedClaimCoverage } = await scanRepo(t, repo);
  assert.deepEqual(functionNames(dimensions.maintainability), ["accented", "spaced"]);
  assert.ok(
    dimensions.practices.findings.entries.some(({ path }) => path === ".agents/plans/my plan.md"),
  );
  for (const name of ["api", "maintainability", "practices"]) {
    assert.deepEqual(reasons(dimensions[name]), [], name);
  }
  assert.equal(expectedClaimCoverage.incomplete, 0);
});

for (const [label, name] of [
  ["a backslash", "src/a\\b.py"],
  ["more than 512 characters", LONG],
  ["a control character", "src/bell\u0007.py"],
  ["a drive letter and backslashes", "C:\\temp\\x.py"],
  ["a drive letter", "c:x.py"],
]) {
  test(`X-G2a-1 a tracked name with ${label} is omitted, counted and disclosed`, async (t) => {
    const repo = temp(t, { "src/ok.py": PY("kept"), [name]: PY("odd") });
    git(repo, "init", "-q");
    git(repo, "add", "-A");
    const { dimensions, semantic, expectedClaimCoverage } = await scanRepo(t, repo);
    assert.equal(semantic[0].overview.totalFiles, 2, "the file is listed once");
    assert.deepEqual(functionNames(dimensions.maintainability), ["kept"]);
    for (const dimension of ["api", "maintainability"]) {
      assert.deepEqual(reasons(dimensions[dimension]), ["UNREPRESENTABLE_PATH"], dimension);
      assert.equal(dimensions[dimension].findings.searchSpace.omittedCount, 1);
      assert.equal(dimensions[dimension].confidence, "incomplete");
      assert.ok(dimensions[dimension].coverage < 100);
    }
    assert.ok(expectedClaimCoverage.incomplete > 0);
  });
}

test("G2-01 a name the privacy gate reads as a person is omitted, not fatal", async (t) => {
  const repo = temp(t, {
    "src/ok.py": PY("kept"),
    "Db Dir/My Schema.sql": "CREATE TABLE a (id int primary key);\n",
    "Deploy Dir/My Chart.tf": 'resource "aws_s3_bucket" "b" {}\n',
  });
  const { dimensions } = await scanRepo(t, repo);
  assert.ok(reasons(dimensions.data).includes("UNREPRESENTABLE_PATH"));
  assert.ok(dimensions.data.coverage < 100);
});

for (const [label, name, dimension] of [
  ["a spaced workflow", ".github/workflows/Build App.yml", "practices"],
  ["a backslash workflow", ".github/workflows/a\\b.yml", "practices"],
  ["a spaced plan", ".agents/plans/My Plan.md", "practices"],
  ["a spaced issue template", ".github/ISSUE_TEMPLATE/Bug Report.md", "governance"],
]) {
  test(`G2-01 an omitted name under a hidden directory is disclosed: ${label}`, async (t) => {
    const repo = temp(t, { "src/ok.py": PY("kept"), [name]: "* @team\n" });
    git(repo, "init", "-q");
    git(repo, "add", "-A");
    const { dimensions } = await scanRepo(t, repo);
    const entry = dimensions[dimension];
    assert.equal(entry.findings.searchSpace.omittedCount, 1, "the file is a candidate");
    assert.deepEqual(reasons(entry), ["UNREPRESENTABLE_PATH"]);
    assert.equal(entry.confidence, "incomplete");
    assert.ok(entry.coverage < 100);
  });
}

const MANIFEST =
  "apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: web\nspec:\n  template:\n    spec:\n      containers:\n        - name: c\n          image: x:1\n";

for (const [label, name] of [
  ["a space", "k8s/My Deploy.yaml"],
  ["a backslash", "k8s/a\\b.tf"],
]) {
  test(`G2-01 a deployment candidate with ${label} is omitted, not fatal`, async (t) => {
    const repo = temp(t, { "k8s/ok.yaml": MANIFEST, [name]: MANIFEST });
    const { searchSpace } = await scanDeploymentTopology({
      root: repo,
      files: ["k8s/ok.yaml", name],
    });
    assert.equal(searchSpace.omittedCount, 1);
    assert.equal(searchSpace.complete, false);
    assert.equal(searchSpace.capped, true);

    git(repo, "init", "-q");
    git(repo, "add", "-A");
    const { dimensions } = await scanRepo(t, repo);
    const entry = dimensions.deployment;
    assert.ok(!reasons(entry).includes("SCANNER_FAILURE"));
    assert.ok(JSON.stringify(entry.findings).includes("k8s/ok.yaml"));
    assert.ok(reasons(entry).includes("UNREPRESENTABLE_PATH"));
    assert.equal(entry.findings.searchSpace.omittedCount, 1);
    assert.equal(entry.findings.searchSpace.complete, false);
    assert.equal(entry.findings.searchSpace.capped, true);
    assert.equal(entry.confidence, "incomplete");
    assert.ok(entry.coverage < 100);
  });
}

for (const name of [
  "k8s/token=abc.yaml",
  "@acme/k8s/a.yaml",
  "k8s/a@b.example.yaml",
  "token=abc/Dockerfile",
  "token=abc/package.json",
  "token=abc/LICENSE",
]) {
  test(`X-G2a-1b a name the privacy gate refuses is omitted: ${name}`, async (t) => {
    const repo = temp(t, {
      "k8s/ok.yaml": MANIFEST,
      "k8s/token-service.yaml": MANIFEST,
      "src/ok.py": PY("kept"),
      [name]: MANIFEST,
    });
    git(repo, "init", "-q");
    git(repo, "add", "-A");
    const { dimensions, payload } = await scanRepo(t, repo);
    const found = JSON.stringify(dimensions.deployment.findings);
    assert.ok(found.includes("k8s/ok.yaml") && found.includes("k8s/token-service.yaml"));
    assert.deepEqual(functionNames(dimensions.maintainability), ["kept"]);
    for (const entry of Object.values(dimensions)) {
      if (["conventions", "documentation", "stack", "structure"].includes(entry.dimension))
        continue;
      assert.ok(!JSON.stringify(entry).includes(name), entry.dimension);
      assert.ok(!reasons(entry).includes("SCANNER_FAILURE"), entry.dimension);
    }
    assert.ok(payload);
  });
}

test("X-G2a-1b a refused name past a file cap is counted but not repeated", async (t) => {
  const files = ["k8s/ok.yaml", "k8s/token=abc.yaml"];
  const repo = temp(t, Object.fromEntries(files.map((name) => [name, MANIFEST])));
  const deployment = await scanDeploymentTopology({
    root: repo,
    files,
    options: { ...DEPLOYMENT_LIMITS, maxArtifacts: 1 },
  });
  const assurance = await scanAssurance({
    root: repo,
    files: ["a/LICENSE", "token=abc/LICENSE"],
    options: { ...ASSURANCE_LIMITS, maxFiles: 1 },
  });
  for (const result of [deployment, assurance.model]) {
    assert.ok(!JSON.stringify(result).includes("token=abc"));
  }
  assert.equal(deployment.searchSpace.omittedCount, 1);
  assert.equal(assurance.model.searchSpace.omittedCount, 1);
});

// Reserved example domains, assembled at run time.
const at = (user, domain) => [user, domain].join("@");

test("G2-01 a retina image suffix is not an email address; real addresses still are", () => {
  for (const path of [
    at("img/logo", "2x.png"),
    at("img/logo", "3x.JPG"),
    at("a/name", "2x.jpeg"),
    at("a/name", "1x.gif"),
    at("a/name", "10x.webp"),
    at("a/name", "2x.png/index.js"),
  ])
    assert.equal(omittedByName(path), false, path);
  for (const path of [
    at("docs/alice", "example.test.md"),
    "src/Jane Smith.py",
    at("bob", "2x.example.com"),
    at("bob", "2x.png.example.com"),
    at("bob", "2x.png-mail.example"),
    at("bob", "2x.pngs.example"),
    at("bob", "2x.svg"),
    `${at("img/logo", "2x.png")}/${at("alice", "example.test")}`,
  ])
    assert.equal(omittedByName(path), true, path);
});

test("G2-01 a path holding a retina image suffix is analysed, not omitted or fatal", async (t) => {
  const manifest = `k8s/${at("web", "2x.png")}/deploy.yaml`;
  const repo = temp(t, { "src/ok.py": PY("kept"), [manifest]: MANIFEST });
  git(repo, "init", "-q");
  git(repo, "add", "-A");
  const { dimensions } = await scanRepo(t, repo);
  assert.ok(JSON.stringify(dimensions.deployment.findings).includes("deploy.yaml"));
  for (const entry of Object.values(dimensions)) {
    assert.ok(!reasons(entry).includes("UNREPRESENTABLE_PATH"), entry.dimension);
    assert.ok(!reasons(entry).includes("SCANNER_FAILURE"), entry.dimension);
  }
});

// FU-051: already fixed; this pins it.
test(
  "FU-051 a tracked name holding a backslash is listed once",
  { skip: sep !== "/" },
  async (t) => {
    const repo = temp(t, { "back\\s.js": "export {};\n" });
    git(repo, "init", "-q");
    git(repo, "add", "-A");
    const { files, totalFiles } = await enumerate(repo);
    assert.deepEqual(files, ["back\\s.js"]);
    assert.equal(totalFiles, 1);
  },
);

test("CO-14 artifact redaction keeps only a retina image suffix", () => {
  for (const path of [
    at("logo", "2x.png"),
    at("logo", "3x.JPG"),
    at("img/logo", "2x.webp"),
    `see ${at("logo", "2x.gif")}.`,
    at("a/name", "2x.jpeg/index.js"),
  ])
    assert.equal(redactArtifactValue(path), path);
  for (const address of [
    at("name", "2x.example.com"),
    at("name", "2x.png.example.com"),
    at("name", "2x.png-mail.example"),
    at("name", "2x.pngs.example"),
  ]) {
    const out = redactArtifactValue(`mail ${address} now`);
    assert.equal(out, "mail [redacted] now");
    assert.doesNotThrow(() => assertArtifactRedacted(out));
    assert.throws(() => assertArtifactRedacted(address), { code: "SENSITIVE_VALUE" });
  }
  // A password word holding such an address is still redacted whole.
  const tail = `tail${"word"}`;
  const word = `${at("name", "2x.example.com")}!${tail}`;
  for (const text of [
    `tool --password ${word}`,
    `MY_PASSWORD=${word} run`,
    `my_password=${word}`,
    `/srv/${at("name", "2x.example.com")}/${tail}`,
  ])
    assert.ok(!redactArtifactValue(text).includes(tail), text);
});

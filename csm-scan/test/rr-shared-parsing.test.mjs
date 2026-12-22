// Regression tests for the shared parsers, artifact reader, secret families
// and Python test layouts (F-04, G2-01, G2-03, G1-09b, G2-14a).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";

import { scan as scanGovernance } from "../lib/scan/deep/governance/scanner.mjs";
import { scan as scanMaintainability } from "../lib/scan/deep/maintainability/scanner.mjs";
import { scan as scanPractices } from "../lib/scan/deep/practices/scanner.mjs";
import { scan as scanTesting } from "../lib/scan/deep/testing.mjs";
import { readArtifacts } from "../lib/scan/shared/artifacts.mjs";
import { parseToml, parseYamlShallow } from "../lib/scan/shared/parse.mjs";
import { SECRET_TOKEN_FAMILIES } from "../lib/scan/shared/token-families.mjs";
import { withFixture } from "./harness.mjs";

function request(path) {
  return { path, format: "text", sensitivity: "internal" };
}

test("F-04 TOML keys cannot reach a prototype", () => {
  try {
    for (const text of [
      '[__proto__]\npolluted = "yes"\n',
      '[[__proto__]]\npolluted = "yes"\n',
      '__proto__.polluted = "yes"\n',
      'a = { "__proto__" = { polluted = "yes" } }\n',
    ]) {
      assert.throws(() => parseToml(text), /unsupported key "__proto__"/, text);
      assert.equal({}.polluted, undefined, text);
    }
  } finally {
    delete Object.prototype.polluted;
  }
  assert.deepEqual(parseToml("[constructor.prototype]\nx = 1\n"), {
    constructor: { prototype: { x: 1 } },
  });
  assert.throws(() => parseYamlShallow("__proto__:\n  a: 1\n"), /unsupported key/);
});

const ODD_NAMES = {
  "src/app.py": "def f():\n    pass\n",
  "src/my module.py": "x = 1\n",
  Makefile: "a:\n\techo\n",
  ".github/ISSUE_TEMPLATE/Bug report.md": "# b\n",
  ".agents/plans/My Plan.md": "# p\n",
  ".claude/notes/résumé.md": "n\n",
};

test("G2-01 a file name with a space does not destroy a dimension", async () => {
  await withFixture("rr-shared-odd", ODD_NAMES, async (dir) => {
    const read = await readArtifacts(dir, [request("src/app.py"), request("src/my module.py")]);
    assert.deepEqual(
      read.results.map(({ path, status }) => [path, status]),
      [
        ["src/app.py", "read"],
        ["src/my module.py", "read"],
      ],
    );
    assert.equal(read.searchSpace.complete, true);
    assert.equal(read.searchSpace.omittedCount, 0);

    const maintainability = await scanMaintainability(dir, {});
    assert.equal(maintainability.findings.summary.filesMeasured, 2);
    await scanPractices(dir, {});
    await scanGovernance(dir, {});
  });
});

test("G2-01 paths that could leave the repository are still rejected", async () => {
  await withFixture("rr-shared-escape", { "a.txt": "a" }, async (dir) => {
    for (const path of ["../my secret", "/etc/my secret", "a b/../../c", "a \\ b"]) {
      await assert.rejects(readArtifacts(dir, [request(path)]), { code: "INVALID_PATH" }, path);
    }
  });
});

test("F-07 a symlinked artifact is skipped instead of aborting the batch", async () => {
  await withFixture("rr-shared-link", { "real.json": "{}", "b.txt": "b" }, async (dir) => {
    symlinkSync("real.json", join(dir, "package.json"));
    mkdirSync(join(dir, "setup.py"));
    const read = await readArtifacts(dir, [
      request("b.txt"),
      request("package.json"),
      request("setup.py"),
    ]);
    assert.deepEqual(
      read.results.map(({ status }) => status),
      ["read", "unreadable", "unreadable"],
    );
    assert.equal(read.searchSpace.complete, false);
  });
});

// Secret-shaped values are assembled at run time so none is committed.
const BODY = "A1b2".repeat(9);
const GH = `${"gh"}p_${BODY}`;
const PAT = `${"github"}_pat_${BODY}_${BODY}`;
const AKIA = `AK${"IA"}IOSFODNN7FAKEKEY`;
const PW = `Sup3r${"S3cret"}Value99x`;
const header = (kind) => `-----BEGIN ${kind}-----`;

const families = (text) =>
  SECRET_TOKEN_FAMILIES.filter(({ re }) => re.test(text)).map(({ name }) => name);

test("G2-03 common secret forms are detected", () => {
  const cases = [
    ["bare GitHub token", `const t = "${GH}";`, "GitHub Token"],
    ["GITHUB_TOKEN assignment", `GITHUB_TOKEN=${GH}\n`, "GitHub Token"],
    ["fine-grained PAT", `x = '${PAT}'`, "GitHub Token"],
    ["bare access key id", `const id = "${AKIA}";`, "AWS Access Key"],
    ["password with semicolon", `const password = "${PW}";`, "Generic Token"],
    ["JSON password", `{"password": "${PW}",\n"a":1}`, "Generic Token"],
    ["unquoted env", `DB_PASSWORD=${PW}\n`, "Env Secret Assignment"],
    ["exported env", `export API_SECRET=${PW}\n`, "Env Secret Assignment"],
    ["encrypted key", header(`ENCRYPTED ${"PRIVATE"} KEY`), "Private Key Header"],
    ["PGP key", header(`PGP ${"PRIVATE"} KEY BLOCK`), "Private Key Header"],
  ];
  for (const [label, text, family] of cases) {
    assert.ok(families(text).includes(family), `${label}: ${JSON.stringify(families(text))}`);
  }
});

test("G2-03 ordinary code and configuration stay unmatched", () => {
  for (const text of [
    "TOKEN=settings.token\n",
    "DB_PASSWORD=${DB_PASSWORD}\n",
    'SECRET_KEY = os.environ.get("SECRET_KEY")\n',
    "MAX_TOKEN_LENGTH=4096\n",
    "const password = readPassword();\n",
    "the ghp_ prefix and the AKIA prefix are documented here\n",
    header("PUBLIC KEY"),
  ]) {
    assert.deepEqual(families(text), [], text);
  }
});

test("G1-09b a multi-line plain YAML scalar does not truncate the document", () => {
  const doc = parseYamlShallow(
    [
      "openapi: 3.0.3",
      "info:",
      "  description: A long description that",
      "    continues on the next line.",
      "  version: '1'",
      "paths:",
      "  /users:",
      "    get:",
      "      tags:",
      "      - a tag that",
      "        wraps",
      "      - b",
      "",
    ].join("\n"),
  );
  assert.equal(doc.info.description, "A long description that continues on the next line.");
  assert.equal(doc.info.version, "1");
  assert.deepEqual(doc.paths["/users"].get.tags, ["a tag that wraps", "b"]);
});

test("G1-09b lines the YAML subset cannot place are an error, not a silent cut", () => {
  for (const text of ['a: "open\n  close"\nb: 1\n', "a: [1,\n  2]\nb: 1\n", "a: 1\n  c: 2\n"]) {
    assert.throws(() => parseYamlShallow(text), /YAML parse error/, text);
  }
});

test("G2-14a Python test modules outside a top-level tests directory are counted", async () => {
  const files = {
    "pyproject.toml": '[project]\nname = "x"\n',
    "app/tests/test_models.py": "def test_a(): pass\n",
    "src/pkg/test_util.py": "def test_b(): pass\n",
    "test/test_c.py": "def test_c(): pass\n",
    "util_test.py": "def test_d(): pass\n",
    "test/unit/widget_test.py": "def test_e(): pass\n",
    "test_root.py": "def test_f(): pass\n",
    "packages/a/test/test_g.py": "def test_g(): pass\n",
    "scripts/smoke_test.py": "def smoke(): pass\n",
  };
  await withFixture("rr-shared-pytests", {}, async (dir) => {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), content);
    }
    execFileSync("git", ["init", "-q"], { cwd: dir });
    const { findings } = await scanTesting(dir);
    assert.equal(findings.fileCount, 7, JSON.stringify(findings.sampleFiles));
  });
});

const lastsMs = (fn) => {
  const start = performance.now();
  fn();
  return performance.now() - start;
};

test("G2-17 URI families need userinfo inside one authority", () => {
  const user = `admin:${PW}`;
  for (const [text, family] of [
    [`postgres://${user}@db.internal:5432/app`, "Postgres URI"],
    [`postgresql://${user}@db.internal/app`, "Postgres URI"],
    [`https://${user}@example.test/path`, "Basic Auth URL"],
    [`url = "http://${user}@example.test"`, "Basic Auth URL"],
  ]) {
    assert.ok(families(text).includes(family), `${family}: ${text.slice(0, 12)}`);
  }
  for (const text of [
    '{\n "homepage": "https://example.com",\n "repository": "x",\n "author": "a@example.com"\n}',
    '# see http://localhost:3000\n\n@app.route("/")\ndef x(): pass\n',
    "DATABASE_URL=postgres://localhost:5432/db\nADMIN=a@example.com\n",
    "https://example.com:8080/users/@me",
  ]) {
    assert.deepEqual(families(text), [], text);
  }
});

test("G2-17 and X-G2b-4: the URI and env families are linear", () => {
  for (const unit of ["http://a:", "postgres://a:", "TOKEN", "TOKEN_", "TOKEN=", "TOKEN=;"]) {
    const text = unit.repeat(Math.ceil(200_000 / unit.length));
    const ms = lastsMs(() => families(text));
    assert.ok(ms < 1000, `${unit}: ${Math.round(ms)} ms`);
  }
});

test("X-G2a-6 env assignments match in Dockerfiles, compose lists, comments and scripts", () => {
  for (const text of [
    `ENV DB_PASSWORD=${PW}\n`,
    `ARG NPM_TOKEN=${PW}\n`,
    `  - DB_PASSWORD=${PW}\n`,
    `  - "DB_PASSWORD=${PW}"\n`,
    `DB_PASSWORD=${PW} # local only\n`,
    `DB_PASSWORD=${PW}\r\nA=1\r\n`,
    `{"start": "MY_PASSWORD=${PW} node server.js"}`,
  ]) {
    assert.ok(families(text).includes("Env Secret Assignment"), JSON.stringify(text));
  }
  for (const text of [
    "ENV DB_PASSWORD=${DB_PASSWORD}\n",
    "  - API_TOKEN=settings.token\n",
    "TOKEN=settings.token # read at start\n",
    "client(API_TOKEN=token2_value, retries=1)\n",
    "if (MAX_TOKEN_COUNT == limit2value) {\n",
  ]) {
    assert.deepEqual(families(text), [], text);
  }
});

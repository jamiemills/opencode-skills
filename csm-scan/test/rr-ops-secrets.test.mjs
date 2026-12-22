// G2-04: command bodies (package scripts, Procfile) must never reach the JSON
// findings verbatim, and package.json must not be read through an escaping
// symlink.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { makeFixture, cleanupFixture, runScanner, withFixture } from "./harness.mjs";

const deep = (name) => fileURLToPath(new URL(`../lib/scan/deep/${name}.mjs`, import.meta.url));

// Assembled at runtime: no secret-shaped literal is committed.
const PLANTED = ["zz", "Planted", "Value", "9431"].join("");

const SCRIPTS = {
  test: `MYSQL_PWD=${PLANTED}a jest --key ${PLANTED}b`,
  deploy: `curl -u admin:${PLANTED}c https://example.test && echo "${PLANTED}d test"`,
  login: `tool --password ${PLANTED}e`,
  lint: "eslint . && prettier --write .",
};

test("G2-04: config and testing findings carry no script bodies", async () => {
  await withFixture(
    "rr-ops-scripts",
    { "package.json": JSON.stringify({ name: "x", scripts: SCRIPTS }) },
    async (dir) => {
      const config = await runScanner(deep("config"), dir, { files: ["package.json"] });
      const testing = await runScanner(deep("testing"), dir, { files: ["package.json"] });
      const json = JSON.stringify([config, testing]);
      assert.ok(!json.includes(PLANTED), `planted value leaked: ${json}`);
      assert.deepEqual(Object.keys(config.findings.scripts), Object.keys(SCRIPTS));
      assert.equal(config.findings.scripts.lint, SCRIPTS.lint);
      assert.equal(testing.findings.script, "[redacted] jest [redacted]");
    },
  );
});

test("G2-04: stack findings carry projected script bodies only", async () => {
  await withFixture(
    "rr-ops-stack-scripts",
    { "package.json": JSON.stringify({ name: "x", scripts: SCRIPTS }) },
    async (dir) => {
      const stack = await runScanner(deep("stack"), dir, { files: ["package.json"] });
      const json = JSON.stringify(stack);
      assert.ok(!json.includes(PLANTED), `planted value leaked: ${json}`);
      assert.deepEqual(Object.keys(stack.findings.scripts), Object.keys(SCRIPTS));
      assert.equal(stack.findings.scripts.lint, SCRIPTS.lint);
    },
  );
});

test("G2-04: a package.json symlinked outside the repository yields no stack scripts", async () => {
  const outside = makeFixture("rr-ops-stack-outside", {
    "package.json": JSON.stringify({ name: "outside", scripts: { lint: "eslint ." } }),
  });
  try {
    await withFixture("rr-ops-stack-link", { "README.md": "x\n" }, async (dir) => {
      fs.symlinkSync(path.join(outside, "package.json"), path.join(dir, "package.json"));
      const stack = await runScanner(deep("stack"), dir, { files: ["package.json"] });
      assert.deepEqual(stack.findings.scripts, {});
      assert.equal(stack.findings.hasPackageJson, false);
    });
  } finally {
    cleanupFixture(outside);
  }
});

test("G2-04: operations findings carry no Procfile command bodies", async () => {
  const procfile =
    `web: DB_PASSWORD=${PLANTED}a node server.js --admin-pass=${PLANTED}b\n` +
    `# ${PLANTED}c\nworker: -u admin:${PLANTED}d\n${PLANTED}e\n`;
  await withFixture("rr-ops-procfile", { Procfile: procfile }, async (dir) => {
    const r = await runScanner(deep("operations"), dir);
    assert.ok(!JSON.stringify(r).includes(PLANTED), JSON.stringify(r.findings.procfile));
    assert.equal(
      r.findings.procfile.content,
      "web: [redacted] node [redacted]\nworker: [redacted]",
    );
  });
});

test("G2-04: a package.json symlinked outside the repo is not read", async () => {
  const outside = makeFixture("rr-ops-outside", {
    "package.json": JSON.stringify({ scripts: { test: "jest" } }),
  });
  const dir = makeFixture("rr-ops-inside", { "a.js": "1\n" });
  try {
    fs.symlinkSync(path.join(outside, "package.json"), path.join(dir, "package.json"));
    const r = await runScanner(deep("testing"), dir, { files: ["a.js"] });
    assert.equal(r.findings.script, null);
  } finally {
    cleanupFixture(dir);
    cleanupFixture(outside);
  }
});

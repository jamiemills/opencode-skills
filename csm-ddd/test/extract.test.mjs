"use strict";

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cpSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";
import { extractRepository } from "../lib/ddd/extract.mjs";
import { tempRepo } from "./remediation-helpers.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const fixtureRepo = join(here, "fixtures", "repos", "sample-repo");

function runGit(cwd, args) {
  return new Promise((resolve, reject) => {
    execFile("git", ["-C", cwd, ...args], { shell: false }, (error, stdout, stderr) => {
      if (error) reject(new Error(`${error.message}: ${stderr}`));
      else resolve(stdout);
    });
  });
}

async function makeGitFixture() {
  const root = mkdtempSync(join(tmpdir(), "csm-ddd-git-"));
  const commit = async (files) => {
    for (const [name, content] of Object.entries(files)) {
      mkdirSync(join(root, name, ".."), { recursive: true });
      writeFileSync(join(root, name), content);
    }
    await runGit(root, ["add", "."]);
    await runGit(root, [
      "-c",
      "user.name=Dev One",
      "-c",
      "user.email=dev1@example.com",
      "commit",
      "-m",
      "wip",
    ]);
  };
  await runGit(root, ["init"]);
  await commit({ "src/a.mjs": "export const a = 1;\n" });
  await commit({ "src/b.mjs": "export const b = 2;\n" });
  await commit({ "src/a.mjs": "export const a = 3;\n", "src/b.mjs": "export const b = 4;\n" });
  return root;
}

test("static extraction reports observed statuses on the sample fixture", async () => {
  const result = await extractRepository({ root: fixtureRepo });
  assert.equal(result.caps.truncatedByFiles, false);
  assert.equal(result.caps.truncatedByBytes, false);
  const inventoryClaim = result.claims.find((c) => c.subject === "repository-inventory");
  assert.equal(inventoryClaim.status, "observed");
  const names = result.inventory.declarations.map((d) => d.name);
  assert.ok(names.includes("planWork"));
  assert.ok(names.includes("scan"));
  assert.ok(result.inventory.commands.some((cmd) => cmd.name === "plan"));
  assert.ok(result.inventory.events.some((e) => e.key === "work.planned"));
  assert.ok(result.inventory.consumers.some((c) => c.key === "../planning/index.mjs"));
  assert.ok(result.inventory.ownershipHints.some((o) => o.owners === 2));
  assert.equal(result.norms.loaded, true);
  assert.equal(result.norms.authentic, true);
});

test("redaction keeps planted secrets, emails, and absolute paths out of artifacts", async () => {
  const result = await extractRepository({ root: fixtureRepo });
  const serialized = JSON.stringify({
    claims: result.claims,
    evidence: result.evidence,
    inventory: result.inventory,
  });
  assert.doesNotMatch(serialized, /sk-fakefakefakefake123456/);
  assert.doesNotMatch(serialized, /\/home\/dev/);
  assert.doesNotMatch(serialized, /dev@example\.com/);
});

test("caps are disclosed as unverified coverage, never absence", async () => {
  const result = await extractRepository({
    root: fixtureRepo,
    limits: { maxFiles: 2, maxBytes: 100000 },
  });
  const inventoryClaim = result.claims.find((c) => c.subject === "repository-inventory");
  assert.equal(inventoryClaim.status, "unverified");
  assert.match(inventoryClaim.note, /coverage capped at maxFiles=2/);
});

const gitRoots = [];
after(() => {
  for (const root of gitRoots) rmSync(root, { recursive: true, force: true });
});

test("oversize files are skipped pre-read and the skip is disclosed", async () => {
  const root = mkdtempSync(join(tmpdir(), "csm-ddd-oversize-"));
  gitRoots.push(root);
  cpSync(fixtureRepo, root, { recursive: true });
  const hugeRel = "src/huge.mjs";
  writeFileSync(join(root, hugeRel), `export const huge = 1;\n/*${"x".repeat(1_100_000)}*/\n`);
  const result = await extractRepository({ root });
  assert.ok(!result.files.includes(hugeRel), "oversize file must be excluded");
  assert.equal(result.caps.maxFileBytes, 1_000_000);
  assert.equal(result.caps.skippedOversizeFiles, 1);
  assert.ok(
    result.caps.bytesScanned < 1_100_000,
    "oversize bytes must never be accumulated into the scan budget",
  );
  assert.ok(!result.inventory.declarations.some((d) => d.name === "huge"));
  const inventoryClaim = result.claims.find((c) => c.subject === "repository-inventory");
  assert.match(inventoryClaim.note, /skipped 1 file\(s\) exceeding maxFileBytes=1000000/);
});

test("bounded git evidence yields co-change pairs and aggregate authorship only", async () => {
  const root = await makeGitFixture();
  gitRoots.push(root);
  const first = await extractRepository({ root });
  assert.equal(first.git.available, true);
  assert.equal(first.git.commitCount, 3);
  assert.equal(first.git.authorship.authors, 1);
  const pair = first.git.coChangePairs.find((p) => p.a === "src/a.mjs" && p.b === "src/b.mjs");
  assert.ok(pair, "expected src/a.mjs+src/b.mjs co-change pair");
  assert.equal(pair.count, 1);
  const serialized = JSON.stringify(first.git);
  assert.doesNotMatch(serialized, /Dev One|dev1@example\.com/);

  const second = await extractRepository({ root });
  assert.deepEqual(second.git.coChangePairs, first.git.coChangePairs);
  const idsA = result_ids(first);
  const idsB = result_ids(second);
  assert.deepEqual(idsA, idsB, "evidence IDs must be stable across identical runs");
});

function result_ids(extraction) {
  return extraction.evidence.map((e) => e.id).toSorted();
}

test("non-git targets report unavailable history without fabricating it", async () => {
  const bare = mkdtempSync(join(tmpdir(), "csm-ddd-nogit-"));
  gitRoots.push(bare);
  writeFileSync(join(bare, "only.txt"), "x\n");
  const result = await extractRepository({ root: bare });
  assert.equal(result.git.available, false);
  assert.equal(result.git.reason, "not-a-git-repository");
});

test("extraction ignores symlink files instead of dereferencing them", async () => {
  const root = mkdtempSync(join(tmpdir(), "csm-ddd-symlink-"));
  gitRoots.push(root);
  writeFileSync(join(root, "real.mjs"), "export const secret = 1;\n");
  symlinkSync("real.mjs", join(root, "linked.mjs"));
  const result = await extractRepository({ root });
  assert.ok(result.files.includes("real.mjs"));
  assert.ok(!result.files.includes("linked.mjs"));
  assert.ok(
    !result.inventory.declarations.some(
      (decl) => decl.name === "secret" && decl.path === "linked.mjs",
    ),
  );
});

test("W26 every quoted path in a Go import block is extracted", async (t) => {
  const root = tempRepo(t, {
    "svc/main.go": [
      "package main",
      "",
      'import "single/one"',
      'import other "single/aliased"',
      "",
      "import (",
      '\t"fmt"',
      '\t// a comment with a ) and "not/imported"',
      '\talias "example.com/aliased"',
      '\t. "example.com/dot"',
      '\t_ "example.com/blank" // trailing )',
      "\t/* block ) comment */",
      '\t"example.com/last"',
      ")",
      "",
      'var notImported = "example.com/string"',
    ].join("\n"),
  });
  const { inventory } = await extractRepository({ root });
  assert.deepEqual(inventory.consumers.map((signal) => signal.key).toSorted(), [
    "example.com/aliased",
    "example.com/blank",
    "example.com/dot",
    "example.com/last",
    "fmt",
    "single/aliased",
    "single/one",
  ]);
});

async function goConsumers(t, files) {
  const { inventory } = await extractRepository({ root: tempRepo(t, files) });
  return inventory.consumers.map((signal) => `${signal.path} ${signal.key}`).toSorted();
}

test("G107/go-single-import-forms same-line, commented and non-ASCII-alias imports", async (t) => {
  const found = await goConsumers(t, {
    "alias.go": 'package m\nimport π "x/unicode"\n',
    "block.go": 'package m; import /* why */ (\n\tπ "x/block"\n)\n',
    "comment.go": 'package m\nimport /* why */ "x/comment"\n',
    "sameline.go": 'package m; import "x/sameline"\n',
  });
  assert.deepEqual(found, [
    "alias.go x/unicode",
    "block.go x/block",
    "comment.go x/comment",
    "sameline.go x/sameline",
  ]);
});

test("G107/go-single-import-forms ignores import inside comments, literals and names", async (t) => {
  const found = await goConsumers(t, {
    "a.go": [
      "package m",
      '// import "no/line"',
      "/*",
      'import "no/block-comment"',
      "*/",
      "var raw = `",
      'import "no/raw-string"',
      "`",
      'var s = "import \\"no/string\\""',
      "var quote = '\"'",
      'func f() { myimport("no/call"); reimport "no/reimport" }',
      'import "x/real"',
    ].join("\n"),
  });
  assert.deepEqual(found, ["a.go x/real"]);
});

test("G107/go-single-import-forms stays linear on adversarial lines", async (t) => {
  const size = 200_000;
  const fill = (unit) => unit.repeat(Math.ceil(size / unit.length));
  const root = tempRepo(t, {
    "spaces.go": `import${fill(" ")}x`,
    "words.go": fill("import "),
    "aliases.go": fill("import a "),
    "quotes.go": `import ${fill('"')}`,
    "escapes.go": `import "${fill("\\")}`,
    "comments.go": `import ${fill("/*")}`,
    "raw.go": `import \`${fill(" import ")}`,
    "block.go": `import (${fill(" a . _ ")}`,
  });
  const started = performance.now();
  await extractRepository({ root });
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 1000, `took ${Math.round(elapsed)} ms`);
});

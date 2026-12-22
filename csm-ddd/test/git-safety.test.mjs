"use strict";

import assert from "node:assert/strict";
import { chmodSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { extractRepository } from "../lib/ddd/extract.mjs";
import { coChangePairs } from "../lib/ddd/git.mjs";
import { git, tempRepo } from "./remediation-helpers.mjs";

function plantProgram(root) {
  const marker = join(root, "PWNED");
  const program = join(root, "evil.sh");
  writeFileSync(program, `#!/bin/sh\necho ran > "${marker}"\nexit 1\n`);
  chmodSync(program, 0o755);
  return { marker, program };
}

test("I-02 repository-configured signature verifier is never executed", async (t) => {
  const root = tempRepo(t, { "src/a.mjs": "export const a = 1;\n" });
  git(root, ["init", "-q"]);
  git(root, ["add", "."]);
  const tree = git(root, ["write-tree"]);
  const commit = [
    `tree ${tree}`,
    "author a <a@b.invalid> 1700000000 +0000",
    "committer a <a@b.invalid> 1700000000 +0000",
    "gpgsig -----BEGIN PGP SIGNATURE-----",
    " ",
    " x",
    " -----END PGP SIGNATURE-----",
    "",
    "m",
    "",
  ].join("\n");
  const sha = git(root, ["hash-object", "-t", "commit", "-w", "--stdin"], commit);
  git(root, ["update-ref", "HEAD", sha]);
  const { marker, program } = plantProgram(root);
  git(root, ["config", "log.showSignature", "true"]);
  git(root, ["config", "gpg.program", program]);

  const extraction = await extractRepository({ root });

  assert.equal(existsSync(marker), false, "planted gpg.program must not run");
  assert.equal(extraction.git.available, true);
  assert.equal(extraction.git.authorship.commits, 1);
});

test("I-02 a partial-clone configuration cannot start a remote helper", async (t) => {
  const root = tempRepo(t, { "src/a.mjs": "export const a = 1;\n" });
  git(root, ["init", "-q"]);
  git(root, ["add", "."]);
  git(root, ["commit", "-qm", "init"]);
  const tree = git(root, ["rev-parse", "HEAD^{tree}"]);
  rmSync(join(root, ".git", "objects", tree.slice(0, 2), tree.slice(2)), { force: true });
  const { marker, program } = plantProgram(root);
  git(root, ["config", "core.repositoryformatversion", "1"]);
  git(root, ["config", "extensions.partialclone", "origin"]);
  git(root, ["config", "remote.origin.promisor", "true"]);
  git(root, ["config", "remote.origin.url", `ext::${program}`]);
  git(root, ["config", "protocol.ext.allow", "always"]);

  await extractRepository({ root });

  assert.equal(existsSync(marker), false, "planted remote helper must not run");
});

test("I-26 bulk commits are excluded from co-change pairing and disclosed", async (t) => {
  const files = {};
  for (let i = 0; i < 60; i += 1) files[`bulk/f${i}.txt`] = "x";
  const root = tempRepo(t, files);
  git(root, ["init", "-q"]);
  git(root, ["add", "."]);
  git(root, ["commit", "-qm", "bulk"]);
  writeFileSync(join(root, "one.txt"), "1");
  writeFileSync(join(root, "two.txt"), "2");
  git(root, ["add", "."]);
  git(root, ["commit", "-qm", "pair"]);

  assert.deepEqual(await coChangePairs(root), [{ a: "one.txt", b: "two.txt", count: 1 }]);
  const extraction = await extractRepository({ root });
  const claim = extraction.claims.find((c) => c.subject === "git-history");
  assert.match(claim.note, /1 commit\(s\) over 50 files excluded from co-change/);
});

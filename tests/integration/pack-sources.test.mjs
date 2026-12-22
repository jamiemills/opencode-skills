// Regression suite: what the packer is allowed to ship and what it leaves behind.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { appendFile, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { commitAll, git, makeRepo, pack, run } from "./pack-fixture.mjs";

let fixture;
const source = (rel) => join(fixture.repo, rel);
const payload = (rel) => join(fixture.repo, "bootstrap", "package", "payload", "skills", rel);

before(async () => {
  fixture = await makeRepo();
});
after(async () => {
  await fixture?.remove();
});

async function restore() {
  await git(fixture.repo, "reset", "-q", "HEAD", "--", ".");
  await git(fixture.repo, "checkout", "-q", "--", ".");
  await git(fixture.repo, "clean", "-qfdX", "-e", "!node_modules", "--", "csm-upload", "csm-scan");
  await git(fixture.repo, "clean", "-qfd", "--", "csm-upload", "csm-scan", "bootstrap");
}

test("J-05a: the pack CLI succeeds where /tmp is a system symlink", async () => {
  const result = await pack(fixture.repo);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^sha256: [a-f0-9]{64}$/m);
});

test("D-20b: a default CLI pack removes its staging directory", async () => {
  const result = await pack(fixture.repo);
  assert.equal(result.status, 0, result.stderr);
  const workdir = /^workdir: (\S+)/m.exec(result.stdout)?.[1];
  assert.ok(workdir, result.stdout);
  assert.equal(existsSync(workdir), false, `staging directory leaked: ${workdir}`);
});

test("D-20b: --keep-staging retains the tarball for publication", async () => {
  const result = await pack(fixture.repo, "--keep-staging");
  assert.equal(result.status, 0, result.stderr);
  const tarball = /^tarball: (\S+)$/m.exec(result.stdout)?.[1];
  const workdir = /^workdir: (\S+)$/m.exec(result.stdout)?.[1];
  try {
    assert.equal(existsSync(tarball), true, result.stdout);
  } finally {
    if (workdir) await rm(workdir, { recursive: true, force: true });
  }
});

test("D-07: a gitignored file in a mapped source directory is never shipped", async () => {
  try {
    await writeFile(source("csm-upload/lib/.env"), "PLACEHOLDER_NOT_A_SECRET=1\n");
    const result = await pack(fixture.repo);
    assert.equal(existsSync(payload("csm-upload/lib/.env")), false, "ignored .env was packed");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /csm-upload\/lib\/\.env/, "exclusion must be reported");
    const index = await readFile(source("bootstrap/payload-index.json"), "utf8");
    assert.doesNotMatch(index, /\.env"/);
  } finally {
    await restore();
  }
});

test("D-07: an untracked, unignored file in a mapped source directory refuses the pack", async () => {
  try {
    await writeFile(source("csm-scan/lib/scan/notes.orig"), "scratch\n");
    const result = await pack(fixture.repo);
    assert.notEqual(result.status, 0, "pack accepted an untracked source file");
    assert.match(result.stderr, /untracked[\s\S]*csm-scan\/lib\/scan\/notes\.orig/);
    assert.equal(existsSync(payload("csm-scan/lib/scan/notes.orig")), false);
  } finally {
    await restore();
  }
});

for (const [label, committed] of [
  ["a working-tree", false],
  ["a committed", true],
]) {
  test(`D-08: ${label} symlinked source refuses the pack and keeps the payload copy`, async () => {
    const head = (await git(fixture.repo, "rev-parse", "HEAD")).stdout.trim();
    try {
      await rename(source("csm-upload/lib/config.mjs"), source("csm-upload/real-config.mjs"));
      await symlink("../real-config.mjs", source("csm-upload/lib/config.mjs"));
      if (committed) await commitAll(fixture.repo);
      const result = await pack(fixture.repo);
      assert.notEqual(result.status, 0, "pack succeeded with a symlinked source");
      assert.match(result.stderr, /pack refused[\s\S]*csm-upload\/lib\/config\.mjs/);
      assert.equal(existsSync(payload("csm-upload/lib/config.mjs")), true, "payload was deleted");
    } finally {
      if (committed) await git(fixture.repo, "reset", "-q", "--mixed", head);
      await restore();
    }
  });
}

test("D-08: a tracked source missing from disk refuses the pack", async () => {
  try {
    await rm(source("csm-upload/lib/config.mjs"));
    const result = await pack(fixture.repo);
    assert.notEqual(result.status, 0, "pack silently dropped a tracked source");
    assert.match(result.stderr, /pack refused[\s\S]*csm-upload\/lib\/config\.mjs/);
    assert.equal(existsSync(payload("csm-upload/lib/config.mjs")), true, "payload was deleted");
  } finally {
    await restore();
  }
});

test("D-07: without git there is no tracked set, so the pack refuses", async () => {
  await rename(source(".git"), join(fixture.sandbox, "dot-git"));
  try {
    const result = await pack(fixture.repo);
    assert.notEqual(result.status, 0, "pack walked a tree with no tracked set");
    assert.match(result.stderr, /pack refused: cannot list tracked sources/);
  } finally {
    await rename(join(fixture.sandbox, "dot-git"), source(".git"));
  }
});

test("regen --check through a symlinked checkout path still runs its gate", async () => {
  const link = join(fixture.sandbox, "link");
  await symlink(fixture.repo, link, "dir");
  try {
    await appendFile(source("csm-upload/lib/config.mjs"), "// stale mirror\n");
    const result = await run(
      process.execPath,
      [join(link, "scripts", "regen.mjs"), "--check"],
      fixture.repo,
    );
    assert.notEqual(result.status, 0, "regen --check exited 0 without checking anything");
    assert.match(result.stderr, /regen: FAIL/);
  } finally {
    await rm(link, { force: true });
    await restore();
  }
});

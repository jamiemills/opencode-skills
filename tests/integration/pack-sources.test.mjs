// Regression suite: what the packer is allowed to ship and what it leaves behind.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import {
  appendFile,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { delimiter, join } from "node:path";
import test, { after, before } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { list as listRegistry, unregister } from "../../scripts/lib/temp-registry.mjs";
import { cleanup } from "../../scripts/wt-session.mjs";
import { cleanEnv, commitAll, git, makeRepo, pack, run } from "./pack-fixture.mjs";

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
    if (workdir) {
      await rm(workdir, { recursive: true, force: true });
      unregister(workdir, fixture.repo);
    }
  }
});

// The fixture checkout has its own registry, so nothing here touches a real one.
const registered = () => listRegistry(fixture.repo).filter((entry) => entry.kind === "tempdir");
const workdirOf = (stdout) => /^workdir: (\S+)/m.exec(stdout)?.[1];

test("D-20a: a normal pack leaves nothing registered", async () => {
  const result = await pack(fixture.repo);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(registered(), []);
});

test("D-20a: a kept staging directory stays registered", async () => {
  const result = await pack(fixture.repo, "--keep-staging");
  assert.equal(result.status, 0, result.stderr);
  const workdir = workdirOf(result.stdout);
  try {
    assert.match(workdir, /\/tmp\/csm-pack-/);
    assert.deepEqual(
      registered().map((entry) => entry.path),
      [workdir],
    );
  } finally {
    await rm(workdir, { recursive: true, force: true });
    unregister(workdir, fixture.repo);
  }
});

test("D-20a: a library caller takes over an unregistered staging directory", async () => {
  const url = pathToFileURL(source("scripts/pack-bootstrap.mjs"));
  const { packBootstrap } = await import(url.href);
  const { dir } = await packBootstrap();
  try {
    assert.deepEqual(registered(), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// Runs `body` while a real pack is held by a stub npm, at the point where both of
// its directories exist. `kill` kills it outright. However `body` ends, the
// processes, the lock, the registry entries, the directories and the fixture are
// cleaned up.
async function withStalledPack(body) {
  // A stub npm holds the pack at the point where both directories exist.
  const stub = await mkdtemp(join(fixture.sandbox, "stub-"));
  const bin = join(stub, "bin");
  const started = join(stub, "npm-started");
  await mkdir(bin);
  await writeFile(join(bin, "npm"), `#!/bin/sh\n: > "${started}"\nexec sleep 60\n`);
  await chmod(join(bin, "npm"), 0o755);
  const env = { ...cleanEnv(), PATH: `${bin}${delimiter}${process.env.PATH}` };
  const child = spawn(process.execPath, [source("scripts/pack-bootstrap.mjs")], {
    cwd: fixture.repo,
    env,
    stdio: "ignore",
    detached: true,
  });
  const exited = new Promise((done) => child.on("exit", done));
  const kill = async () => {
    // The process group this test started: the packer and its stub npm.
    if (child.exitCode === null && child.signalCode === null) process.kill(-child.pid, "SIGKILL");
    await exited;
  };
  try {
    for (let i = 0; i < 6000 && !existsSync(started); i += 1) await delay(10);
    assert.ok(existsSync(started), "stub npm never ran");
    await body({ kill });
  } finally {
    await kill();
    for (const { path } of registered()) {
      await rm(path, { recursive: true, force: true });
      unregister(path, fixture.repo);
    }
    await rm(source(join("bootstrap", ".pack-lock")), { force: true });
    await restore();
  }
}

function cleanupFixture(options = {}) {
  // Keep the removal traces in the fixture whatever the user's config says.
  process.env.CSM_TRACE_LOG = join(fixture.sandbox, "trace.jsonl");
  return cleanup(fixture.repo, {
    apply: true,
    managedRoot: join(fixture.sandbox, "managed"),
    ...options,
  });
}

test("D-20a: a killed pack leaves registered directories that cleanup reaps", async () => {
  await withStalledPack(async ({ kill }) => {
    await kill();
    const paths = registered().map((entry) => entry.path);
    assert.equal(paths.length, 2, JSON.stringify(paths));
    for (const path of paths) assert.equal(existsSync(path), true, path);
    const report = cleanupFixture();
    assert.deepEqual(report.removed.map((entry) => entry.path).toSorted(), paths.toSorted());
    for (const path of paths) assert.equal(existsSync(path), false, path);
    assert.deepEqual(registered(), []);
  });
});

test("X-D-1: cleanup leaves the directories of a running pack alone", async () => {
  await withStalledPack(async () => {
    const paths = registered().map((entry) => entry.path);
    assert.equal(paths.length, 2, JSON.stringify(paths));
    for (const apply of [false, true]) {
      const report = cleanupFixture({ apply });
      assert.deepEqual(report.removed, []);
      assert.deepEqual(report.refused, []);
      assert.deepEqual(report.skipped.map((entry) => entry.path).toSorted(), paths.toSorted());
      for (const entry of report.skipped) assert.match(entry.reason, /still running/);
    }
    for (const path of paths) assert.equal(existsSync(path), true, path);
    assert.equal(registered().length, 2);
  });
});

test("X-D-1: cleanup keeps a --keep-staging tarball until --remove-kept names it", async () => {
  const result = await pack(fixture.repo, "--keep-staging");
  assert.equal(result.status, 0, result.stderr);
  const workdir = workdirOf(result.stdout);
  const tarball = /^tarball: (.+)$/m.exec(result.stdout)[1];
  const cli = (...args) =>
    run(
      process.execPath,
      [source("scripts/wt-session.mjs"), "cleanup", "--root", fixture.repo, ...args],
      fixture.sandbox,
    );
  try {
    const plain = await cli("--apply");
    assert.equal(plain.status, 0, plain.stderr);
    assert.equal(existsSync(tarball), true, "cleanup removed a kept tarball");
    assert.match(plain.stdout, /skipped tempdir .*kept on purpose.*--remove-kept/);
    const dry = await cli("--remove-kept", workdir);
    assert.match(dry.stdout, /would remove tempdir/);
    assert.equal(existsSync(tarball), true);
    const removed = await cli("--apply", "--remove-kept", workdir);
    assert.equal(removed.status, 0, removed.stdout + removed.stderr);
    assert.equal(existsSync(workdir), false);
    assert.deepEqual(registered(), []);
  } finally {
    await rm(workdir, { recursive: true, force: true });
    unregister(workdir, fixture.repo);
  }
});

test("X-L-4: an output root spelled through a system symlink is accepted", async () => {
  // /tmp is a root-owned system link on macOS and a real directory on Linux.
  const outputRoot = await mkdtemp("/tmp/csm-pack-output-");
  try {
    const result = await pack(fixture.repo, `--output-root=${outputRoot}`);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(join(outputRoot, "payload-index.json")), true);
  } finally {
    await rm(outputRoot, { recursive: true, force: true });
  }
});

test("X-L-4: a user-made symlink in the output root is still refused", async () => {
  const real = join(fixture.sandbox, "output-real");
  const linked = join(fixture.sandbox, "output-linked");
  await mkdir(real);
  await symlink(real, linked);
  const result = await pack(fixture.repo, `--output-root=${join(linked, "out")}`);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /symlinked output root path component/);
  assert.equal(existsSync(join(real, "out")), false, "created a directory through the link");
});

test("X-L-4: a system-link spelling cannot smuggle the output root into the sources", async () => {
  // The fixture lives under TMPDIR, a system-link spelling on macOS.
  const spelled = fixture.repo.replace(/^\/private(?=\/(var|tmp)\/)/, "");
  const result = await pack(fixture.repo, `--output-root=${join(spelled, "csm-scan", "out")}`);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /external to the canonical source root/);
  assert.equal(existsSync(source("csm-scan/out")), false);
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

"use strict";

// Repo-review regressions for scripts/lib/run-lease.mjs (A-07, A-15, J-13b).
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { RUN_LOCK, acquireRunLease } from "../scripts/lib/run-lease.mjs";

const DEAD_PID = 2147483647;
const runId = "run-rr-lease";
const deadLock = () => `${JSON.stringify({ pid: DEAD_PID, token: "dead", runId })}\n`;

async function withDir(body) {
  const dir = await mkdtemp(join(tmpdir(), "csm-rr-lease-"));
  const { error } = console;
  console.error = () => {};
  try {
    await body(dir);
  } finally {
    console.error = error;
    await rm(dir, { recursive: true, force: true });
  }
}

const race = (evidenceDir) =>
  Promise.allSettled(
    Array.from({ length: 4 }, () => acquireRunLease({ evidenceDir, runId, resume: true })),
  );

test("A-07: racing --resume takeovers of a stale lease never yield two holders", async () => {
  for (let trial = 0; trial < 50; trial += 1) {
    await withDir(async (dir) => {
      await writeFile(join(dir, RUN_LOCK), deadLock());
      const won = (await race(dir)).filter((entry) => entry.status === "fulfilled");
      assert.equal(won.length, 1, `trial ${trial}: ${won.length} simultaneous holders`);
      await won[0].value.release();
      assert.deepEqual(await readdir(dir), [], "no lock, marker or temp file is left behind");
    });
  }
});

test("A-07: a takeover marker left by a dead process does not fence later resumes", async () => {
  await withDir(async (dir) => {
    await writeFile(join(dir, RUN_LOCK), deadLock());
    // Simulate a resumer killed mid-takeover: it leaves its marker behind.
    const { takeoverMarkerPath } = await import("../scripts/lib/run-lease.mjs");
    const lockPath = join(dir, RUN_LOCK);
    const marker = takeoverMarkerPath(lockPath, deadLock(), (await stat(lockPath)).ino);
    await writeFile(marker, deadLock());
    const lease = await acquireRunLease({ evidenceDir: dir, runId, resume: true });
    await lease.release();
    assert.deepEqual(await readdir(dir), []);
  });
});

test("A-15: an empty lock left by a crash is refused without --resume and recovered with it", async () => {
  await withDir(async (dir) => {
    await writeFile(join(dir, RUN_LOCK), "");
    await assert.rejects(() => acquireRunLease({ evidenceDir: dir, runId }), /stale lease/);
    const lease = await acquireRunLease({ evidenceDir: dir, runId, resume: true });
    const onDisk = JSON.parse(await readFile(join(dir, RUN_LOCK), "utf8"));
    assert.equal(onDisk.token, lease.claim.token);
    await lease.release();
  });
});

test("A-15: racing --resume takeovers of an empty lock yield one holder", async () => {
  await withDir(async (dir) => {
    await writeFile(join(dir, RUN_LOCK), "");
    const won = (await race(dir)).filter((entry) => entry.status === "fulfilled");
    assert.equal(won.length, 1);
    await won[0].value.release();
  });
});

test("J-13b: release leaves a same-inode lock that carries a different token", async () => {
  await withDir(async (dir) => {
    const lease = await acquireRunLease({ evidenceDir: dir, runId });
    const lockPath = join(dir, RUN_LOCK);
    const before = (await stat(lockPath)).ino;
    const foreign = `${JSON.stringify({ pid: process.pid, token: "someone-else", runId })}\n`;
    await writeFile(lockPath, foreign); // rewrites in place: the inode is unchanged
    assert.equal((await stat(lockPath)).ino, before);
    await lease.release();
    assert.equal(await readFile(lockPath, "utf8"), foreign, "foreign claim must survive");
  });
});

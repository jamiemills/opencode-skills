import assert from "node:assert/strict";
import { lstatSync, readdirSync, readlinkSync } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createArtifactResolver } from "../lib/artifact-resolver/index.mjs";
import * as durable from "../lib/durable-json/index.mjs";
import { digest, loadSchemaRegistry } from "../lib/schema-runtime/index.mjs";

const { O_RDONLY } = (await import("node:fs")).constants;
const schemaRegistry = await loadSchemaRegistry();
const artifactRecord = {
  schema: "csm-artifact/1",
  artifact: {
    artifactId: "art-portability",
    kind: "resolver.portability",
    owner: "csm-test",
    runId: "run-portability",
    digest: digest({ portability: true }),
    createdAt: "2026-08-25T00:00:00.000Z",
    revision: 1,
  },
  contentType: "application/json",
  location: "artifact.json",
  lifecycleStatus: "completed",
};

// Deliberately NOT realpath'd: on macOS os.tmpdir() sits behind /var -> /private/var.
const scratch = () => mkdtemp(join(tmpdir(), "csm-durable-portability-"));
const deadOwner = () =>
  `${JSON.stringify({ pid: 2147483647, token: "dead", createdAt: "2000-01-01T00:00:00.000Z" })}\n`;

function resolver(root) {
  return createArtifactResolver({ root, schemaRegistry, owner: "csm-test", migrationMode: true });
}

test("C-01: durable read, append and lock release work without Linux /proc", async () => {
  const directory = await realpath(await scratch());
  const value = join(directory, "value.json");
  await writeFile(value, '{"ok":true}\n');
  assert.deepEqual(await durable.readDurableJson(value, { root: directory }), { ok: true });
  const log = join(directory, "events.jsonl");
  await durable.appendDurableJsonLine(log, { n: 1 });
  await durable.appendDurableJsonLine(log, { n: 2 });
  assert.equal(await readFile(log, "utf8"), '{"n":1}\n{"n":2}\n');
  const lock = await durable.acquireLock(join(directory, "state.lock"));
  await lock.release();
  assert.deepEqual((await readdir(directory)).toSorted(), ["events.jsonl", "value.json"]);
});

test("C-01: the artifact resolver resolves and discovers regular files", async () => {
  const root = await realpath(await scratch());
  await mkdir(join(root, "nested"));
  await writeFile(join(root, "nested", "artifact.json"), JSON.stringify(artifactRecord));
  const resolved = await resolver(root).resolve("nested/artifact.json");
  assert.equal(resolved.status, "resolved", JSON.stringify(resolved));
  const found = await resolver(root).discover();
  assert.equal(found.status, "resolved", JSON.stringify(found));
  assert.deepEqual(
    found.artifacts.map(({ path }) => path),
    ["nested/artifact.json"],
  );
});

function topLevelSystemSymlink() {
  return readdirSync("/")
    .map((name) => `/${name}`)
    .find((path) => {
      try {
        const info = lstatSync(path);
        return info.isSymbolicLink() && info.uid === 0 && readlinkSync(path).length > 0;
      } catch {
        return false;
      }
    });
}

test("L-04: a root-owned top-level system symlink is tolerated", async (t) => {
  const link = topLevelSystemSymlink();
  if (!link) return t.skip("no top-level system symlink on this host");
  await durable.assertNoSymlinkComponents(join(link, "csm-absent-leaf"), {
    allowMissingLeaf: true,
  });
});

test("L-04: durable JSON and resolver work below the platform temp directory", async () => {
  const directory = await scratch();
  const path = join(directory, "value.json");
  await durable.writeDurableJson(path, { ok: 1 }, { root: directory });
  assert.deepEqual(await durable.readDurableJson(path, { root: directory }), { ok: 1 });
  await writeFile(join(directory, "artifact.json"), JSON.stringify(artifactRecord));
  const resolved = await resolver(directory).resolve("artifact.json");
  assert.equal(resolved.status, "resolved", JSON.stringify(resolved));
});

test("L-04: user-controllable symlinks are still refused at every depth", async () => {
  const directory = await scratch();
  await mkdir(join(directory, "real"));
  await writeFile(join(directory, "real", "value.json"), "{}\n");
  await symlink(join(directory, "real"), join(directory, "dirlink"));
  await symlink(join(directory, "real", "value.json"), join(directory, "leaf.json"));
  for (const path of [join(directory, "dirlink", "value.json"), join(directory, "leaf.json")]) {
    await assert.rejects(() => durable.readDurableJson(path), { code: "symlink" });
    await assert.rejects(() => durable.appendDurableJsonLine(path, {}), { code: "symlink" });
    await assert.rejects(() => durable.acquireLock(path), { code: "symlink" });
  }
  const linkedRoot = await resolver(join(directory, "dirlink")).resolve("value.json");
  assert.equal(linkedRoot.code, "symlink");
});

test("L-04: only root-owned entries of an unwritable filesystem root are trusted", () => {
  const root = { uid: 0, mode: 0o40755 };
  const link = { uid: 0 };
  const trusted = durable.isTrustedSystemSymlink;
  assert.equal(trusted("/tmp", link, root), true);
  assert.equal(trusted("/tmp", { uid: 501 }, root), false);
  assert.equal(trusted("/home/user/link", link, root), false);
  assert.equal(trusted("/tmp", link, { uid: 501, mode: 0o40755 }), false);
  assert.equal(trusted("/tmp", link, { uid: 0, mode: 0o40777 }), false);
});

test("symlink swapped in after validation is refused by the open itself", async () => {
  const directory = await realpath(await scratch());
  await mkdir(join(directory, "real"));
  await writeFile(join(directory, "real", "value.json"), "{}\n");
  await symlink(join(directory, "real"), join(directory, "swapped"));
  await symlink("value.json", join(directory, "real", "leaf.json"));
  for (const path of [
    resolve(directory, "swapped", "value.json"),
    resolve(directory, "real", "leaf.json"),
  ])
    await assert.rejects(() => durable.openContained(path, O_RDONLY), { code: "symlink" });
  const handle = await durable.openContained(join(directory, "real", "value.json"), O_RDONLY);
  assert.equal((await handle.stat()).ino, (await lstat(join(directory, "real", "value.json"))).ino);
  await handle.close();
});

test("C-03: concurrent contenders reclaiming one dead lock yield exactly one holder", async () => {
  const directory = await realpath(await scratch());
  for (let trial = 0; trial < 40; trial += 1) {
    const path = join(directory, `trial-${trial}.lock`);
    await writeFile(path, deadOwner());
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, () => durable.acquireLock(path)),
    );
    const held = results.filter((result) => result.status === "fulfilled");
    assert.equal(held.length, 1, `trial ${trial}: ${held.length} holders`);
    for (const result of results)
      if (result.status === "rejected") assert.equal(result.reason.code, "durable-locked");
    await held[0].value.release();
  }
});

test("C-03: a reclaimer that died holding its ticket does not wedge the lock", async () => {
  const directory = await realpath(await scratch());
  const path = join(directory, "state.lock");
  await writeFile(path, deadOwner());
  await writeFile(await durable.reclaimTicketPath(path, 0), deadOwner());
  const lock = await durable.acquireLock(path);
  await lock.release();
  assert.deepEqual(
    (await readdir(directory)).filter((name) => !name.includes(".abandoned-")),
    [],
  );
});

// Makes chosen identity reads of one path fail with EIO. Only inspectLock stats with `bigint`, so
// the path validation that precedes it is left alone.
function failIdentityReads(t, lockPath, fails) {
  const realLstat = fsp.lstat;
  const injected = { reads: 0, failures: 0 };
  const restore = () => {
    fsp.lstat = realLstat;
    syncBuiltinESMExports();
  };
  t.after(restore);
  fsp.lstat = async (path, options) => {
    if (path === lockPath && options?.bigint && fails((injected.reads += 1))) {
      injected.failures += 1;
      throw Object.assign(new Error("i/o error"), { code: "EIO" });
    }
    return realLstat(path, options);
  };
  syncBuiltinESMExports();
  return { injected, restore };
}

for (const [when, read] of [
  ["on first inspection", 1],
  ["on the re-check under the reclaim ticket", 2],
])
  test(`FU-020: an lstat failure ${when} is not treated as a vanished lock`, async (t) => {
    const directory = await realpath(await scratch());
    const path = join(directory, "state.lock");
    await writeFile(path, deadOwner());
    // A reclaimer that died holding its ticket: its ticket must outlive the failure.
    const predecessor = await durable.reclaimTicketPath(path, 0);
    await writeFile(predecessor, deadOwner());
    const { injected, restore } = failIdentityReads(t, path, (n) => n === read);
    await assert.rejects(() => durable.acquireLock(path), { code: "EIO" });
    restore();
    assert.equal(injected.failures, 1);
    assert.equal(await readFile(path, "utf8"), deadOwner());
    assert.deepEqual(
      (await readdir(directory)).toSorted(),
      ["state.lock", predecessor.slice(directory.length + 1)].toSorted(),
    );
    const lock = await durable.acquireLock(path);
    await lock.release();
  });

test("FU-020: a failed identity read while waiting still reports durable-locked", async (t) => {
  const directory = await realpath(await scratch());
  const path = join(directory, "events.jsonl");
  const lockPath = `${path}.append-lock`;
  const holder = await durable.acquireLock(lockPath);
  t.after(() => holder.release());
  // The clock moves only with identity reads, so each read below is the same one on any machine.
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const failRead = (failing) =>
    failIdentityReads(t, lockPath, (n) => {
      now += 50;
      return n === failing;
    });
  // With no time to wait, read 1 is the attempt itself and read 2 names the holder at the deadline.
  const atDeadline = failRead(2);
  await assert.rejects(() => durable.appendDurableJsonLine(path, {}, { waitMs: 0 }), {
    code: "durable-locked",
  });
  atDeadline.restore();
  assert.equal(atDeadline.injected.failures, 1);

  // Record the holder as stuck, then fail the read that asks whether it is still the same one.
  const waitMs = 200;
  const recording = failRead(0);
  await assert.rejects(() => durable.appendDurableJsonLine(path, {}, { waitMs }), {
    code: "durable-locked",
  });
  recording.restore();
  const stuckCheck = failRead(2);
  await assert.rejects(() => durable.appendDurableJsonLine(path, {}, { waitMs }), {
    code: "durable-locked",
  });
  stuckCheck.restore();
  assert.equal(stuckCheck.injected.failures, 1);
});

test("C-13: an ownerless lock left by a crash ages out by mtime", async () => {
  const directory = await realpath(await scratch());
  const path = join(directory, "state.lock");
  await writeFile(path, "");
  await assert.rejects(() => durable.acquireLock(path, { staleMs: 60_000 }), {
    code: "durable-locked",
  });
  await utimes(path, new Date(0), new Date(0));
  const lock = await durable.acquireLock(path, { staleMs: 60_000 });
  await lock.release();
});

test("C-14: concurrent appends all land", async () => {
  const directory = await realpath(await scratch());
  const path = join(directory, "events.jsonl");
  await Promise.all(
    Array.from({ length: 20 }, (_, n) => durable.appendDurableJsonLine(path, { n })),
  );
  const records = await durable.readJsonLines(path);
  assert.deepEqual(
    records.map(({ n }) => n).toSorted((a, b) => a - b),
    Array.from({ length: 20 }, (_, n) => n),
  );
});

test("C-14: an append waits for a live lock holder, then gives up with durable-locked", async () => {
  const directory = await realpath(await scratch());
  const path = join(directory, "events.jsonl");
  const holder = await durable.acquireLock(`${path}.append-lock`);
  await assert.rejects(() => durable.appendDurableJsonLine(path, { n: 0 }, { waitMs: 50 }), {
    code: "durable-locked",
  });
  const pending = durable.appendDurableJsonLine(path, { n: 1 });
  setTimeout(() => holder.release(), 100);
  await pending;
  assert.equal(await readFile(path, "utf8"), '{"n":1}\n');
});

test("C-14: an append never concatenates onto a torn tail", async () => {
  const directory = await realpath(await scratch());
  const path = join(directory, "torn.jsonl");
  const torn = '{"n":1}\n{"n":2';
  await writeFile(path, torn);
  await assert.rejects(() => durable.appendDurableJsonLine(path, { n: 3 }), {
    code: "partial-tail",
  });
  assert.equal(await readFile(path, "utf8"), torn);
  assert.deepEqual(await durable.readJsonLines(path, { recoverPartialTail: true }), [{ n: 1 }]);
});

test("C-12b: a refused exclusive write leaves no copy of the rejected content", async () => {
  const directory = await realpath(await scratch());
  const path = join(directory, "value.txt");
  await durable.atomicWrite(path, "secret-content", { exclusive: true });
  await assert.rejects(() => durable.atomicWrite(path, "secret-content", { exclusive: true }), {
    code: "EEXIST",
  });
  assert.deepEqual(await readdir(directory), ["value.txt"]);
});

// The limit for a wait that must succeed. By then no stuck holder is recorded, so the limit only has
// to be long enough: a loaded machine can take several times the delay before the holder releases.
const PATIENT_WAIT_MS = 5000;

test("C-14: appends behind a stuck lock share one wait instead of each waiting", async (t) => {
  const directory = await realpath(await scratch());
  const path = join(directory, "events.jsonl");
  const lockPath = `${path}.append-lock`;
  const waitMs = 400;
  const stuck = await durable.acquireLock(lockPath);
  // Every lock attempt links one claim onto the lock path, so links count attempts. The clock moves
  // only with those attempts, so the counts do not depend on how fast the machine is.
  let now = Date.now();
  const clock = t.mock.method(Date, "now", () => now);
  const realLink = fsp.link;
  const restore = () => {
    clock.mock.restore();
    fsp.link = realLink;
    syncBuiltinESMExports();
  };
  t.after(restore);
  let attempts = 0;
  fsp.link = async (source, target) => {
    if (target === lockPath) {
      attempts += 1;
      now += waitMs / 4;
    }
    return realLink(source, target);
  };
  syncBuiltinESMExports();
  const perAppend = [];
  for (let n = 0; n < 8; n += 1) {
    attempts = 0;
    await assert.rejects(() => durable.appendDurableJsonLine(path, { n }, { waitMs }), {
      code: "durable-locked",
    });
    perAppend.push(attempts);
  }
  restore();
  assert.ok(perAppend[0] > 1, `the first append did not wait: ${perAppend}`);
  assert.deepEqual(perAppend.slice(1), [1, 1, 1, 1, 1, 1, 1], `attempts per append: ${perAppend}`);
  // Once the stuck holder is gone, appends land again and a new holder is waited for.
  await stuck.release();
  await durable.appendDurableJsonLine(path, { n: 8 }, { waitMs });
  const next = await durable.acquireLock(`${path}.append-lock`);
  setTimeout(() => next.release(), 100);
  await durable.appendDurableJsonLine(path, { n: 9 }, { waitMs: PATIENT_WAIT_MS });
  assert.equal(await readFile(path, "utf8"), '{"n":8}\n{"n":9}\n');
});

test("C-14: a new live holder is waited for even if the stuck one never freed an append", async () => {
  const directory = await realpath(await scratch());
  const path = join(directory, "events.jsonl");
  // Both appends use the same limit: the record of a stuck holder is only consulted by an append
  // that waits no longer than the one that recorded it. The limit is far above the 50 ms the new
  // holder keeps the lock, because one retry on a loaded machine can take longer than that.
  const waitMs = 2000;
  const stuck = await durable.acquireLock(`${path}.append-lock`);
  await assert.rejects(() => durable.appendDurableJsonLine(path, { n: 0 }, { waitMs }), {
    code: "durable-locked",
  });
  await stuck.release();
  const next = await durable.acquireLock(`${path}.append-lock`);
  setTimeout(() => next.release(), 50);
  await durable.appendDurableJsonLine(path, { n: 1 }, { waitMs });
  assert.equal(await readFile(path, "utf8"), '{"n":1}\n');
});

test("C-14: an unserialisable value rejects the append instead of throwing", async () => {
  const directory = await realpath(await scratch());
  const circular = {};
  circular.self = circular;
  const pending = durable.appendDurableJsonLine(join(directory, "events.jsonl"), circular);
  await assert.rejects(pending, TypeError);
});

test("C-14: a short write is rolled back so later appends still land", async () => {
  const directory = await realpath(await scratch());
  const path = join(directory, "events.jsonl");
  await durable.appendDurableJsonLine(path, { n: 1 });
  const probe = await open(path, "r");
  const prototype = Object.getPrototypeOf(probe);
  await probe.close();
  const { writeFile: realWrite } = prototype;
  prototype.writeFile = async function (data) {
    if (data !== '{"n":2}\n') return realWrite.call(this, data);
    await realWrite.call(this, data.slice(0, 4));
    throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
  };
  try {
    await assert.rejects(() => durable.appendDurableJsonLine(path, { n: 2 }), { code: "ENOSPC" });
  } finally {
    prototype.writeFile = realWrite;
  }
  await durable.appendDurableJsonLine(path, { n: 3 });
  assert.equal(await readFile(path, "utf8"), '{"n":1}\n{"n":3}\n');
});

test("discovery reports a symlink swapped in while walking as 'symlink'", async () => {
  const root = await realpath(await scratch());
  await mkdir(join(root, "nested", "inner"), { recursive: true });
  const realOpen = fsp.open;
  let swapped = false;
  fsp.open = async (path, ...rest) => {
    if (!swapped && path === join(root, "nested", "inner")) {
      swapped = true;
      await rename(join(root, "nested"), join(root, "moved"));
      await symlink(join(root, "moved"), join(root, "nested"));
    }
    return realOpen(path, ...rest);
  };
  syncBuiltinESMExports();
  try {
    const found = await resolver(root).discover();
    assert.equal(swapped, true);
    assert.equal(found.code, "symlink", JSON.stringify(found));
  } finally {
    fsp.open = realOpen;
    syncBuiltinESMExports();
  }
});

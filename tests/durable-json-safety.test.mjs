import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  appendDurableJsonLine,
  acquireLock,
  atomicWrite,
  readDurableJson,
  readJsonLines,
  writeDurableJson,
} from "../lib/durable-json/index.mjs";

async function root() {
  return mkdtemp(join(tmpdir(), "csm-durable-json-"));
}

test("durable JSON rejects duplicate keys and symlink components", async () => {
  const directory = await root();
  const path = join(directory, "value.json");
  await writeFile(path, '{"value":1,"value":2}\n');
  await assert.rejects(() => readDurableJson(path), SyntaxError);
  await symlink(directory, join(directory, "link"));
  await assert.rejects(() => readDurableJson(join(directory, "link", "value.json")), {
    code: "symlink",
  });
});

test("durable paths reject symlinked ancestors before missing parents are created", async () => {
  const directory = await root();
  const target = await root();
  await symlink(target, join(directory, "ancestor"));
  await assert.rejects(
    () => writeDurableJson(join(directory, "ancestor", "missing", "value.json"), { ok: true }),
    { code: "symlink" },
  );
});

test("atomic replacement preserves the complete prior artifact after a failed exclusive write", async () => {
  const directory = await root();
  const path = join(directory, "state.json");
  await writeDurableJson(path, { version: 1 });
  await assert.rejects(
    () => atomicWrite(path, '{"version":2}\n', { exclusive: true, root: directory }),
    { code: "EEXIST" },
  );
  assert.deepEqual(await readDurableJson(path, { root: directory }), { version: 1 });
  assert.match(await readFile(path, "utf8"), /version/);
});

test("locks serialize hostile same-user writers and release only their owner", async () => {
  const directory = await root();
  const path = join(directory, "state.lock");
  const first = await acquireLock(path);
  await assert.rejects(() => acquireLock(path), { code: "durable-locked" });
  await first.release();
  const second = await acquireLock(path);
  await second.release();
});

test("lock release cannot remove a replacement owner", async () => {
  const directory = await root();
  const path = join(directory, "state.lock");
  const first = await acquireLock(path);
  await rename(path, `${path}.old`);
  await writeFile(
    path,
    `${JSON.stringify({ token: "replacement", createdAt: new Date().toISOString() })}\n`,
  );
  await assert.rejects(() => first.release(), { code: "lock-ownership" });
  assert.match(await readFile(path, "utf8"), /replacement/);
});

test("stale locks with dead owners are archived and replaced", async () => {
  const directory = await root();
  const path = join(directory, "state.lock");
  await writeFile(
    path,
    `${JSON.stringify({ pid: 2147483647, token: "stale", createdAt: "2000-01-01T00:00:00.000Z" })}\n`,
  );
  const owner = await acquireLock(path, { staleMs: 1 });
  assert.notEqual(owner.token, "stale");
  await owner.release();
});

test("JSONL recovery detects partial tails and duplicate identities", async () => {
  const directory = await root();
  const partial = join(directory, "partial.jsonl");
  await writeFile(partial, '{"id":"one"}\n{"id":"two"');
  await assert.rejects(() => readJsonLines(partial, { identity: (value) => value.id }), {
    code: "partial-tail",
  });
  const duplicate = join(directory, "duplicate.jsonl");
  await writeFile(duplicate, '{"id":"one"}\n{"id":"one"}\n');
  await assert.rejects(() => readJsonLines(duplicate, { identity: (value) => value.id }), {
    code: "duplicate-identity",
  });
});

test("JSONL recovery with recoverPartialTail returns clean records and reports the torn tail", async () => {
  const directory = await root();
  const path = join(directory, "torn.jsonl");
  await writeFile(path, '{"id":"one"}\n{"id":"two"}\n{"id":"three"}');
  const tails = [];
  const records = await readJsonLines(path, {
    identity: (value) => value.id,
    recoverPartialTail: true,
    onPartialTail: (tail) => tails.push(tail),
  });
  assert.deepEqual(records, [{ id: "one" }, { id: "two" }]);
  assert.deepEqual(tails, ['{"id":"three"}']);
});

test("shared durable JSONL append produces a recovered complete record", async () => {
  const directory = await root();
  const path = join(directory, "events.jsonl");
  await appendDurableJsonLine(path, { id: "one", value: 1 });
  await appendDurableJsonLine(path, { id: "two", value: 2 });
  assert.deepEqual(await readJsonLines(path, { identity: (value) => value.id }), [
    { id: "one", value: 1 },
    { id: "two", value: 2 },
  ]);
});

for (const [kind, plant] of [
  ["an unreadable lock", (lock) => writeFile(lock, "{}", { mode: 0 })],
  ["a directory in the lock's place", (lock) => mkdir(lock)],
])
  test(`C-14: ${kind} costs one full wait, not one per append`, async (t) => {
    if (kind === "an unreadable lock" && process.getuid?.() === 0)
      return t.skip("root can read any file");
    const directory = await root();
    t.after(() => rm(directory, { recursive: true, force: true }));
    const path = join(directory, "journal.jsonl");
    const lock = `${path}.append-lock`;
    await plant(lock);
    const waitMs = 3000;
    const elapsed = async () => {
      const started = Date.now();
      await assert.rejects(() => appendDurableJsonLine(path, {}, { waitMs }), {
        code: "durable-locked",
      });
      return Date.now() - started;
    };
    assert.ok((await elapsed()) >= waitMs);
    for (let index = 0; index < 2; index += 1) assert.ok((await elapsed()) < waitMs * 0.75);

    // A different holder in its place is waited for again.
    await rm(lock, { recursive: true, force: true });
    const holder = await acquireLock(lock);
    const released = new Promise((done) => setTimeout(() => done(holder.release()), 200));
    await appendDurableJsonLine(path, { ok: true }, { waitMs });
    await released;
    assert.deepEqual(await readJsonLines(path), [{ ok: true }]);
  });

// Runs `operation` through the Linux branch of openContained, on any host. With `swap`, the parent
// directory becomes a symlink to `victim` just before the first open of a matching path, which is
// after the module has validated it. Off Linux there is no /proc, so the kernel's name for a handle
// is taken from the path at the moment it was opened.
async function asLinux(t, operation, swap) {
  const realPlatform = Object.getOwnPropertyDescriptor(process, "platform");
  const realOpen = fsp.open;
  const realReadlink = fsp.readlink;
  const opened = new Map();
  let swapped = false;
  const restore = () => {
    Object.defineProperty(process, "platform", realPlatform);
    fsp.open = realOpen;
    fsp.readlink = realReadlink;
    syncBuiltinESMExports();
  };
  t.after(restore);
  fsp.open = async (path, ...rest) => {
    if (swap && !swapped && swap.matches(String(path))) {
      swapped = true;
      await rename(swap.parent, `${swap.parent}.moved`);
      await symlink(swap.victim, swap.parent);
    }
    const handle = await realOpen(path, ...rest);
    opened.set(`/proc/self/fd/${handle.fd}`, realpathSync(path));
    return handle;
  };
  if (realPlatform.value !== "linux")
    fsp.readlink = async (path, ...rest) => opened.get(path) ?? realReadlink(path, ...rest);
  Object.defineProperty(process, "platform", { ...realPlatform, value: "linux" });
  syncBuiltinESMExports();
  try {
    await operation();
    if (swap) assert.equal(swapped, true, "the parent directory was never swapped");
  } finally {
    restore();
  }
}

const writers = [
  ["atomicWrite", "state.json", ".tmp-", (path) => atomicWrite(path, "content\n")],
  ["appendDurableJsonLine", "events.jsonl", "", (path) => appendDurableJsonLine(path, { n: 1 })],
  ["acquireLock", "state.lock", ".claim-", async (path) => (await acquireLock(path)).release()],
];

for (const [name, file, suffix, write] of writers)
  test(`FU-022: on Linux ${name} writes nothing through a directory swapped in before the open`, async (t) => {
    const directory = await realpath(await root());
    t.after(() => rm(directory, { recursive: true, force: true }));
    const parent = join(directory, "parent");
    const victim = join(directory, "victim");
    await mkdir(parent);
    await mkdir(victim);
    const path = join(parent, file);
    const matches = (candidate) =>
      suffix ? candidate.startsWith(`${path}${suffix}`) : candidate === path;

    // The same operation succeeds through the Linux branch when nothing is swapped.
    await asLinux(t, () => write(path));
    await asLinux(t, () => assert.rejects(() => write(path), { code: "symlink" }), {
      parent,
      victim,
      matches,
    });
    for (const entry of await readdir(victim))
      assert.equal(await readFile(join(victim, entry), "utf8"), "", `${entry} has content`);
  });

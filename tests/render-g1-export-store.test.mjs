// X-C-3: a failed or interrupted export leaves no rendered content behind.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import {
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { DisposableExportStore } from "../lib/publication/index.mjs";

const HOUR = 60 * 60 * 1000;
const request = (extra = {}) => ({
  sourceDigest: `sha256:${"a".repeat(64)}`,
  schema: { id: "csm-artifact/1", revision: 1 },
  mediaType: "text/markdown",
  content: "rendered content",
  ...extra,
});

function store(t, options = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "csm-export-g1-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, exports: new DisposableExportStore({ root, ttlMs: HOUR, ...options }) };
}

const everything = (root) => readdirSync(root, { recursive: true }).toSorted();
const files = (root) => everything(root).filter((path) => statSync(join(root, path)).isFile());

test("X-XREQ1-5: an unusable ttlMs is refused before anything is written", async (t) => {
  const { root, exports } = store(t);
  for (const ttlMs of [Number.NaN, Infinity, -Infinity, "1000", null, 8.64e15, 3e14]) {
    await assert.rejects(
      () => exports.put(request({ ttlMs })),
      { code: "invalid-ttl", message: /ttlMs/ },
      String(ttlMs),
    );
    assert.deepEqual(everything(root), [], String(ttlMs));
  }
  const stored = await exports.put(request({ ttlMs: -1 }));
  assert.ok(Date.parse(stored.expiresAt) <= Date.now(), "a past expiry is still valid");
});

test("X-C-3: a failed metadata write reports its own error and leaves nothing", async (t) => {
  const { root, exports } = store(t);
  // The schema id is read once more while the metadata is serialised.
  const schema = {
    revision: 1,
    get id() {
      if (/writeDurableJson/.test(new Error().stack)) throw new Error("ORIGINAL metadata failure");
      return "csm-artifact/1";
    },
  };
  await assert.rejects(() => exports.put(request({ schema })), /ORIGINAL metadata failure/);
  assert.deepEqual(everything(root), []);
});

test("X-C-3: a failed output write keeps no copy of the content", async (t) => {
  const { root, exports } = store(t);
  // A full disk, injected at the publishing step, after the temporary is written.
  t.mock.method(fs, "link", async () => {
    throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  await assert.rejects(() => exports.put(request()), { code: "ENOSPC" });
  assert.deepEqual(everything(root), []);
});

test("X-C-3: cleanup removes old orphans and keeps fresh ones", async (t) => {
  const { root, exports } = store(t);
  const { path } = await exports.put(request());
  rmSync(`${path}.meta`);
  const directory = dirname(path);
  const leftovers = [
    "output.tmp-1-aaaa",
    "output.tmp-1-bbbb.quarantine",
    "output.meta.tmp-1-cccc.quarantine",
  ].map((name) => join(directory, name));
  for (const file of leftovers) writeFileSync(file, "rendered content");

  await exports.cleanup();
  assert.equal(files(root).length, 4, "fresh or in-progress files stay");

  const old = new Date(Date.now() - 2 * HOUR);
  for (const file of [path, ...leftovers]) utimesSync(file, old, old);
  assert.equal(await exports.cleanup(), 1);
  assert.deepEqual(files(root), []);
});

test("X-C-3: cleanup leaves a live export and unrelated files alone", async (t) => {
  const { root, exports } = store(t);
  const { path, key } = await exports.put(request({ ttlMs: 10 * HOUR }));
  writeFileSync(join(dirname(path), "notes.txt"), "not ours");
  const old = new Date(Date.now() - 2 * HOUR);
  for (const file of files(root)) utimesSync(join(root, file), old, old);
  assert.equal(await exports.cleanup(), 0);
  assert.equal((await exports.get(key)).content.toString(), "rendered content");
  assert.equal(files(root).length, 3);
});

test("X-C-3: a repeated put protects an old orphan output from cleanup", async (t) => {
  const { exports } = store(t);
  const { path, key } = await exports.put(request());
  rmSync(`${path}.meta`);
  const old = new Date(Date.now() - 2 * HOUR);
  utimesSync(path, old, old);
  await exports.put(request());
  assert.ok(Date.now() - statSync(path).mtimeMs < HOUR);
  assert.ok(await exports.get(key));
});

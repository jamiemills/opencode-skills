// The replay runner packs a tarball per run; it must not leave that behind.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const root = resolve(import.meta.dirname, "..", "..");

test("D-20b: a fixture-mode registry replay removes its pack staging directory", async () => {
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [join(root, "scripts", "replay-registry.mjs"), "--fixture"],
    { cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: 600_000 },
  );
  assert.match(stdout, /^FIXTURE SELF-TEST: PASS/m);
  const tarball = /--package=file:([^"]+\.tgz)/.exec(stdout)?.[1];
  assert.ok(tarball, "transcript must name the packed tarball");
  const staging = dirname(tarball);
  try {
    assert.equal(existsSync(staging), false, `staging directory leaked: ${staging}`);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
});

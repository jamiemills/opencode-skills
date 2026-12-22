import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { freshSessionsRoot, removeRoot } from "./helpers/env.mjs";

// On macOS tmpdir() lives under /var (and /tmp), root-owned links directly
// under "/". Those must be accepted; user-created symlinks must not.
const root = await freshSessionsRoot("csm-browse-syslink-");
const security = await import("../../lib/security.mjs");

after(async () => {
  await removeRoot(root);
});

for (const base of [tmpdir(), "/tmp"]) {
  test(`runtime root under ${base} is usable through trusted system links`, async () => {
    const dir = await mkdtemp(join(base, "csm-browse-syslink-"));
    try {
      const runtime = join(dir, "runtime");
      await security.validateRuntimeRootSelection(runtime);
      await security.prepareRuntimeRoot(runtime);
      const file = join(runtime, "s", "state");
      await security.ensurePrivateDir(join(runtime, "s"));
      await security.secureWrite(file, "ok");
      await security.ensurePrivateFile(file);
      assert.equal(await readFile(file, "utf8"), "ok");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}

test("a user-created symlink ancestor is still refused", async () => {
  await mkdir(join(root, "real"), { mode: 0o700 });
  await symlink(join(root, "real"), join(root, "link"));
  await assert.rejects(security.secureWrite(join(root, "link", "f"), "x"), /ancestor/);
  await assert.rejects(security.ensurePrivateDir(join(root, "link", "d")), /ancestor|symlink/);
  assert.throws(() => security.assertRuntimeRoot(join(root, "link", "d")), /runtime root/);
});

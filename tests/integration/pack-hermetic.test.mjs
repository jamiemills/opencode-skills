// J-11 regression: the suites that pack must not rewrite the checkout's
// committed mirror, even when that mirror is stale.
import assert from "node:assert/strict";
import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { commitAll, git, makeRepo, run } from "./pack-fixture.mjs";

test("J-11: running the packing suites leaves a stale committed mirror untouched", async () => {
  const fixture = await makeRepo();
  try {
    await appendFile(join(fixture.repo, "csm-build", "lib", "state.mjs"), "// stale mirror\n");
    await commitAll(fixture.repo);
    for (const suite of ["tests/bootstrap-trust.test.mjs", "tests/offline/offline.test.mjs"]) {
      const result = await run(
        process.execPath,
        ["--test", "--test-reporter=tap", suite],
        fixture.repo,
      );
      assert.match(result.stdout, /^# tests [1-9]/m, `${suite} did not run: ${result.stderr}`);
      const status = await git(fixture.repo, "status", "--porcelain", "--", "bootstrap");
      assert.equal(status.stdout, "", `${suite} rewrote tracked files`);
    }
  } finally {
    await fixture.remove();
  }
});

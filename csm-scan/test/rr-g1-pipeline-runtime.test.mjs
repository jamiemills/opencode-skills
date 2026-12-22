// Retry configuration (F-13), locale independence (F-16) and the command
// timeout (X-F-4).
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { defaultRunner } from "../lib/scan/shared/command.mjs";
import { SCRIPT, temp } from "./helpers/rr-g1-pipeline.mjs";

const envelope = (skill) =>
  JSON.stringify({ schema: "csm-skills-config/1", version: 1, skills: { "csm-scan": skill } });

// An empty `.git` leaves the git dimension at coverage 0, which is retried.
function retrying(t, { user = null, project = null } = {}) {
  const repo = temp(t, {
    "a.py": "x = 1\n",
    ...(project ? { ".csm-skills.json": envelope(project) } : {}),
  });
  mkdirSync(join(repo, ".git"));
  const xdg = temp(t, user ? { "csm/skills.json": envelope(user) } : {});
  const run = spawnSync("node", [SCRIPT, "--out", join(temp(t), "o.json")], {
    cwd: repo,
    encoding: "utf8",
    env: { ...process.env, XDG_CONFIG_HOME: xdg },
  });
  return { ...run, retries: (run.stdout.match(/\[CSM\] retrying /g) ?? []).length };
}

test("F-13 the configured maxRetries changes the retry count", (t) => {
  assert.equal(retrying(t).retries, 2);
  assert.equal(retrying(t, { user: { maxRetries: 0 } }).retries, 0);
  assert.equal(retrying(t, { user: { maxRetries: 4 } }).retries, 4);
  assert.equal(retrying(t, { project: { maxRetries: 1 } }).retries, 1);
});

test("F-13 an invalid maxRetries fails with a clear error", (t) => {
  const run = retrying(t, { user: { maxRetries: 9 } });
  assert.equal(run.status, 2);
  assert.match(run.stderr, /invalid configuration.*csm-scan.*maxRetries/s);
});

test("F-16 the artifact digest does not depend on the locale", (t) => {
  // Swedish collation puts "ö" after "z"; English puts it beside "o".
  const repo = temp(t, {
    "package.json": JSON.stringify({
      scripts: { "z-check": "npm audit", "ö-check": "npm audit" },
    }),
  });
  const digest = (locale) => {
    const out = join(temp(t), "o.json");
    execFileSync("node", [SCRIPT, "--out", out], {
      cwd: repo,
      env: { ...process.env, LC_ALL: locale, LANG: locale, XDG_CONFIG_HOME: repo },
    });
    return JSON.parse(readFileSync(out, "utf8")).payload.artifactDigest;
  };
  assert.equal(digest("sv_SE.UTF-8"), digest("en_US.UTF-8"));
});

test("F-16 no locale-dependent comparison remains in the library", () => {
  const lib = join(dirname(fileURLToPath(import.meta.url)), "../lib");
  const found = readdirSync(lib, { recursive: true })
    .filter((path) => path.endsWith(".mjs"))
    .filter((path) => readFileSync(join(lib, path), "utf8").includes("localeCompare("));
  assert.deepEqual(found, []);
});

for (const [label, script] of [
  ["a child that is still running", "sleep 20 & sleep 20"],
  ["a child that already exited 0", "sleep 20 & echo partial"],
]) {
  test(`X-F-4 a grandchild holding the pipe does not extend the timeout: ${label}`, async () => {
    const started = Date.now();
    await assert.rejects(
      defaultRunner.run("/bin/sh", ["-c", script], {
        cwd: "/",
        env: { PATH: "/usr/bin:/bin" },
        timeout: 200,
      }),
      { killed: true },
    );
    // 200 ms timeout plus the 2 s grace period, with room for a loaded host.
    assert.ok(Date.now() - started < 12_000);
  });
}

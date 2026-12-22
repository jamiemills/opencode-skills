// Regression tests for the command broker: untrusted git configuration (F-01)
// and truncated output reported as success after a late timeout (L-03).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { commandBroker, defaultRunner } from "../lib/scan/shared/command.mjs";

const IDENTITY = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid"];

function git(cwd, args, input) {
  return execFileSync("git", [...IDENTITY, ...args], { cwd, input, encoding: "utf8" });
}

// A repository plus a hook that leaves a marker file when anything runs it.
function hostileFixture(t) {
  const base = mkdtempSync(join(tmpdir(), "rr-shared-cmd-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const repo = join(base, "repo");
  mkdirSync(repo);
  const marker = join(base, "PWNED");
  const hook = join(base, "hook.sh");
  writeFileSync(hook, `#!/bin/sh\necho ran >> "${marker}"\nexit 1\n`);
  chmodSync(hook, 0o755);
  git(repo, ["init", "-q", "-b", "main"]);
  writeFileSync(join(repo, "a.txt"), "a\n");
  git(repo, ["add", "a.txt"]);
  git(repo, ["commit", "-q", "-m", "init"]);
  return { repo, marker, hook };
}

const GIT_IDS = [
  "git:rev-parse-toplevel",
  "git:rev-parse-abbrev-head",
  "git:ls-files",
  "git:log-oneline-50",
  "git:branch-list",
  "git:shortlog-summary",
];

async function runAll(cwd) {
  for (const id of GIT_IDS) await commandBroker.execute(id, { cwd });
}

test("F-01 a repository-configured fsmonitor program is never executed", async (t) => {
  const { repo, marker, hook } = hostileFixture(t);
  git(repo, ["config", "core.fsmonitor", hook]);
  await runAll(repo);
  assert.equal(existsSync(marker), false, "core.fsmonitor program ran during the scan");
});

test("F-01 log.showSignature cannot run a repository-configured gpg program", async (t) => {
  const { repo, marker, hook } = hostileFixture(t);
  const [header, message] = git(repo, ["cat-file", "commit", "HEAD"]).split("\n\n");
  const signature = [
    "gpgsig -----BEGIN PGP SIGNATURE-----",
    " ",
    " not-a-signature",
    " -----END PGP SIGNATURE-----",
  ].join("\n");
  const signed = git(
    repo,
    ["hash-object", "-t", "commit", "-w", "--stdin"],
    `${header}\n${signature}\n\n${message}`,
  ).trim();
  git(repo, ["update-ref", "refs/heads/main", signed]);
  git(repo, ["config", "log.showSignature", "true"]);
  git(repo, ["config", "gpg.program", hook]);
  await runAll(repo);
  assert.equal(existsSync(marker), false, "gpg.program ran during the scan");
});

test("F-01 an embedded bare repository committed into a checkout is refused", async (t) => {
  const { repo, marker, hook } = hostileFixture(t);
  const demo = join(repo, "examples", "demo");
  mkdirSync(join(demo, "objects"), { recursive: true });
  mkdirSync(join(demo, "refs", "heads"), { recursive: true });
  writeFileSync(join(demo, "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(
    join(demo, "config"),
    `[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = .\n\tfsmonitor = ${hook}\n`,
  );
  const listed = await commandBroker.execute("git:ls-files", { cwd: demo });
  assert.equal(existsSync(marker), false, "the embedded repository's program ran");
  assert.equal(listed.ok, false, "implicit bare repository discovery must be refused");
});

test("L-03 output is not truncated when the timeout fires after the child exited", async () => {
  const pending = defaultRunner.run("/bin/sh", ["-c", "seq 1 3000"], {
    cwd: tmpdir(),
    env: { PATH: "/usr/bin:/bin" },
    timeout: 200,
    outputPolicy: { maxBytes: 1024 * 1024, encoding: "utf8" },
  });
  // Block the event loop past the timeout, as the synchronous scanners do.
  const start = Date.now();
  while (Date.now() - start < 800);
  const outcome = await pending;
  assert.equal(outcome.stdout.trimEnd().split("\n").length, 3000);
});

test("L-03 a child that outlives its timeout is still killed and reported", async () => {
  await assert.rejects(
    defaultRunner.run("/bin/sh", ["-c", "exec sleep 30"], {
      cwd: tmpdir(),
      env: { PATH: "/usr/bin:/bin" },
      timeout: 100,
      outputPolicy: { maxBytes: 1024, encoding: "utf8" },
    }),
    (error) => error.killed === true,
  );
});

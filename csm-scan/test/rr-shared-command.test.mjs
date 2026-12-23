// Regression tests for the command broker: untrusted git configuration (F-01)
// and truncated output reported as success after a late timeout (L-03).
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  commandBroker,
  createCommandBroker,
  defaultRunner,
  hasUnsafeIgnoreFile,
} from "../lib/scan/shared/command.mjs";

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

// X-F-1: rg reads ignore files itself and without a bound.
const SCAN = fileURLToPath(new URL("../scripts/scan.mjs", import.meta.url));
const mkfifo = (path) => execFileSync("mkfifo", [path]);

function ignoreFixture(t) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "rr-shared-ignore-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const repo = join(base, "repo");
  mkdirSync(join(repo, "sub"), { recursive: true });
  git(repo, ["init", "-q"]);
  writeFileSync(join(repo, "sub", "a.py"), "x = 1\n");
  writeFileSync(join(repo, "hidden.py"), "y = 1\n");
  return { base, repo };
}

// Records rg's arguments without starting it, so nothing can be read.
async function rgArgs(cwd, id = "rg:files") {
  let seen;
  const broker = createCommandBroker({
    runner: async (_executable, argv) => {
      seen = argv;
      return { status: 1, stdout: "", stderr: "" };
    },
  });
  const result = await broker.execute(id, { cwd, pattern: "x" });
  return { argv: seen, unread: result.ignoreRulesUnread === true };
}

const UNSAFE = [
  ["a FIFO .gitignore", ({ repo }) => mkfifo(join(repo, ".gitignore"))],
  ["a nested FIFO .gitignore", ({ repo }) => mkfifo(join(repo, "sub", ".gitignore"))],
  [
    "a .gitignore linked to a device",
    ({ repo }) => symlinkSync("/dev/zero", join(repo, ".gitignore")),
  ],
  [
    "a nested .gitignore linked to a FIFO",
    ({ base, repo }) => {
      mkfifo(join(base, "pipe"));
      symlinkSync(join(base, "pipe"), join(repo, "sub", ".gitignore"));
    },
  ],
  [
    "a .gitignore linked outside the repository",
    ({ base, repo }) => {
      writeFileSync(join(base, "outside"), "*.log\n");
      symlinkSync(join(base, "outside"), join(repo, ".gitignore"));
    },
  ],
  [
    "an oversized .gitignore",
    ({ repo }) => writeFileSync(join(repo, ".gitignore"), "a\n".repeat(600_000)),
  ],
  [
    "a FIFO .git/info/exclude",
    ({ repo }) => {
      rmSync(join(repo, ".git", "info", "exclude"), { force: true });
      mkdirSync(join(repo, ".git", "info"), { recursive: true });
      mkfifo(join(repo, ".git", "info", "exclude"));
    },
  ],
];

for (const [label, plant] of UNSAFE) {
  test(`X-F-1 rg is told not to read ${label}`, async (t) => {
    const fixture = ignoreFixture(t);
    plant(fixture);
    for (const id of ["rg:files", "rg:json"]) {
      const { argv, unread } = await rgArgs(fixture.repo, id);
      assert.ok(argv.includes("--no-ignore-vcs"), id);
      assert.ok(!argv.slice(argv.indexOf("--") + 1 || argv.length).includes("--no-ignore-vcs"));
      assert.ok(unread, id);
    }
  });
}

test("X-F-1 ordinary ignore files are still read", async (t) => {
  const { repo } = ignoreFixture(t);
  writeFileSync(join(repo, "rules"), "hidden.py\n");
  symlinkSync("rules", join(repo, ".gitignore"));
  writeFileSync(join(repo, "sub", ".gitignore"), "*.log\n");
  writeFileSync(join(repo, "sub", "b.log"), "l\n");
  const { argv, unread } = await rgArgs(repo);
  assert.ok(!argv.includes("--no-ignore-vcs"));
  assert.equal(unread, false);
  const listed = await commandBroker.execute("rg:files", { cwd: repo });
  assert.deepEqual(listed.stdout.trim().split("\n").toSorted(), ["rules", "sub/a.py"]);
});

test("X-F-1 a search that hits its bound takes the safe route", (t) => {
  const { repo } = ignoreFixture(t);
  assert.equal(hasUnsafeIgnoreFile(repo), false);
  assert.equal(hasUnsafeIgnoreFile(repo, 1), true);
});

// Runs the CLI in its own process group and kills the group if it is slow or
// any process in it grows past a small limit, so /dev/zero cannot harm the host.
function guardedScan(repo, out, { seconds = 60, maxKb = 700_000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCAN, "--repos", repo, "--out", out], {
      detached: true,
      stdio: "ignore",
    });
    let killed = null;
    const kill = (reason) => {
      killed = reason;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {}
    };
    const started = Date.now();
    const timer = setInterval(() => {
      const rows = execFileSync("ps", ["-A", "-o", "pgid=,rss="], { encoding: "utf8" });
      for (const row of rows.split("\n")) {
        const [group, rss] = row.trim().split(/\s+/).map(Number);
        if (group === child.pid && rss > maxKb) kill(`memory ${rss} KB`);
      }
      if (Date.now() - started > seconds * 1000) kill("timeout");
    }, 100);
    child.on("exit", (status) => {
      clearInterval(timer);
      resolve({ status, killed, ms: Date.now() - started });
    });
  });
}

for (const [label, plant] of UNSAFE.slice(0, 4)) {
  test(`X-F-1 the CLI scans a repository with ${label}`, async (t) => {
    const fixture = ignoreFixture(t);
    plant(fixture);
    const out = join(fixture.base, "NORMS.json");
    const run = await guardedScan(fixture.repo, out);
    assert.equal(run.killed, null);
    assert.equal(run.status, 0);
    // The broken rg run cost its whole 30 s timeout.
    assert.ok(run.ms < 28_000, `${run.ms} ms`);
    const { dimensions } = JSON.parse(readFileSync(out, "utf8")).payload.repositories[0];
    for (const entry of dimensions) {
      assert.ok(
        entry.findings.diagnostics.some(({ reason }) => reason === "IGNORE_RULES_UNREAD"),
        entry.dimension,
      );
    }
    assert.ok(readFileSync(out, "utf8").includes("a.py"), "the other files are scanned");
  });
}

// The scan root may be a subdirectory: rg opens the ignore files of every
// directory above it too, even with --no-ignore-parent.
function subdirectoryFixture(t) {
  const fixture = ignoreFixture(t);
  const root = join(fixture.repo, "pkg");
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "a.py"), "x = 1\n");
  return { ...fixture, root };
}

function replaceExclude(repo, plant) {
  const exclude = join(repo, ".git", "info", "exclude");
  mkdirSync(join(repo, ".git", "info"), { recursive: true });
  rmSync(exclude, { force: true });
  plant(exclude);
}

const UNSAFE_ABOVE = [
  ["a FIFO .gitignore at the repository root", ({ repo }) => mkfifo(join(repo, ".gitignore"))],
  ["a FIFO .git/info/exclude of the repository", ({ repo }) => replaceExclude(repo, mkfifo)],
  [
    "a device-linked .gitignore at the repository root",
    ({ repo }) => symlinkSync("/dev/zero", join(repo, ".gitignore")),
  ],
  ["a FIFO .gitignore above the repository", ({ base }) => mkfifo(join(base, ".gitignore"))],
  [
    "a root .gitignore linked outside the repository",
    ({ base, repo }) => {
      writeFileSync(join(base, "outside"), "*.log\n");
      symlinkSync(join(base, "outside"), join(repo, ".gitignore"));
    },
  ],
];

for (const [label, plant] of UNSAFE_ABOVE) {
  test(`X-F-1 from a subdirectory, rg is told not to read ${label}`, async (t) => {
    const fixture = subdirectoryFixture(t);
    plant(fixture);
    for (const id of ["rg:files", "rg:json"]) {
      const { argv, unread } = await rgArgs(fixture.root, id);
      assert.ok(argv.includes("--no-ignore-vcs"), id);
      assert.ok(unread, id);
    }
  });
}

test("X-F-1 from a subdirectory, ordinary ignore files above change nothing", async (t) => {
  const { base, repo, root } = subdirectoryFixture(t);
  writeFileSync(join(repo, "rules"), "*.log\n");
  symlinkSync("rules", join(repo, ".gitignore"));
  replaceExclude(repo, (path) => writeFileSync(path, "*.tmp\n"));
  // Above the repository the files are the host user's: a link may lead anywhere.
  const elsewhere = mkdtempSync(join(tmpdir(), "rr-shared-dotfiles-"));
  t.after(() => rmSync(elsewhere, { recursive: true, force: true }));
  writeFileSync(join(elsewhere, "gitignore"), "*.bak\n");
  symlinkSync(join(elsewhere, "gitignore"), join(base, ".gitignore"));
  const { argv, unread } = await rgArgs(root);
  assert.ok(!argv.includes("--no-ignore-vcs"));
  assert.equal(unread, false);
});

for (const [label, plant] of UNSAFE_ABOVE.slice(0, 3)) {
  test(`X-F-1 the CLI scans a subdirectory below ${label}`, async (t) => {
    const fixture = subdirectoryFixture(t);
    plant(fixture);
    const out = join(fixture.base, "NORMS.json");
    const run = await guardedScan(fixture.root, out);
    assert.equal(run.killed, null);
    assert.equal(run.status, 0);
    assert.ok(run.ms < 28_000, `${run.ms} ms`);
    const { dimensions } = JSON.parse(readFileSync(out, "utf8")).payload.repositories[0];
    for (const entry of dimensions) {
      assert.ok(
        entry.findings.diagnostics.some(({ reason }) => reason === "IGNORE_RULES_UNREAD"),
        entry.dimension,
      );
    }
    assert.ok(readFileSync(out, "utf8").includes("a.py"), "the files are scanned");
  });
}

test("X3-G205-1 rg:json searches the directory, not standard input", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rr-shared-rg-json-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "src"));
  mkdirSync(join(dir, "node_modules"));
  writeFileSync(join(dir, "src", "a.txt"), "needle_literal\n");
  writeFileSync(join(dir, "node_modules", "b.txt"), "needle_literal\n");

  const started = Date.now();
  const result = await commandBroker.execute("rg:json", {
    cwd: dir,
    pattern: "needle_literal",
    signal: AbortSignal.timeout(10_000),
  });
  assert.ok(Date.now() - started < 10_000);
  assert.equal(result.ok, true);
  const matched = result.stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter(({ type }) => type === "match")
    .map(({ data }) => data.path.text);
  // The shared ignore globs still apply under the explicit path.
  assert.deepEqual(matched, ["./src/a.txt"]);
});

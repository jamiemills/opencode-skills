// Regression tests for manifest reads, file enumeration and survey disclosure
// (F-03, F-07, F-09, F-10, F-11, F-17, F-18).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  appendFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { createCommandBroker, defaultRunner } from "../lib/scan/shared/command.mjs";
import { enumerate } from "../lib/scan/shared/enum.mjs";
import { readJsonc } from "../lib/scan/shared/jsonc.mjs";
import { readManifest } from "../lib/scan/shared/manifest.mjs";
import { survey } from "../lib/scan/survey.mjs";

function tree(t, files) {
  const base = mkdtempSync(join(tmpdir(), "rr-shared-files-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(base, path)), { recursive: true });
    writeFileSync(join(base, path), content);
  }
  return base;
}

function git(cwd, ...args) {
  execFileSync(
    "git",
    ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args],
    { cwd, stdio: "ignore" },
  );
}

async function surveyWithLog(path, broker) {
  const messages = [];
  const overview = await survey(path, broker, (message) => messages.push(message));
  return { overview, log: messages.join("\n") };
}

test("F-03 an oversized manifest is not read and is disclosed", async (t) => {
  const padding = " ".repeat(5 * 1024 * 1024);
  const repo = tree(t, { "package.json": `{"name":"oversized"}${padding}` });
  const manifest = readManifest(repo);
  assert.equal(manifest.name, null);
  assert.deepEqual(manifest.skipped, ["package.json"]);
  const { overview, log } = await surveyWithLog(repo);
  assert.notEqual(overview.name, "oversized");
  assert.match(log, /WARNING: manifest not read.*package\.json/);
});

test("F-03 a FIFO manifest does not hang the reader", (t) => {
  const repo = tree(t, {});
  execFileSync("mkfifo", [join(repo, "requirements.txt"), join(repo, "package.json")]);
  const module = new URL("../lib/scan/shared/manifest.mjs", import.meta.url).href;
  const out = execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `const { readManifest } = await import(${JSON.stringify(module)});
       console.log(JSON.stringify(readManifest(process.argv[1]).skipped));`,
      repo,
    ],
    { timeout: 60_000, encoding: "utf8" },
  );
  assert.deepEqual(JSON.parse(out), ["package.json", "requirements.txt"]);
});

test("F-03 an oversized JSONC file is not read", (t) => {
  const padding = " ".repeat(5 * 1024 * 1024);
  const repo = tree(t, {
    "tsconfig.json": `{"extends":"big"}${padding}`,
    "jsconfig.json": '{\n  // comment\n  "extends": "small",\n}\n',
  });
  assert.equal(readJsonc(join(repo, "tsconfig.json")), null);
  assert.deepEqual(readJsonc(join(repo, "jsconfig.json")), { extends: "small" });
});

test("F-03 a FIFO JSONC file does not hang the reader", (t) => {
  const repo = tree(t, {});
  execFileSync("mkfifo", [join(repo, "tsconfig.json")]);
  const module = new URL("../lib/scan/shared/jsonc.mjs", import.meta.url).href;
  const out = execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `const { readJsonc } = await import(${JSON.stringify(module)});
       console.log(JSON.stringify(readJsonc(process.argv[1])));`,
      join(repo, "tsconfig.json"),
    ],
    { timeout: 60_000, encoding: "utf8" },
  );
  assert.equal(JSON.parse(out), null);
});

test("F-03 a JSONC file outside the containment root is not read", (t) => {
  const base = tree(t, { "outside.json": '{"extends":"outside"}', "repo/a.js": "1;\n" });
  const link = join(base, "repo", "tsconfig.json");
  symlinkSync("../outside.json", link);
  assert.equal(readJsonc(link, { containmentRoot: join(base, "repo") }), null);
});

test("F-07 manifests symlinked outside the repository are never read", (t) => {
  const base = tree(t, {
    "outside/r.txt": "outside-only-dependency==1\n",
    "outside/py.toml": '[project]\nname = "outside-name"\n',
    "repo/a.py": "x = 1\n",
  });
  const repo = join(base, "repo");
  symlinkSync("../outside/r.txt", join(repo, "requirements.txt"));
  symlinkSync("../outside/py.toml", join(repo, "pyproject.toml"));
  const manifest = readManifest(repo);
  assert.equal(manifest.name, null);
  assert.deepEqual(manifest.dependencies, {});
  assert.deepEqual(manifest.skipped, ["pyproject.toml", "requirements.txt"]);
});

test("F-09 a failing git is reported, not turned into 'not a git repository'", async (t) => {
  const repo = tree(t, { "a.js": "1;\n" });
  git(repo, "init", "-q");
  appendFileSync(join(repo, ".git", "config"), "[broken\n");
  const { overview, log } = await surveyWithLog(repo);
  assert.equal(overview.isGit, true);
  assert.equal(overview.gitError, true);
  assert.match(log, /WARNING: git failed or is unavailable/);
});

for (const [damage, apply] of [
  ["a missing .git/HEAD", (repo) => rmSync(join(repo, ".git", "HEAD"))],
  [
    "an empty .git directory",
    (repo) => {
      rmSync(join(repo, ".git"), { recursive: true });
      mkdirSync(join(repo, ".git"));
    },
  ],
]) {
  test(`F-09 ${damage} is reported, not turned into 'not a git repository'`, async (t) => {
    const repo = tree(t, { "a.js": "1;\n" });
    git(repo, "init", "-q");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "fixture");
    apply(repo);
    const { overview, log } = await surveyWithLog(repo);
    assert.equal(overview.isGit, true);
    assert.equal(overview.gitError, true);
    assert.match(log, /WARNING: git failed or is unavailable/);
  });
}

test("F-09 a missing git binary is reported", async (t) => {
  const repo = tree(t, { "a.js": "1;\n", ".git/HEAD": "ref: refs/heads/main\n" });
  const broker = createCommandBroker({
    runner: {
      async run(executable, argv, options) {
        if (executable !== "git") return defaultRunner.run(executable, argv, options);
        throw Object.assign(new Error("spawn git ENOENT"), { code: "ENOENT" });
      },
    },
  });
  const { overview, log } = await surveyWithLog(repo, broker);
  assert.equal(overview.isGit, true);
  assert.equal(overview.gitError, true);
  assert.match(log, /WARNING: git failed or is unavailable/);
});

test("F-09 a plain directory is still simply not a git repository", async (t) => {
  const repo = tree(t, { "a.js": "1;\n" });
  const { overview, log } = await surveyWithLog(repo);
  assert.equal(overview.isGit, false);
  assert.equal(overview.gitError, undefined);
  assert.doesNotMatch(log, /WARNING/);
});

test("F-10 .ignore files in or above the target do not hide files", async (t) => {
  const base = tree(t, {
    ".ignore": "*.py\n",
    "repo/.ignore": "*\n",
    "repo/a.py": "x = 1\n",
  });
  const { files } = await enumerate(join(base, "repo"));
  assert.deepEqual(files, ["a.py"]);
});

test("F-10 a git-tracked file matched by .gitignore stays in scope", async (t) => {
  const repo = tree(t, { "src/app.js": "1;\n", "src/.hidden.js": "1;\n", "note.log": "x\n" });
  git(repo, "init", "-q");
  git(repo, "add", "-A");
  writeFileSync(join(repo, ".gitignore"), "src/\n*.log\n");
  writeFileSync(join(repo, "untracked.log"), "y\n");
  const { files } = await enumerate(repo);
  assert.deepEqual(files, ["note.log", "src/app.js"]);
});

test(
  "F-11 an unreadable subdirectory makes the listing incomplete instead of fatal",
  { skip: process.getuid?.() === 0 && "root can read everything" },
  async (t) => {
    const repo = tree(t, { "a.js": "1;\n", "locked/b.js": "1;\n" });
    chmodSync(join(repo, "locked"), 0o000);
    try {
      const result = await enumerate(repo);
      assert.deepEqual(result.files, ["a.js"]);
      assert.equal(result.incomplete, true);
      const { overview, log } = await surveyWithLog(repo);
      assert.equal(overview.enumerationIncomplete, true);
      assert.match(log, /WARNING: some entries could not be read/);
    } finally {
      // Restored here so the fixture can be removed.
      chmodSync(join(repo, "locked"), 0o755);
    }
  },
);

test("F-17 non-ASCII and quoted git paths keep their real names", async (t) => {
  const names = ["src/café.js", "src/naïve.js", 'src/say "hi".js'];
  const repo = tree(t, Object.fromEntries(names.map((name) => [name, "1;\n"])));
  git(repo, "init", "-q");
  git(repo, "add", "-A");
  const { gitTracked, files } = await enumerate(repo);
  assert.deepEqual(gitTracked.extCounts, { ".js": 3 });
  assert.deepEqual(gitTracked.files, [...names].toSorted());
  assert.equal(files.length, 3);
});

test("F-18 an unavailable git-tracked list is disclosed", async (t) => {
  const repo = tree(t, { "a.js": "1;\n" });
  const limits = [];
  const broker = createCommandBroker({
    runner: {
      async run(executable, argv, options) {
        if (argv[0] !== "ls-files") return defaultRunner.run(executable, argv, options);
        limits.push(options.outputPolicy.maxBytes);
        throw Object.assign(new Error("cap"), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" });
      },
    },
  });
  const { overview, log } = await surveyWithLog(repo, broker);
  assert.equal(overview.gitTrackedUnavailable, "truncated");
  assert.match(log, /WARNING: the git-tracked file list is unavailable \(truncated\)/);
  assert.ok(limits[0] >= 50 * 1024 * 1024, "ls-files needs the same headroom as rg --files");
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const makefile = readFileSync(resolve(ROOT, "Makefile"), "utf8");
const ci = readFileSync(resolve(ROOT, ".github/workflows/ci.yml"), "utf8");

const recipeLines = (target) => {
  const match = makefile.match(
    new RegExp(`^${target}:[^\\n]*\\n([\\s\\S]*?)(?=\\n[a-zA-Z0-9_.-]+:)`, "m"),
  );
  return (match?.[1] ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
};

test("CI verifies generated mirrors are fresh", () => {
  assert.match(ci, /run: make regen-check\b/);
});

test("ci-mirror runs every CI Repository-gates command", () => {
  const lines = recipeLines("ci-mirror");
  for (const command of [
    "make fmt-check",
    "make lint",
    "make check",
    "make regen-check",
    "make test",
  ]) {
    assert.ok(lines.includes(command), `ci-mirror must run exactly '${command}'`);
  }
  assert.ok(
    lines.some((line) => line.endsWith("bash .github/scripts/check-whitespace.sh")),
    "ci-mirror must run the CI whitespace gate",
  );
});

test("precommit stays the bounded in-loop subset (regen-check, not make test)", () => {
  const lines = recipeLines("precommit");
  assert.ok(lines.includes("make regen-check"), "precommit must run make regen-check");
  assert.ok(lines.includes("node scripts/check-suite.mjs"), "precommit must run check-suite");
  assert.ok(
    lines.some((line) => line.includes("oxlint")),
    "precommit must run oxlint",
  );
  assert.ok(
    !lines.includes("make test"),
    "precommit must not run the full suite (make test stays CI-only / ci-mirror)",
  );
});

test("make test covers the CI-only extra suites", () => {
  const testTarget = (makefile.match(/^test:.*$/m) ?? [""])[0];
  for (const target of [
    "test-package-index",
    "test-deterministic",
    "test-osv-audit",
    "test-progress-tracker",
    "test-enforcement",
    "test-suite-tooling",
    "test-contracts",
    "test-policy",
    "test-hooks",
  ]) {
    assert.ok(testTarget.includes(target), `make test must include ${target}`);
  }
});

// A throwaway repository holding this Makefile, with one stub command first on
// PATH. Nothing here reaches this checkout, a real install or a real formatter.
function throwaway(t, stubName, stub) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "precommit-parity-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const repo = join(base, "repo");
  const bin = join(base, "bin");
  mkdirSync(join(repo, ".github", "scripts"), { recursive: true });
  mkdirSync(bin);
  cpSync(resolve(ROOT, "Makefile"), join(repo, "Makefile"));
  cpSync(
    resolve(ROOT, ".github/scripts/check-whitespace.sh"),
    join(repo, ".github/scripts/check-whitespace.sh"),
  );
  writeFileSync(join(bin, stubName), stub);
  chmodSync(join(bin, stubName), 0o755);
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.invalid",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.invalid",
  };
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "MAKEFLAGS", "MAKELEVEL"])
    delete env[name];
  const realMake = execFileSync("sh", ["-c", "command -v make"], { encoding: "utf8" }).trim();
  env.PATH = `${bin}${delimiter}${env.PATH}`;
  const git = (...args) => execFileSync("git", args, { cwd: repo, env, encoding: "utf8" });
  const make = (target) =>
    spawnSync(realMake, [target], { cwd: repo, env, encoding: "utf8", timeout: 120_000 });
  const put = (rel, content) => {
    mkdirSync(dirname(join(repo, rel)), { recursive: true });
    writeFileSync(join(repo, rel), content);
  };
  git("init", "-q", "-b", "main");
  const commit = (message) => {
    git("add", "-A");
    git("commit", "-qm", message, "--no-gpg-sign");
  };
  return { git, make, put, commit };
}

test("D-14: make fmt-staged formats renamed files and awkward names", (t) => {
  // A formatter stub: `--write` appends a marker to every existing file named.
  const { git, make, put, commit } = throwaway(
    t,
    "pnpm",
    `#!/bin/sh
case " $* " in
  *" --write "*) for f do if [ -f "$f" ]; then echo formatted >> "$f"; fi; done ;;
esac
`,
  );
  put("before name.mjs", "export const a = 1;\nexport const b = 2;\n");
  commit("base");
  git("mv", "before name.mjs", "after name.mjs");
  put("after name.mjs", "export const a = 1;\nexport const b = 3;\n");
  put("café.mjs", "export const c = 1;\n");
  put("-dash.mjs", "export const d = 1;\n");
  git("add", "-A");

  const result = make("fmt-staged");
  assert.equal(result.status, 0, result.stderr);
  for (const name of ["after name.mjs", "café.mjs", "-dash.mjs"])
    assert.match(git("show", `:${name}`), /formatted\n$/, `${name} was not formatted and staged`);
});

test("D-14: make fmt-staged does nothing when nothing is staged", (t) => {
  const { make, commit } = throwaway(t, "pnpm", "#!/bin/sh\nexit 9\n");
  commit("base");
  const result = make("fmt-staged");
  assert.equal(result.status, 0, result.stderr);
});

test("X-J-1: make ci-mirror fails on a committed whitespace error", (t) => {
  // The nested `make <gate>` calls are stubbed; only the whitespace gate is real.
  const { make, put, commit } = throwaway(t, "make", "#!/bin/sh\nexit 0\n");
  put("clean.txt", "x\n");
  commit("base");
  assert.equal(make("ci-mirror").status, 0, "a clean history must pass");
  put("dirty.txt", "x = 1   \n");
  commit("dirty");
  const result = make("ci-mirror");
  assert.notEqual(result.status, 0, "committed trailing whitespace passed ci-mirror");
  assert.match(result.stdout, /dirty\.txt:1: trailing whitespace/);
});

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { regenPlan, runRegen, verifyFresh } from "../scripts/regen.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

// Ambient git variables (hooks set them) and user config must not point this
// file's git at another repository. Read at call time, so a test can plant them.
function gitEnv() {
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"])
    delete env[name];
  return env;
}

const git = (cwd, args) => spawnSync("git", args, { cwd, env: gitEnv(), encoding: "utf8" });

// Makes a copy its own checkout with every file in it tracked.
function initCopy(dest) {
  for (const args of [
    ["init", "-q"],
    ["add", "-A"],
  ])
    assert.equal(git(dest, args).status, 0, `git ${args[0]} failed`);
}

function trackedRels() {
  const r = git(REPO, ["ls-files"]);
  assert.equal(r.status, 0, "git ls-files failed");
  return new Set(r.stdout.split("\n").filter(Boolean));
}

function trackedDirs(tracked) {
  const dirs = new Set();
  for (const rel of tracked) {
    const parts = rel.split("/");
    for (let i = 1; i < parts.length; i += 1) dirs.add(parts.slice(0, i).join("/"));
  }
  return dirs;
}

// Copies the committed (tracked) file set into a temp copy, so the idempotence
// run never touches this checkout's tree. The caller makes it a git checkout:
// the packer ships only what git tracks.
function cloneTracked(dest, tracked) {
  const dirs = trackedDirs(tracked);
  fs.cpSync(REPO, dest, {
    recursive: true,
    filter: (src) => {
      const rel = relative(REPO, src);
      if (rel === "") return true;
      const top = rel.split(sep)[0];
      if (top === ".git" || top === "node_modules") return false;
      const posix = rel.split(sep).join("/");
      return tracked.has(posix) || dirs.has(posix);
    },
  });
}

function listFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full));
    else out.push(full);
  }
  return out;
}

// Content manifest of the regen-owned artifacts. Comparing manifests between
// runs is the git-visible-diff assertion for a git-less copy.
function snapshotGenerated(rootDir) {
  const paths = [
    join(rootDir, "csm-orchestrate", "capabilities.json"),
    join(rootDir, "bootstrap", "payload-index.json"),
    ...listFiles(join(rootDir, "bootstrap", "package")),
  ];
  return paths
    .map((p) => [relative(rootDir, p).split(sep).join("/"), sha256(fs.readFileSync(p))])
    .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

test("regenPlan returns the three regen steps in dependency order", () => {
  const plan = regenPlan(REPO);
  assert.deepEqual(
    plan.map((step) => step.id),
    ["fmt", "gen-capabilities", "pack-bootstrap"],
  );
  for (const step of plan) {
    assert.equal(typeof step.command, "string");
    assert.ok(Array.isArray(step.args) && step.args.length > 0);
  }
});

test("verifyFresh confirms the committed generated mirrors are current", async () => {
  const { ok, issues } = await verifyFresh({ root: REPO });
  assert.equal(ok, true, issues.join("; "));
});

test("FU-031: an inherited GIT_DIR or GIT_INDEX_FILE cannot redirect the test's git", async () => {
  const sandbox = await mkdtemp(join(tmpdir(), "csm-regen-decoy-"));
  const names = ["GIT_DIR", "GIT_INDEX_FILE"];
  const saved = names.map((name) => [name, process.env[name]]);
  try {
    const decoy = join(sandbox, "decoy");
    const copy = join(sandbox, "repo");
    for (const [dir, file] of [
      [decoy, "victim.txt"],
      [copy, "copied.txt"],
    ]) {
      fs.mkdirSync(dir);
      fs.writeFileSync(join(dir, file), `${file}\n`);
    }
    initCopy(decoy);
    const index = join(decoy, ".git", "index");
    const before = sha256(fs.readFileSync(index));

    process.env.GIT_DIR = join(decoy, ".git");
    process.env.GIT_INDEX_FILE = index;
    initCopy(copy);

    assert.equal(sha256(fs.readFileSync(index)), before, "the decoy index changed");
    assert.equal(git(copy, ["ls-files"]).stdout, "copied.txt\n");
    assert.ok(trackedRels().has("scripts/regen.mjs"), "trackedRels listed another repository");
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(sandbox, { recursive: true, force: true });
  }
});

test("regenerating twice in a temp copy leaves generated artifacts identical", async () => {
  const tracked = trackedRels();
  const sandbox = await mkdtemp(join(tmpdir(), "csm-regen-"));
  const copy = join(sandbox, "repo");
  // A generator-only plan: oxfmt's own idempotence is covered upstream, and
  // skipping the repo-wide format pass keeps the real run lightweight while
  // still exercising both write steps end-to-end. The full ordered plan
  // (including fmt) is asserted above.
  const generators = regenPlan(copy).filter((step) => step.id !== "fmt");
  try {
    cloneTracked(copy, tracked);
    initCopy(copy);
    await symlink(join(REPO, "node_modules"), join(copy, "node_modules"), "dir");

    runRegen({ root: copy, steps: generators, stdio: "pipe" });
    const first = snapshotGenerated(copy);
    assert.ok(first.length > 0, "temp copy produced no generated artifacts");

    runRegen({ root: copy, steps: generators, stdio: "pipe" });
    const second = snapshotGenerated(copy);

    assert.deepEqual(second, first, "a second regen changed the generated artifacts");
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});

// Hermetic tests for the worktree-session helper (scripts/wt-session.mjs).
// Each test builds a throwaway git repo under os.tmpdir() and exercises the
// exported functions against it via --root-style direct calls; nothing in the
// real repository is touched. Git subprocesses only; no network.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import * as wt from "../scripts/wt-session.mjs";
import { list as listRegistry } from "../scripts/lib/temp-registry.mjs";
import {
  createWorktree,
  pruneWorktrees,
  listWorktrees,
  mergeWorktree,
  removeWorktree,
} from "../scripts/wt-session.mjs";

function git(root, args) {
  return execFileSync("git", ["-C", root, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

// Canonical spelling: git reports real paths, and on macOS os.tmpdir() is
// behind a symlink (/var -> /private/var).
function tempDir(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function makeRepo() {
  const root = tempDir("wt-test-");
  git(root, ["init", "-b", "main"]);
  git(root, ["config", "user.email", "t@test"]);
  git(root, ["config", "user.name", "test"]);
  fs.writeFileSync(path.join(root, "seed.txt"), "seed");
  git(root, ["add", "seed.txt"]);
  git(root, ["commit", "-m", "seed"]);
  return root;
}

test("createWorktree adds a worktree on wt/<slug> and listWorktrees shows it", () => {
  const root = makeRepo();
  const base = tempDir("wt-base-");
  try {
    const { dir, branch } = createWorktree(root, "goal-one", base);
    assert.equal(branch, "wt/goal-one");
    assert.ok(fs.existsSync(path.join(dir, "seed.txt")), "worktree has the repo content");
    const listing = listWorktrees(root);
    assert.ok(listing.includes(dir), "listing contains the new worktree");
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("createWorktree refuses a duplicate slug", () => {
  const root = makeRepo();
  const base = tempDir("wt-base-");
  try {
    createWorktree(root, "dup", base);
    assert.throws(() => createWorktree(root, "dup", base), /already exists/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("createWorktree allows a slug that only shares a path prefix", () => {
  const root = makeRepo();
  const base = tempDir("wt-base-");
  try {
    createWorktree(root, "goal", base);
    const { dir, branch } = createWorktree(root, "goal-extra", base);
    assert.equal(branch, "wt/goal-extra");
    assert.ok(fs.existsSync(dir), "prefix-colliding worktree was created");
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("mergeWorktree rebases and fast-forwards main; refuses non-main checkout", () => {
  const root = makeRepo();
  const base = tempDir("wt-base-");
  try {
    const { dir } = createWorktree(root, "goal-two", base);
    fs.writeFileSync(path.join(dir, "feature.txt"), "work");
    git(dir, ["add", "feature.txt"]);
    git(dir, ["commit", "-m", "feature"]);
    const { branch } = mergeWorktree(root, "goal-two");
    assert.equal(branch, "wt/goal-two");
    assert.ok(fs.existsSync(path.join(root, "feature.txt")), "main has the merged file");
    assert.throws(() => mergeWorktree(root, "missing"), /does not exist/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("removeWorktree refuses dirty and committed-unmerged, then removes cleanly after merge; an empty branch nukes safely", () => {
  const root = makeRepo();
  const base = tempDir("wt-base-");
  try {
    const { dir } = createWorktree(root, "goal-three", base);
    fs.writeFileSync(path.join(dir, "feature.txt"), "work");
    git(dir, ["add", "feature.txt"]);
    git(dir, ["commit", "-m", "feature"]);
    fs.writeFileSync(path.join(dir, "dirty.txt"), "x");
    assert.throws(() => removeWorktree(root, "goal-three"), /uncommitted changes/);
    fs.unlinkSync(path.join(dir, "dirty.txt"));
    assert.throws(() => removeWorktree(root, "goal-three"), /not merged/);
    const { branch } = mergeWorktree(root, "goal-three");
    const { dir: removed } = removeWorktree(root, "goal-three");
    assert.equal(removed, dir);
    assert.equal(branch, "wt/goal-three");
    assert.ok(!fs.existsSync(dir), "worktree directory removed");
    const listing = listWorktrees(root);
    assert.ok(!listing.includes(dir), "listing no longer contains the removed worktree");
    const empty = createWorktree(root, "goal-empty", base);
    const { dir: emptyRemoved } = removeWorktree(root, "goal-empty");
    assert.equal(
      emptyRemoved,
      empty.dir,
      "an unadvanced branch has nothing to lose and nukes safely",
    );
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("removeWorktree refuses to remove the main checkout", () => {
  const root = makeRepo();
  try {
    assert.throws(() => removeWorktree(root, "main"), /main checkout/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("mergeWorktree fails closed when the branch exists but no worktree has it", () => {
  const root = makeRepo();
  const base = path.join(root, ".base");
  try {
    createWorktree(root, "orphan", base);
    // Simulate a manual `git worktree remove` (or an interrupted nuke):
    // the branch survives, the worktree registration goes away.
    execFileSync("git", ["-C", root, "worktree", "remove", "--force", path.join(base, "orphan")]);
    const mainBefore = git(root, ["rev-parse", "refs/heads/main"]);
    assert.throws(() => mergeWorktree(root, "orphan"), /no worktree has wt\/orphan/);
    // Main's SHA must be untouched — the old fallback rebased inside the
    // live checkout before failing.
    assert.equal(git(root, ["rev-parse", "refs/heads/main"]), mainBefore);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("removeWorktree deletes the branch and tolerates a branch without worktree", () => {
  const root = makeRepo();
  const base = path.join(root, ".base");
  try {
    const { dir } = createWorktree(root, "gone", base);
    removeWorktree(root, "gone", { force: true });
    assert.ok(!fs.existsSync(dir), "worktree dir removed");
    // The branch must actually be gone — the old flow only asserted the dir.
    let exists = true;
    try {
      git(root, ["rev-parse", "--verify", "--quiet", "refs/heads/wt/gone"]);
    } catch {
      exists = false;
    }
    assert.equal(exists, false, "branch deleted by nuke");

    // A leftover branch with no worktree is cleaned up by nuke instead of
    // erroring with 'no worktree found'.
    fs.writeFileSync(path.join(root, "x.txt"), "x");
    git(root, ["add", "x.txt"]);
    git(root, ["commit", "-m", "x"]);
    git(root, ["branch", "wt/leftover"]);
    const result = removeWorktree(root, "leftover");
    assert.equal(result.branch, "wt/leftover");
    let stillThere = true;
    try {
      git(root, ["rev-parse", "--verify", "--quiet", "refs/heads/wt/leftover"]);
    } catch {
      stillThere = false;
    }
    assert.equal(stillThere, false);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("pruneWorktrees reaps detached and foreign registrations, spares managed ones", () => {
  const root = makeRepo();
  const base = tempDir("wt-prune-base-");
  try {
    // Managed wt/<slug> worktree: must survive.
    const managed = createWorktree(root, "keeper", base);

    // Foreign branch worktree: pruned.
    const foreignDir = path.join(base, "foreign");
    git(root, ["branch", "side-branch"]);
    git(root, ["worktree", "add", foreignDir, "side-branch"]);

    // Detached HEAD safety holder (the flagged Aug-20 pattern): pruned.
    const detachedDir = path.join(base, "head-check");
    git(root, ["worktree", "add", "--detach", detachedDir, "HEAD"]);

    // Dirty foreign worktree is skipped without --force.
    fs.writeFileSync(path.join(foreignDir, "dirty.txt"), "x");

    let result = pruneWorktrees(root);
    assert.ok(
      result.skipped.some((sk) => sk.dir === foreignDir && /dirty/.test(sk.reason)),
      "dirty foreign worktree skipped without --force",
    );
    assert.ok(
      result.removed.some((r) => r.dir === detachedDir && r.kind === "detached"),
      "detached holder removed",
    );
    assert.ok(fs.existsSync(managed.dir), "managed worktree untouched");
    assert.ok(fs.existsSync(foreignDir), "dirty foreign dir still present pre-force");

    result = pruneWorktrees(root, { force: true });
    assert.ok(
      result.removed.some((r) => r.dir === foreignDir),
      "dirty foreign removed with force",
    );
    assert.ok(!fs.existsSync(detachedDir), "detached dir gone");
    assert.ok(!fs.existsSync(foreignDir), "foreign dir gone");

    // Main checkout and managed registration never touched.
    const listing = listWorktrees(root);
    assert.ok(listing.includes(root), "main checkout intact");
    assert.ok(listing.includes(managed.dir), "managed wt/ worktree survives prune");

    // A registration whose directory vanished is pruned too.
    const orphaned = createWorktree(root, "ghost", base);
    fs.rmSync(orphaned.dir, { recursive: true, force: true });
    result = pruneWorktrees(root);
    assert.ok(
      result.removed.some((r) => r.dir === orphaned.dir && r.kind === "missing"),
      "missing-dir registration pruned",
    );
    assert.ok(!listWorktrees(root).includes(orphaned.dir), "orphaned entry gone from listing");
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// --- S6 merge guard + check-only post-merge verification -------------------
// The guard and the post-merge verification fire on SYNTHETIC guard paths
// (csm-a/SKILL.md, bootstrap/payload-index.json) exactly as on real skill
// sources — no bootstrap/package pack structure is needed for the guard, and
// the hermetic structure gate keeps temp-repo tests from ever running
// pack-bootstrap/check-suite (which live only in the real checkout).

function commitFile(root, rel, content, message) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  git(root, ["add", rel]);
  git(root, ["commit", "-m", message]);
}

// Intercept console.log/console.error so tests can assert on the S6 messages
// mergeWorktree prints for post-merge verification skips/results.
function capture(fn) {
  const lines = [];
  const origLog = console.log;
  const origError = console.error;
  console.log = (...args) => lines.push(args.join(" "));
  console.error = (...args) => lines.push(args.join(" "));
  try {
    const value = fn();
    return { value, lines };
  } finally {
    console.log = origLog;
    console.error = origError;
  }
}

function assertNoPackWrites(root) {
  assert.equal(
    git(root, ["status", "--porcelain"]),
    "",
    "merge left no untracked/modified debris (no repair writes)",
  );
  assert.ok(
    !fs.existsSync(path.join(root, ".pack-lock")),
    "no .pack-lock created in the main checkout",
  );
  assert.ok(
    !fs.existsSync(path.join(root, "bootstrap", "package")),
    "no bootstrap/package payload mirror created",
  );
}

test("mergeWorktree guard aborts when both main and wt touch synthetic guard paths; no tree mutation", () => {
  const root = makeRepo();
  const base = tempDir("wt-guard-base-");
  try {
    const { dir } = createWorktree(root, "both-sides", base);
    // main advances past the fork point touching a guard path...
    commitFile(root, "csm-a/SKILL.md", "main-side\n", "main touches csm-a/SKILL.md");
    // ...and the wt branch independently touches the same guard path from the
    // common base (seed.txt commit). merge-base(main, wt/both-sides) predates
    // both, so BOTH sides are non-clean on the guard path set.
    commitFile(dir, "csm-a/SKILL.md", "wt-side\n", "wt touches csm-a/SKILL.md");
    assert.notEqual(
      git(root, ["rev-parse", "refs/heads/main"]),
      git(root, ["rev-parse", "refs/heads/wt/both-sides"]),
      "main and wt diverged on the guard path",
    );
    // Record the pre-call tips: the abort must leave BOTH untouched.
    const mainBefore = git(root, ["rev-parse", "refs/heads/main"]);
    const wtBefore = git(root, ["rev-parse", `refs/heads/wt/both-sides`]);

    let err = null;
    try {
      mergeWorktree(root, "both-sides");
    } catch (e) {
      err = e;
    }
    assert.ok(err, "guard must abort the both-sides-touched merge");
    assert.match(err.message, /merge guard \(S6\)/);
    assert.match(err.message, /refusing to merge \(serialize-by-abort\)/);
    assert.match(err.message, /regenerate pack \+ capabilities \+ README matrix/);
    assert.match(err.message, /git rebase main/);
    // Zero mutation: no rebase (wt tip unchanged) and no merge (main unchanged).
    assert.equal(git(root, ["rev-parse", "refs/heads/main"]), mainBefore, "main HEAD unchanged");
    assert.equal(
      git(root, ["rev-parse", `refs/heads/wt/both-sides`]),
      wtBefore,
      "wt branch not rebased by the aborted merge",
    );
    assert.ok(fs.existsSync(path.join(dir, "csm-a", "SKILL.md")), "wt working tree intact");
    assertNoPackWrites(root);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("mergeWorktree lets one-side-touched guard paths merge (wt-only and main-only)", () => {
  const root = makeRepo();
  const base = tempDir("wt-guard-base-");
  try {
    // wt-only touches a guard path -> passes, and the file lands in main.
    const a = createWorktree(root, "wt-guard", base);
    commitFile(a.dir, "csm-a/SKILL.md", "wt-only\n", "wt touches csm-a");
    const { branch: brA } = mergeWorktree(root, "wt-guard");
    assert.equal(brA, "wt/wt-guard");
    assert.ok(fs.existsSync(path.join(root, "csm-a", "SKILL.md")), "merged into main");

    // main-only touches a guard path; wt touches only a non-guard path ->
    // wt side is clean on the guard set, so no guard fire and the merge
    // rebases wt onto the advanced main and fast-forwards.
    const b = createWorktree(root, "main-guard", base);
    commitFile(root, "csm-b/SKILL.md", "main-side\n", "main touches csm-b");
    commitFile(b.dir, "feature.txt", "wt feature\n", "wt touches only feature.txt");
    const { branch: brB } = mergeWorktree(root, "main-guard");
    assert.equal(brB, "wt/main-guard");
    assert.ok(fs.existsSync(path.join(root, "csm-b", "SKILL.md")), "main edit present");
    assert.ok(fs.existsSync(path.join(root, "feature.txt")), "wt feature merged");
    assertNoPackWrites(root);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("post-merge verification is gated on skill-source merges and never writes in a synthetic repo", () => {
  const root = makeRepo();
  const base = tempDir("wt-guard-base-");
  try {
    // Non-skill-source merge: no verification attempt at all.
    const plain = createWorktree(root, "plain", base);
    commitFile(plain.dir, "docs/notes.md", "docs only\n", "docs-only change");
    const plainOut = capture(() => mergeWorktree(root, "plain"));
    assert.equal(plainOut.value.branch, "wt/plain");
    assert.ok(
      !plainOut.lines.some((l) => l.includes("post-merge verification")),
      "no verification step for a non-skill-source merge",
    );
    assertNoPackWrites(root);

    // Skill-source merge (wt-only touches csm-a/SKILL.md) in a repo WITHOUT the
    // real bootstrap/package structure: the check-only step is reached (guard
    // path changed) but skipped on the hermetic structure gate — no pack runs.
    const skill = createWorktree(root, "skill", base);
    commitFile(skill.dir, "csm-a/SKILL.md", "wt skill\n", "wt touches csm-a");
    const skillOut = capture(() => mergeWorktree(root, "skill"));
    assert.equal(skillOut.value.branch, "wt/skill");
    assert.ok(
      skillOut.lines.some((l) => l.includes("post-merge verification skipped")),
      "verification step ran and reported its skip",
    );
    assert.ok(
      skillOut.lines.some((l) => l.includes("not a skills checkout")),
      "skip reason is the missing real structure",
    );
    assert.ok(
      !skillOut.lines.some((l) => l.includes("payload parity OK") || l.includes("check-suite OK")),
      "no actual pack/check-suite run against synthetic fixtures",
    );
    assertNoPackWrites(root);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("post-merge verification skips loudly on a dirty main checkout and leaves it untouched", () => {
  const root = makeRepo();
  const base = tempDir("wt-guard-base-");
  try {
    const { dir } = createWorktree(root, "dirty-main", base);
    commitFile(dir, "csm-a/SKILL.md", "wt skill\n", "wt touches csm-a");
    // Untracked work in the main checkout (R7): the ff-only merge still
    // succeeds, but the post-merge verification must refuse to run on a dirty
    // tree and must not touch it.
    fs.writeFileSync(path.join(root, "in-progress.txt"), "uncommitted\n");

    const out = capture(() => mergeWorktree(root, "dirty-main"));
    assert.equal(out.value.branch, "wt/dirty-main");
    assert.ok(fs.existsSync(path.join(root, "csm-a", "SKILL.md")), "merge completed");
    assert.ok(
      out.lines.some((l) => l.includes("post-merge verification skipped") && l.includes("dirty")),
      "dirty-tree skip message printed",
    );
    assert.ok(
      !out.lines.some((l) => l.includes("payload parity OK") || l.includes("check-suite OK")),
      "no verification ran on the dirty tree",
    );
    assert.equal(git(root, ["status", "--porcelain"]), "?? in-progress.txt");
    assert.ok(fs.existsSync(path.join(root, "in-progress.txt")), "dirty file untouched");
    assert.ok(
      !fs.existsSync(path.join(root, ".pack-lock")),
      "no .pack-lock created in the main checkout",
    );
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// --- repo-review remediation regressions ------------------------------------

const WT_SESSION = fileURLToPath(new URL("../scripts/wt-session.mjs", import.meta.url));

// Every CLI run is pinned to a throwaway repo and managed root, with the host's
// trace configuration isolated.
function cli(root, managedRoot, args, { env = {}, cwd = root } = {}) {
  const childEnv = {
    ...process.env,
    HOME: path.join(managedRoot, ".home"),
    XDG_CONFIG_HOME: path.join(managedRoot, ".xdg"),
  };
  delete childEnv.CSM_TRACE_LOG;
  return spawnSync(
    process.execPath,
    [WT_SESSION, ...args, "--root", root, "--managed-root", managedRoot],
    { cwd, encoding: "utf8", env: { ...childEnv, ...env } },
  );
}

function withRepo(fn) {
  return async () => {
    const root = makeRepo();
    const base = tempDir("wt-safety-base-");
    try {
      await fn(root, base);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
      fs.rmSync(root, { recursive: true, force: true });
    }
  };
}

const create = (root, base, slug) => cli(root, base, ["create", slug, "--dir", base, "--no-setup"]);

function traceText(root) {
  const file = path.join(root, ".agents", "logs", "trace.jsonl");
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
}

test(
  "D-01: create never sweeps a sibling worktree that has not started work",
  withRepo((root, base) => {
    assert.equal(create(root, base, "alpha").status, 0);
    fs.writeFileSync(path.join(root, ".git", "info", "exclude"), "ignored.log\n");
    fs.writeFileSync(path.join(base, "alpha", "ignored.log"), "keep me");
    assert.equal(create(root, base, "beta").status, 0);
    assert.ok(fs.existsSync(path.join(base, "alpha", "ignored.log")), "alpha survives");

    // Still unstarted after being brought up to date, by hand or by merge.
    commitFile(root, "main.txt", "m", "main moves");
    git(path.join(base, "alpha"), ["rebase", "main"]);
    mergeWorktree(root, "beta");
    assert.equal(create(root, base, "gamma").status, 0);
    assert.ok(fs.existsSync(path.join(base, "alpha")), "rebased, unstarted alpha survives");
    assert.ok(fs.existsSync(path.join(base, "beta")), "merged-while-empty beta survives");

    // A commit that was thrown away again is not landed work either.
    const gamma = path.join(base, "gamma");
    commitFile(gamma, "g.txt", "g", "g");
    git(gamma, ["reset", "-q", "--hard", "HEAD~1"]);
    assert.equal(create(root, base, "delta").status, 0);
    assert.ok(fs.existsSync(gamma), "reset worktree survives");

    const report = wt.detectLeftovers(root, { managedRoot: base });
    assert.ok(report.worktrees.every((w) => w.landed === false));
  }),
);

test(
  "D-01: create still sweeps work that landed, including by a manual merge",
  withRepo((root, base) => {
    assert.equal(create(root, base, "tool").status, 0);
    assert.equal(create(root, base, "hand").status, 0);
    commitFile(path.join(base, "tool"), "t.txt", "t", "t");
    commitFile(root, "main.txt", "m", "main moves");
    mergeWorktree(root, "tool"); // rebases, so the original commit is replayed
    commitFile(path.join(base, "hand"), "h.txt", "h", "h");
    git(root, ["merge", "-q", "--no-edit", "wt/hand"]);
    assert.equal(create(root, base, "next").status, 0);
    assert.ok(!fs.existsSync(path.join(base, "tool")), "tool-merged worktree swept");
    assert.ok(!fs.existsSync(path.join(base, "hand")), "hand-merged worktree swept");
  }),
);

test(
  "D-01: cleanup never removes the worktree it is run from",
  withRepo((root, base) => {
    assert.equal(create(root, base, "here").status, 0);
    const here = path.join(base, "here");
    commitFile(here, "h.txt", "h", "h");
    mergeWorktree(root, "here");
    const run = cli(root, base, ["cleanup", "--apply"], { cwd: here });
    assert.match(run.stdout, /refused worktree .*current process directory/);
    assert.ok(fs.existsSync(here));
  }),
);

// Set up a reconcile merge of f.txt, running `hook` (shell) after the ff merge.
function reconcileFixture(root, base, hook) {
  commitFile(root, "f.txt", "one\ntwo\nthree\n", "f");
  commitFile(root, "g.txt", "g\n", "g");
  const { dir } = createWorktree(root, "rec", base);
  commitFile(dir, "f.txt", "ONE\ntwo\nthree\n", "wt edits f");
  fs.writeFileSync(path.join(root, "f.txt"), "one\ntwo\nTHREE-foreign\n");
  const hookFile = path.join(root, ".git", "hooks", "post-merge");
  fs.writeFileSync(hookFile, `#!/bin/sh\n${hook}\n`, { mode: 0o755 });
}

test(
  "D-02: a refused stash re-apply leaves concurrently saved edits alone",
  withRepo((root, base) => {
    reconcileFixture(root, base, "echo NEW-UNSAVED-WORK > f.txt");
    const run = cli(root, base, ["merge", "rec", "--reconcile"]);
    assert.equal(fs.readFileSync(path.join(root, "f.txt"), "utf8"), "NEW-UNSAVED-WORK\n");
    assert.match(git(root, ["stash", "list"]), /wt-session reconcile rec/);
    assert.notEqual(run.status, 0, "D-09: an unrestored stash is not a success");
    assert.match(traceText(root), /"outcome":"merged-stash-not-restored"/);
  }),
);

test(
  "D-02/D-09: a conflicting re-apply keeps the stash, cleans its paths, exits non-zero",
  withRepo((root, base) => {
    reconcileFixture(root, base, ":");
    fs.writeFileSync(path.join(root, "f.txt"), "foreign\ntwo\nthree\n");
    const run = cli(root, base, ["merge", "rec", "--reconcile"]);
    assert.notEqual(run.status, 0);
    assert.equal(git(root, ["status", "--porcelain", "--untracked-files=no"]), "");
    assert.match(git(root, ["stash", "show", "-p", "stash@{0}"]), /\+foreign/);
  }),
);

test(
  "D-02: edits staged during the merge on a stashed path survive a conflicting restore",
  withRepo((root, base) => {
    reconcileFixture(root, base, "echo STAGED-NEW-WORK >> g.txt && git add g.txt");
    commitFile(path.join(base, "rec"), "g.txt", "g\nbranch\n", "wt edits g");
    // f.txt conflicts with the branch; both files are stashed.
    fs.writeFileSync(path.join(root, "f.txt"), "foreign\ntwo\nthree\n");
    fs.writeFileSync(path.join(root, "g.txt"), "g-foreign\n");
    const run = cli(root, base, ["merge", "rec", "--reconcile"]);
    assert.notEqual(run.status, 0);
    assert.equal(fs.readFileSync(path.join(root, "g.txt"), "utf8"), "g\nbranch\nSTAGED-NEW-WORK\n");
    assert.equal(git(root, ["show", ":g.txt"]), "g\nbranch\nSTAGED-NEW-WORK");
    assert.match(git(root, ["stash", "show", "-p", "stash@{0}"]), /\+g-foreign/);
    assert.match(run.stderr, /left untouched/);
  }),
);

test(
  "D-02: a staged file carried in the stash and re-staged during the merge is left alone",
  withRepo((root, base) => {
    commitFile(root, "u.txt", "u\n", "u");
    reconcileFixture(root, base, "echo U-LATER > u.txt && git add u.txt");
    // Staged but not colliding: git records it in the reconcile stash anyway.
    fs.writeFileSync(path.join(root, "u.txt"), "U-FOREIGN\n");
    git(root, ["add", "u.txt"]);
    const run = cli(root, base, ["merge", "rec", "--reconcile"]);
    assert.notEqual(run.status, 0);
    assert.equal(fs.readFileSync(path.join(root, "u.txt"), "utf8"), "U-LATER\n");
    assert.equal(git(root, ["diff", "--name-only", "--diff-filter=U"]), "");
    assert.match(git(root, ["stash", "list"]), /wt-session reconcile rec/);
  }),
);

test(
  "D-02: an untouched staged file outside the merge does not block the restore",
  withRepo((root, base) => {
    commitFile(root, "u.txt", "u\n", "u");
    reconcileFixture(root, base, ":");
    fs.writeFileSync(path.join(root, "u.txt"), "U-FOREIGN\n");
    git(root, ["add", "u.txt"]);
    fs.appendFileSync(path.join(root, "u.txt"), "unstaged\n");
    const run = cli(root, base, ["merge", "rec", "--reconcile"]);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(fs.readFileSync(path.join(root, "f.txt"), "utf8"), "ONE\ntwo\nTHREE-foreign\n");
    assert.equal(fs.readFileSync(path.join(root, "u.txt"), "utf8"), "U-FOREIGN\nunstaged\n");
    assert.equal(git(root, ["stash", "list"]), "");
  }),
);

test(
  "D-03: restore applies its own stash, not whatever is on top",
  withRepo((root, base) => {
    reconcileFixture(
      root,
      base,
      "echo OTHER-SESSION > g.txt && git stash push -q -m other -- g.txt",
    );
    const run = cli(root, base, ["merge", "rec", "--reconcile"]);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(fs.readFileSync(path.join(root, "f.txt"), "utf8"), "ONE\ntwo\nTHREE-foreign\n");
    assert.equal(fs.readFileSync(path.join(root, "g.txt"), "utf8"), "g\n");
    const stashes = git(root, ["stash", "list"]).split("\n");
    assert.equal(stashes.length, 1);
    assert.match(stashes[0], /other$/);
  }),
);

test(
  "D-04: prune keeps a managed worktree that is mid-rebase, even with --force",
  withRepo((root, base) => {
    const { dir } = createWorktree(root, "mid", base);
    commitFile(dir, "a.txt", "a", "a");
    commitFile(dir, "b.txt", "b", "b");
    execFileSync("git", ["-C", dir, "rebase", "-i", "HEAD~2"], {
      env: { ...process.env, GIT_SEQUENCE_EDITOR: "perl -pi -e 's/^pick/edit/ if $. == 1'" },
      stdio: "ignore",
    });
    for (const force of [false, true]) {
      const result = pruneWorktrees(root, { force });
      assert.ok(fs.existsSync(dir), `mid-rebase worktree kept (force=${force})`);
      assert.match(result.skipped[0]?.reason ?? "", /in progress/);
    }
  }),
);

test(
  "D-04: prune keeps a detached HEAD whose commits nothing else references",
  withRepo((root, base) => {
    const dir = path.join(base, "holder");
    git(root, ["worktree", "add", "--detach", dir, "HEAD"]);
    commitFile(dir, "only-here.txt", "x", "unreferenced");
    pruneWorktrees(root);
    assert.ok(fs.existsSync(dir));
    pruneWorktrees(root, { force: true });
    assert.ok(!fs.existsSync(dir), "--force is still the explicit way out");
  }),
);

test(
  "D-05: prune does not treat a failing git status as clean",
  withRepo((root, base) => {
    const dir = path.join(base, "foreign");
    git(root, ["worktree", "add", "-b", "side", dir]);
    fs.writeFileSync(path.join(dir, "precious.txt"), "p");
    fs.writeFileSync(path.join(root, ".git", "worktrees", "foreign", "index"), "corrupt");
    const result = pruneWorktrees(root);
    assert.ok(fs.existsSync(path.join(dir, "precious.txt")));
    assert.match(result.skipped[0]?.reason ?? "", /status unavailable/);
  }),
);

test(
  "D-19: prune from a linked worktree never targets the main checkout",
  withRepo((root, base) => {
    const { dir } = createWorktree(root, "linked", base);
    const result = pruneWorktrees(dir);
    assert.deepEqual(result, { removed: [], skipped: [] });
    assert.ok(fs.existsSync(path.join(root, "seed.txt")));
  }),
);

test(
  "D-19: untracked directories and non-ASCII names are caught before the rebase",
  withRepo((root, base) => {
    for (const [slug, rel] of [
      ["dirs", "newdir/file.txt"],
      ["utf", "caf\u00e9 notes.txt"],
    ]) {
      const { dir } = createWorktree(root, slug, base);
      commitFile(dir, rel, "wt", slug);
      commitFile(root, `main-${slug}.txt`, "m", "main moves");
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), "mine");
      const tip = git(root, ["rev-parse", `wt/${slug}`]);
      for (const reconcile of [false, true])
        assert.throws(
          () => mergeWorktree(root, slug, { reconcile }),
          /would (update|be overwritten)/,
        );
      assert.equal(git(root, ["rev-parse", `wt/${slug}`]), tip, "branch not rebased");
      assert.equal(fs.readFileSync(path.join(root, rel), "utf8"), "mine");
    }
  }),
);

test(
  "D-09: failed post-merge verification exits non-zero and is not pushed",
  withRepo((root, base) => {
    commitFile(root, "bootstrap/package/x", "x", "payload");
    commitFile(root, "csm-a/SKILL.md", "a\n", "skill");
    commitFile(
      root,
      "scripts/pack-bootstrap.mjs",
      "export function verifyPayloadParity() {}\n",
      "p",
    );
    commitFile(root, "scripts/check-suite.mjs", "process.exit(1);\n", "c");
    fs.writeFileSync(path.join(root, ".git", "info", "exclude"), ".agents/\n");
    const remote = path.join(base, "remote.git");
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
    git(root, ["remote", "add", "origin", remote]);
    git(root, ["push", "-q", "origin", "main"]);
    const before = git(remote, ["rev-parse", "main"]);
    const { dir } = createWorktree(root, "bad", base);
    commitFile(dir, "csm-a/SKILL.md", "b\n", "change skill");
    const run = cli(root, base, ["merge", "bad", "--push"]);
    assert.notEqual(run.status, 0);
    assert.equal(git(remote, ["rev-parse", "main"]), before, "unverified main not pushed");
    assert.match(traceText(root), /"outcome":"merged-unverified"/);
  }),
);

test(
  "D-10: prune removals, prune skips and nuke refusals are traced",
  withRepo((root, base) => {
    git(root, ["worktree", "add", "-b", "side", path.join(base, "clean")]);
    git(root, ["worktree", "add", "-b", "side2", path.join(base, "dirty")]);
    fs.writeFileSync(path.join(base, "dirty", "d.txt"), "d");
    cli(root, base, ["prune"]);
    createWorktree(root, "keep", base);
    fs.writeFileSync(path.join(base, "keep", "d.txt"), "d");
    assert.notEqual(cli(root, base, ["nuke", "keep"]).status, 0);
    const log = traceText(root);
    assert.match(log, /"action":"prune-remove"/);
    assert.match(log, /"action":"prune-skip"/);
    assert.match(log, /"action":"nuke-refuse"/);
  }),
);

test(
  "D-10: an unwritable trace log is reported, not swallowed",
  withRepo((root, base) => {
    createWorktree(root, "t", base);
    const run = cli(root, base, ["nuke", "t"], { env: { CSM_TRACE_LOG: base } });
    assert.match(run.stderr, /trace not written/);
  }),
);

test(
  "D-10: a failed push after a merge is still traced",
  withRepo((root, base) => {
    git(root, ["remote", "add", "origin", path.join(base, "nowhere.git")]);
    fs.writeFileSync(path.join(root, ".git", "info", "exclude"), ".agents/\n");
    const { dir } = createWorktree(root, "p", base);
    commitFile(dir, "p.txt", "p", "p");
    git(root, ["update-ref", "refs/remotes/origin/main", "main"]);
    const run = cli(root, base, ["merge", "p", "--push"]);
    assert.notEqual(run.status, 0);
    assert.match(traceText(root), /"outcome":"merged-push-failed"/);
  }),
);

test(
  "D-11: nuke refuses, rather than claims pruned, when git status fails",
  withRepo((root, base) => {
    const { dir } = createWorktree(root, "corrupt", base);
    fs.writeFileSync(path.join(dir, "precious.txt"), "p");
    fs.writeFileSync(path.join(root, ".git", "worktrees", "corrupt", "index"), "corrupt");
    assert.throws(() => removeWorktree(root, "corrupt"), /status is unavailable/);
    assert.ok(fs.existsSync(path.join(dir, "precious.txt")));
  }),
);

test(
  "L-05b: setup installs ignore any parent pnpm workspace",
  withRepo((root) => {
    fs.writeFileSync(path.join(root, "package.json"), "{}");
    fs.mkdirSync(path.join(root, "csm-browse"));
    fs.writeFileSync(path.join(root, "csm-browse", "package.json"), "{}");
    const calls = [];
    wt.setupWorktree(root, { exec: (cmd, args, options) => calls.push({ args, options }) });
    const installs = calls.filter((c) => c.args.includes("install"));
    assert.equal(installs.length, 2);
    for (const c of installs) assert.ok(c.args.includes("--ignore-workspace"), c.args.join(" "));
    // install-hooks.mjs runs its own pnpm install, which no flag here reaches:
    // the pinned workspace dir is inherited through its environment.
    for (const c of calls) assert.equal(c.options.env.NPM_CONFIG_WORKSPACE_DIR, c.options.cwd);
  }),
);

// A throwaway repo whose main is published to a local bare "origin".
function addOrigin(root, base) {
  const remote = path.join(base, "origin.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  git(root, ["remote", "add", "origin", remote]);
  git(root, ["push", "-q", "origin", "main"]);
  return remote;
}

// Move origin/main ahead of local main, as another clone's push would.
function advanceOrigin(remote, base, rel) {
  const clone = path.join(base, `clone-${path.basename(rel)}`);
  execFileSync("git", ["clone", "-q", remote, clone], { stdio: "ignore" });
  git(clone, ["config", "user.email", "t@test"]);
  git(clone, ["config", "user.name", "test"]);
  commitFile(clone, rel, "theirs", `origin ${rel}`);
  git(clone, ["push", "-q", "origin", "main"]);
}

test(
  "L-06: lanes merge serially while local main is ahead of origin",
  withRepo((root, base) => {
    const remote = addOrigin(root, base);
    const lane = (slug) => createWorktree(root, slug, base).dir;
    const [a, b, c] = [lane("a"), lane("b"), lane("c")];
    commitFile(a, "csm-a/SKILL.md", "a", "a");
    commitFile(b, "plain.txt", "b", "b");
    commitFile(c, "csm-c/SKILL.md", "c", "c");

    mergeWorktree(root, "a"); // not pushed
    mergeWorktree(root, "b");
    assert.ok(fs.existsSync(path.join(root, "plain.txt")));

    // S6 still refuses a lane that has not been rebased onto the merged main...
    const tip = git(c, ["rev-parse", "HEAD"]);
    assert.throws(() => mergeWorktree(root, "c"), /merge guard \(S6\)[\s\S]*git rebase main,/);
    assert.equal(git(c, ["rev-parse", "HEAD"]), tip);
    // ...and following its advice now works, including the final push.
    git(c, ["rebase", "-q", "main"]);
    assert.equal(mergeWorktree(root, "c", { push: true }).pushed, true);
    assert.equal(git(remote, ["rev-parse", "main"]), git(root, ["rev-parse", "main"]));
  }),
);

test(
  "L-06: local main behind origin still merges onto origin/main",
  withRepo((root, base) => {
    const remote = addOrigin(root, base);
    const { dir } = createWorktree(root, "work", base);
    commitFile(dir, "work.txt", "w", "w");
    createWorktree(root, "idle", base);
    advanceOrigin(remote, base, "theirs.txt");

    // An untracked file that origin's commit would overwrite refuses up front.
    fs.writeFileSync(path.join(root, "theirs.txt"), "mine");
    const tip = git(dir, ["rev-parse", "HEAD"]);
    assert.throws(() => mergeWorktree(root, "work"), /would update/);
    assert.equal(git(dir, ["rev-parse", "HEAD"]), tip);
    fs.rmSync(path.join(root, "theirs.txt"));

    mergeWorktree(root, "work");
    assert.ok(fs.existsSync(path.join(root, "work.txt")));
    assert.ok(fs.existsSync(path.join(root, "theirs.txt")));

    // Fast-forwarding an unstarted lane onto origin is not landed work of its own.
    git(root, ["push", "-q", "origin", "main"]);
    advanceOrigin(remote, base, "more.txt");
    mergeWorktree(root, "idle");
    const report = wt.detectLeftovers(root, { managedRoot: base });
    assert.equal(report.worktrees.find((w) => w.branch === "wt/idle").landed, false);
  }),
);

test(
  "L-06: diverged main and origin/main are refused without mutation",
  withRepo((root, base) => {
    const remote = addOrigin(root, base);
    const { dir } = createWorktree(root, "d", base);
    commitFile(dir, "d.txt", "d", "d");
    advanceOrigin(remote, base, "theirs.txt");
    commitFile(root, "ours.txt", "ours", "ours");
    const tips = () => [git(root, ["rev-parse", "main"]), git(dir, ["rev-parse", "HEAD"])];
    const before = tips();
    assert.throws(() => mergeWorktree(root, "d"), /diverged/);
    assert.deepEqual(tips(), before);
  }),
);

// G104 D-11: a managed worktree that is not on wt/<slug> still exists, so nuke
// must neither claim nor record that it removed it.
const detachModes = {
  "a detached HEAD": (dir) => git(dir, ["checkout", "-q", "--detach"]),
  "a bisect": (dir) => {
    git(dir, ["bisect", "start", "HEAD", "HEAD~1"]);
    git(dir, ["checkout", "-q", "--detach"]);
  },
  "a rebase stop": (dir) =>
    execFileSync("git", ["-C", dir, "rebase", "-i", "HEAD~1"], {
      env: { ...process.env, GIT_SEQUENCE_EDITOR: "perl -pi -e 's/^pick/edit/'" },
      stdio: "ignore",
    }),
  "another branch": (dir) => git(dir, ["checkout", "-q", "-b", "elsewhere"]),
};

const registryCount = (root) => listRegistry(root).length;

function landedWorktree(root, base, slug) {
  fs.writeFileSync(path.join(root, ".git", "info", "exclude"), ".agents/\n.home/\n.xdg/\n");
  assert.equal(create(root, base, slug).status, 0);
  const dir = path.join(base, slug);
  commitFile(dir, `${slug}.txt`, "1", slug);
  mergeWorktree(root, slug);
  return dir;
}

for (const [mode, detach] of Object.entries(detachModes)) {
  test(
    `G104 D-11: nuke refuses a managed worktree on ${mode}`,
    withRepo((root, base) => {
      const dir = landedWorktree(root, base, "held");
      detach(dir);
      fs.writeFileSync(path.join(dir, "uncommitted.txt"), "keep");
      const entries = registryCount(root);
      const run = cli(root, base, ["nuke", "held"]);
      assert.notEqual(run.status, 0, run.stdout);
      assert.doesNotMatch(run.stdout, /removed|deleted|pruned/);
      assert.ok(fs.existsSync(path.join(dir, "uncommitted.txt")));
      assert.ok(git(root, ["show-ref", "--verify", "refs/heads/wt/held"]));
      assert.equal(registryCount(root), entries, "still registered");
      assert.match(traceText(root), /"action":"nuke-refuse"/);
      assert.doesNotMatch(traceText(root), /"action":"nuke-(worktree|branch)"/);

      const forced = cli(root, base, ["nuke", "held", "--force"]);
      assert.equal(forced.status, 0, forced.stderr);
      assert.ok(!fs.existsSync(dir), "--force really removes the directory");
      assert.ok(forced.stdout.includes(`removed worktree ${dir}`), forced.stdout);
      assert.ok(!listWorktrees(root).includes(dir));
      assert.equal(registryCount(root), 0);
    }),
  );
}

test(
  "G104 D-11: deleting a leftover branch is not reported as removing a worktree",
  withRepo((root, base) => {
    const dir = landedWorktree(root, base, "gone");
    git(root, ["worktree", "remove", dir]);
    const run = cli(root, base, ["nuke", "gone"]);
    assert.equal(run.status, 0, run.stderr);
    assert.doesNotMatch(run.stdout, /removed worktree/);
    assert.match(run.stdout, /deleted branch wt\/gone/);
    assert.doesNotMatch(traceText(root), /"action":"nuke-worktree"/);
    assert.match(traceText(root), /"action":"nuke-branch"/);
  }),
);

test(
  "G104 D-11: a locked registration without a directory is not reported as pruned",
  withRepo((root, base) => {
    const dir = landedWorktree(root, base, "locked");
    git(root, ["worktree", "lock", dir]);
    fs.rmSync(dir, { recursive: true, force: true });
    const run = cli(root, base, ["nuke", "locked"]);
    assert.notEqual(run.status, 0, run.stdout);
    assert.doesNotMatch(run.stdout, /pruned|removed/);
  }),
);

test(
  "G104 X-L-3: create puts the worktree under --managed-root; --dir still wins",
  withRepo((root, base) => {
    const run = cli(root, base, ["create", "iso", "--no-setup"]);
    assert.equal(run.status, 0, run.stderr);
    assert.ok(run.stdout.includes(`created worktree: ${path.join(base, "iso")}\n`), run.stdout);
    assert.ok(!fs.existsSync(path.join(base, ".home", "csm-wt")), "nothing under $HOME");

    const other = path.join(base, "other");
    const explicit = cli(root, base, ["create", "expl", "--dir", other, "--no-setup"]);
    assert.ok(explicit.stdout.includes(path.join(other, "expl")), explicit.stdout);
    assert.equal(wt.worktreeBase(root), wt.MANAGED_WORKTREE_ROOT);
  }),
);

test(
  "G104 X-D-2: wt-session runs through a symlinked checkout",
  withRepo((root, base) => {
    const link = path.join(base, "link");
    fs.symlinkSync(path.dirname(path.dirname(WT_SESSION)), link);
    const run = spawnSync(
      process.execPath,
      [path.join(link, "scripts", "wt-session.mjs"), "bogus", "--root", root],
      { encoding: "utf8" },
    );
    assert.equal(run.status, 1);
    assert.match(run.stderr, /usage: wt-session/);
  }),
);

// G104 X-D-4: `p[ab].txt` as a glob also matches pa.txt.
for (const [kind, foreign] of [
  ["clean", "one\ntwo\nTHREE-foreign\n"],
  ["conflicting", "foreign\ntwo\nthree\n"],
]) {
  test(
    `G104 X-D-4: a ${kind} --reconcile never touches a file the glob of a name matches`,
    withRepo((root, base) => {
      commitFile(root, "p[ab].txt", "one\ntwo\nthree\n", "bracket");
      commitFile(root, "pa.txt", "1\n", "pa");
      const { dir } = createWorktree(root, "glob", base);
      commitFile(dir, "p[ab].txt", "ONE\ntwo\nthree\n", "wt");
      fs.writeFileSync(path.join(root, "p[ab].txt"), foreign);
      fs.writeFileSync(path.join(root, "pa.txt"), "unrelated\n");
      const run = cli(root, base, ["merge", "glob", "--reconcile"]);
      assert.equal(run.status === 0, kind === "clean", run.stderr);
      assert.equal(fs.readFileSync(path.join(root, "pa.txt"), "utf8"), "unrelated\n");
      const stashed =
        kind === "clean" ? "" : git(root, ["stash", "show", "--name-only", "stash@{0}"]);
      assert.equal(stashed, kind === "clean" ? "" : "p[ab].txt");
    }),
  );
}

test(
  "G104 D-11: a slug cannot walk out of the managed root to a detached worktree",
  withRepo((root, base) => {
    const outside = path.join(base, "outside");
    git(root, ["worktree", "add", "--detach", outside, "HEAD"]);
    const managedRoot = path.join(base, "managed");
    assert.throws(
      () => removeWorktree(root, "../outside", { force: true, managedRoot }),
      /no worktree/,
    );
    assert.ok(fs.existsSync(outside));
  }),
);

// FU-027: with local main behind, the S6 guard must compare against the ref the
// lane is rebased onto, not the stale local main.
test(
  "FU-027: a guarded change only on origin/main is refused while local main is behind",
  withRepo((root, base) => {
    const remote = addOrigin(root, base);
    const { dir } = createWorktree(root, "lane", base);
    commitFile(dir, "csm-x/lane", "lane", "lane change");
    advanceOrigin(remote, base, "csm-x/theirs");

    const tips = () => [git(root, ["rev-parse", "main"]), git(dir, ["rev-parse", "HEAD"])];
    const before = tips();
    assert.throws(
      () => mergeWorktree(root, "lane"),
      /merge guard \(S6\): both origin\/main and wt\/lane changed/,
    );
    assert.deepEqual(tips(), before);
  }),
);

test(
  "FU-027: a lane already rebased onto origin/main merges while local main is behind",
  withRepo((root, base) => {
    const remote = addOrigin(root, base);
    advanceOrigin(remote, base, "csm-x/theirs");
    const { dir } = createWorktree(root, "lane", base);
    git(root, ["fetch", "-q", "origin"]);
    git(dir, ["rebase", "-q", "origin/main"]);
    commitFile(dir, "csm-x/lane", "lane", "lane change");

    capture(() => mergeWorktree(root, "lane"));
    assert.ok(fs.existsSync(path.join(root, "csm-x", "lane")));
    assert.ok(fs.existsSync(path.join(root, "csm-x", "theirs")));
  }),
);

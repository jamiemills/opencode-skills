#!/usr/bin/env node
"use strict";

// Worktree session helper (zero-dependency, git only). One goal per worktree:
// parallel csm-grill/plan/build/research sessions each get their own working
// tree, index, and branch so they cannot sweep, block, or red each other's
// commits or gates. The main checkout stays on `main` (it is the live skills
// dir); merge worktree branches serially and re-run the gate after merging.
//
// Usage:
//   node scripts/wt-session.mjs create <goal-slug> [--dir <base>] [--root <repo>]
//       The worktree goes in --dir, else in --managed-root, else in ~/csm-wt.
//       Creates the worktree and installs locked root/skill tooling by default.
//       Use --no-setup for a Git-only worktree. Before creating, it auto-sweeps
//       stale managed resources with the same fail-closed policy as `cleanup`
//       (never --force; refusals are reported, never guessed). A worktree is
//       stale only once work committed on its branch has landed in main. The
//       sweep also keeps a worktree holding git-ignored files other than
//       node_modules/ directories; `cleanup --apply` and `nuke` do not.
//   node scripts/wt-session.mjs list [--root <repo>]
//   node scripts/wt-session.mjs merge <goal-slug> [--push] [--reconcile] [--root <repo>]
//       Merges only when the main checkout has no uncommitted changes to the
//       paths the ff-only merge would update (fail-closed by default). The
//       explicit --reconcile opt-in instead stashes tracked foreign edits to a
//       named stash, merges, and restores them after the check-only post-merge
//       verification; untracked collisions always refuse (never auto-stashed).
//       The branch is rebased onto local main, or onto origin/main when main is
//       behind it; a diverged main is refused.
//       Exits non-zero when the merge happened but verification failed, the
//       stash could not be re-applied, or a requested push did not happen.
//   node scripts/wt-session.mjs nuke <goal-slug> [--force] [--root <repo>]
//       A worktree of this slug that is not on wt/<slug> (detached HEAD, bisect,
//       rebase, another branch) is refused; --force removes it, unsaved work
//       included.
//   node scripts/wt-session.mjs prune [--force] [--root <repo>]
//   node scripts/wt-session.mjs cleanup [--apply] [--remove-kept <dir>]...
//       [--root <repo>]
//   node scripts/wt-session.mjs leftover [--strict] [--root <repo>]
//
// `leftover` is READ-ONLY: it REPORTS (never deletes) managed wt/<slug>
// worktrees still registered under the managed root and local wt/* branches
// that are fully merged into main and checked out nowhere. It is warn-only by
// default (exit 0); `--strict` is the sole opt-in that exits non-zero. The
// managed root can be overridden for tests with `--managed-root <dir>`.
//
// `cleanup` is registry-driven and DRY-RUN by default: with no `--apply` it
// deletes nothing and prints what it would remove. It removes only a registered
// managed worktree under the managed root (branch ^wt/, clean, not the current
// directory, its own work merged into main) and a registered temp dir under
// /tmp/csm-* or /tmp/opencode/csm-*;
// everything else is refused and skipped. A temp dir whose owner process is
// still running is left alone, and so is one kept on purpose (pack
// `--keep-staging`/`--release`) unless `--remove-kept <dir>` names it; neither
// is a failure. A `--remove-kept` path that names no registered temp dir, or a
// flag that lacks its value, exits 1. See scripts/lib/temp-registry.mjs.
//
// `prune` reaps worktree registrations the helper does not manage: detached
// HEAD checkouts (e.g. safety holders left by history rewrites), foreign
// branches, and registrations whose directory is already gone. Managed
// wt/<slug> worktrees, the main checkout and any worktree with a rebase, merge
// or bisect in progress are never touched; --force is needed for a dirty or
// unreadable worktree, unreferenced detached commits, or a detached worktree
// under the managed root.
//
// `--root` overrides the repo (default: the git top-level of the cwd), so
// tests can point the helper at a throwaway repository.

import os from "node:os";
import path from "node:path";
import process from "node:process";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import {
  canonicalPath,
  list as listRegistry,
  lookup as lookupTemp,
  ownerAlive,
  register as registerTemp,
  unregister as unregisterTemp,
} from "./lib/temp-registry.mjs";

const SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;

// Trace logging is best-effort and optional: scripts/lib/trace-log.mjs is owned
// by T001 and may be absent in an isolated worktree, so load it dynamically and
// never let tracing break a worktree/cleanup operation.
let appendTrace = null;
let repoLogPath = null;
try {
  ({ appendTrace } = await import("./lib/trace-log.mjs"));
  ({ repoLogPath } = await import("./lib/repo-state.mjs"));
} catch {
  appendTrace = null;
  repoLogPath = null;
}

// The configured trace-log override is ALSO best-effort: trace-config.mjs may
// be absent alongside the modules above. When present it resolves the same
// path the default writer uses, so every worktree appends to the configured or
// main-root default log.
let resolveTraceLogPath = null;
try {
  ({ resolveTraceLogPath } = await import("./lib/trace-config.mjs"));
} catch {
  resolveTraceLogPath = null;
}

// F1.2: the run id is recorded in the shared trace log, so a hostile or
// malformed CSM_RUN_ID must still be a safe value. Accept only a canonical id
// ([A-Za-z0-9._-]+, no ".."); otherwise fall back to a generated id.
function safeRunId(raw) {
  if (typeof raw === "string" && /^[A-Za-z0-9._-]+$/.test(raw) && !raw.includes("..")) return raw;
  return `run-${Date.now().toString(36)}-${process.pid.toString(36)}`;
}

const RUN_ID = safeRunId(process.env.CSM_RUN_ID || "wt-session");
const pendingTraces = new Set();

function appendSessionTrace(root, action, target, justification, outcome) {
  if (appendTrace === null) return null;
  let promise;
  try {
    const ts = new Date().toISOString();
    promise = (async () => {
      let configured = null;
      if (resolveTraceLogPath !== null) {
        try {
          configured = await resolveTraceLogPath({ root, env: process.env });
        } catch {
          configured = null;
        }
      }
      // appendTrace being non-null guarantees its paired repoLogPath import
      // succeeded (both load in the one try above), so the old per-run fallback
      // filename was unreachable dead code.
      const file = repoLogPath(root, { configured });
      return appendTrace(
        { ts, runId: RUN_ID, actor: "wt-session", action, target, justification, outcome },
        { file },
      );
    })();
  } catch {
    // tracing must never break worktree/cleanup operations
    return null;
  }
  const guarded = promise.catch((err) => {
    console.error(`wt-session: warning: trace not written (${action} ${target}): ${err.message}`);
  });
  pendingTraces.add(guarded);
  guarded.finally(() => pendingTraces.delete(guarded));
  return guarded;
}

// Let fire-and-forget trace writes drain before the process exits so a trace
// is not lost (and its rejection is always handled).
export async function flushTraces() {
  await Promise.allSettled(pendingTraces);
}

function git(repoRoot, args) {
  return execFileSync("git", ["-C", repoRoot, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

// Untrimmed git output. `git status --porcelain` uses a fixed two-column XY
// code whose leading space is significant (" M" staged clean vs "M " staged),
// so trimming (as git() does) shifts every column and corrupts path parsing.
function gitRaw(repoRoot, args) {
  return execFileSync("git", ["-C", repoRoot, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

// For file names passed as pathspecs: `p[ab].txt` must not also match `pa.txt`.
const LITERAL = "--literal-pathspecs";

function gitOk(repoRoot, args) {
  try {
    git(repoRoot, args);
    return true;
  } catch {
    return false;
  }
}

function samePath(a, b) {
  return canonicalPath(a) === canonicalPath(b);
}

function isDirAtOrUnder(target, parent) {
  return samePath(target, parent) || isDirUnder(target, parent);
}

// Porcelain status of a worktree, or null when it cannot be trusted: git failed,
// or answered for some enclosing repository instead. Never read null as clean.
function worktreeStatus(dir) {
  try {
    if (!samePath(git(dir, ["rev-parse", "--show-toplevel"]), dir)) return null;
    return git(dir, ["status", "--porcelain", "--untracked-files=normal"]);
  } catch {
    return null;
  }
}

const IN_PROGRESS_MARKERS = [
  ["rebase-merge", "rebase"],
  ["rebase-apply", "rebase"],
  ["BISECT_LOG", "bisect"],
  ["MERGE_HEAD", "merge"],
  ["CHERRY_PICK_HEAD", "cherry-pick"],
  ["REVERT_HEAD", "revert"],
];

// The unfinished git operation in a worktree, "" for none, null when unknown.
function operationInProgress(dir) {
  try {
    if (!samePath(git(dir, ["rev-parse", "--show-toplevel"]), dir)) return null;
    const gitDir = git(dir, ["rev-parse", "--absolute-git-dir"]);
    const hit = IN_PROGRESS_MARKERS.find(([marker]) => fs.existsSync(path.join(gitDir, marker)));
    return hit ? hit[1] : "";
  } catch {
    return null;
  }
}

function parseArgs(argv) {
  const args = {
    action: null,
    slug: null,
    dir: null,
    root: null,
    managedRoot: null,
    push: false,
    force: false,
    setup: true,
    apply: false,
    strict: false,
    reconcile: false,
    removeKept: [],
  };
  const rest = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const value = () => {
      const next = argv[++i];
      if (!next || next.startsWith("-")) throw new Error(`${a} needs a value`);
      return next;
    };
    if (a === "--dir") args.dir = value();
    else if (a === "--root") args.root = value();
    else if (a === "--managed-root") args.managedRoot = value();
    else if (a === "--push") args.push = true;
    else if (a === "--force") args.force = true;
    else if (a === "--apply") args.apply = true;
    else if (a === "--dry-run") args.apply = false;
    else if (a === "--strict") args.strict = true;
    else if (a === "--reconcile") args.reconcile = true;
    else if (a === "--no-setup") args.setup = false;
    else if (a === "--remove-kept") args.removeKept.push(value());
    else rest.push(a);
  }
  args.action = rest[0] || null;
  args.slug = rest[1] || null;
  return args;
}

function resolveRoot(rootArg) {
  if (rootArg) return path.resolve(rootArg);
  return git(process.cwd(), ["rev-parse", "--show-toplevel"]);
}

// The managed worktree root: cleanup only ever considers worktree registry
// entries that resolve strictly under this directory. `create` puts worktrees in
// `--dir`, else in `--managed-root`, else here.
export const MANAGED_WORKTREE_ROOT = path.join(os.homedir(), "csm-wt");

export function worktreeBase(root, dirArg, managedRoot = MANAGED_WORKTREE_ROOT) {
  return path.resolve(dirArg || managedRoot);
}

export function createWorktree(root, slug, base) {
  const branch = `wt/${slug}`;
  if (gitOk(root, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`])) {
    throw new Error(
      `branch ${branch} already exists — pick another goal slug or merge/nuke it first`,
    );
  }
  const dir = canonicalPath(path.join(base, slug));
  if (worktreeRecords(root).some((r) => samePath(r.dir, dir))) {
    throw new Error(`worktree ${dir} already exists`);
  }
  git(root, ["worktree", "add", dir, "-b", branch]);
  return { dir, branch };
}

// The default managed root is under $HOME, so a pnpm-workspace.yaml in any
// parent would make pnpm install into (or purge) that parent. Pin the workspace
// to the directory being set up: the flag covers our installs, the environment
// variable also covers the pnpm runs inside install-hooks.mjs.
export function setupWorktree(dir, { exec = execFileSync } = {}) {
  const env = { ...process.env, CI: process.env.CI || "true" };
  const node22 = path.join(dir, "scripts", "with-node22.mjs");
  const run = (cwd, args) =>
    exec(process.execPath, [node22, "--exec", ...args], {
      cwd,
      env: { ...env, NPM_CONFIG_WORKSPACE_DIR: cwd },
      stdio: "inherit",
    });
  const install = [
    "pnpm",
    "install",
    "--frozen-lockfile",
    "--ignore-scripts",
    "--ignore-workspace",
  ];
  if (!fs.existsSync(path.join(dir, "package.json")))
    return { root: false, browse: false, hooks: false };
  run(dir, install);
  const browse = fs.existsSync(path.join(dir, "csm-browse", "package.json"));
  if (browse) run(path.join(dir, "csm-browse"), install);
  run(dir, ["node", "scripts/install-hooks.mjs"]);
  return { root: true, browse, hooks: true };
}

export function listWorktrees(root) {
  return git(root, ["worktree", "list"]);
}

// S6 merge-conflict guard (serialize-by-abort). A rebase + ff-only merge can
// silently produce a tree the gate can never bless when BOTH the local main
// branch and the wt/<slug> branch changed skill-source or regenerated payload
// paths since their merge-base: those trees are derived (bootstrap/package +
// payload-index.json mirror csm-* sources; csm-orchestrate/capabilities.json
// and the README matrix region are generated), so git-level auto-resolution
// would mix two parallel edits of the same generated content. Detect that up
// front — before any rebase mutation — and abort with a deterministic message.
const S6_GUARD_PATHS = ["csm-*", "bootstrap", "csm-orchestrate/capabilities.json", "README.md"];
const S6_GUARD_PATHS_HELP =
  "skill sources (csm-*/), the bootstrap payload mirror (bootstrap/ incl. payload-index.json), csm-orchestrate/capabilities.json, and the README matrix region";

function gitDiffDirty(root, a, b, paths) {
  try {
    git(root, ["diff", "--quiet", a, b, "--", ...paths]);
    return false;
  } catch (err) {
    // `git diff --quiet` exits 1 exactly when the trees differ on <paths>.
    if (err.status === 1) return true;
    throw err;
  }
}

// True when `root` is a real skills checkout (the bootstrap/package payload
// mirror, csm-*/SKILL.md sources, and scripts/check-suite.mjs are present).
// The S6 post-merge verification is gated on this so hermetic temp-repo tests
// never spawn pack-bootstrap/check-suite against synthetic fixtures.
function hasSkillSourceStructure(root) {
  if (!fs.existsSync(path.join(root, "bootstrap", "package"))) return false;
  if (!fs.existsSync(path.join(root, "scripts", "check-suite.mjs"))) return false;
  let entries = [];
  try {
    entries = fs.readdirSync(root);
  } catch {
    return false;
  }
  return entries.some(
    (name) => name.startsWith("csm-") && fs.existsSync(path.join(root, name, "SKILL.md")),
  );
}

// S6 post-merge verification in the main checkout — CHECK-ONLY (R7: never a
// repairing pack write, which would dirty the main tree mid-merge). Runs only
// after an ff-only merge changed skill-source/generated guard paths. Skipped
// loudly when the main tree is dirty (direct-on-main work must not verify a
// moving tree) or the root is not a real skills checkout; a failed check is
// reported loudly and leaves the tree untouched. Returns { verified } for
// observability/callers; skips report verified:false with a reason.
function verifyMergedMain(root) {
  if (worktreeStatus(root) !== "") {
    console.error(
      "post-merge verification skipped: main checkout is dirty (R7) — commit or stash before merging the next worktree; tree left untouched",
    );
    return { verified: false, reason: "dirty" };
  }
  if (!hasSkillSourceStructure(root)) {
    console.error(
      `post-merge verification skipped: ${root} is not a skills checkout (no bootstrap/package + csm-*/SKILL.md + scripts/check-suite.mjs); no pack/check-suite run`,
    );
    return { verified: false, reason: "no-structure" };
  }
  // verifyPayloadParity: read-only comparison of the committed bootstrap/
  // payload mirror against what the csm-* sources would generate. Imported
  // from the target root's own pack-bootstrap.mjs — its CLI main never runs.
  try {
    execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { verifyPayloadParity } from "./scripts/pack-bootstrap.mjs";\nawait verifyPayloadParity();`,
      ],
      { cwd: root, stdio: ["ignore", "inherit", "inherit"] },
    );
    console.log("post-merge verification: payload parity OK");
  } catch (err) {
    console.error(
      `post-merge verification FAILED (payload parity): ${String(err.message).split("\n")[0]} — check-only, no repair write performed`,
    );
    return { verified: false, reason: "parity" };
  }
  try {
    execFileSync(process.execPath, ["scripts/check-suite.mjs"], {
      cwd: root,
      stdio: ["ignore", "inherit", "inherit"],
    });
    console.log("post-merge verification: check-suite OK");
  } catch (err) {
    console.error(
      `post-merge verification FAILED (check-suite): ${String(err.message).split("\n")[0]} — check-only, no repair write performed`,
    );
    return { verified: false, reason: "check-suite" };
  }
  return { verified: true };
}

// --- T010: clean-main merge precondition -----------------------------------
// The dirty-main / --no-verify failure mode: a worktree merge ran into a main
// checkout still holding another session's uncommitted edits, and the foreign
// changes rode into the merge/commit behind a `--no-verify` bypass. Before the
// ff-only merge we collect (1) the paths that merge would update in main and
// (2) every path dirty in the main working tree — tracked index+worktree AND
// untracked, so a new file the merge would overwrite is caught too. When the
// two sets intersect the DEFAULT is fail-closed refusal (commit/stash first);
// `--reconcile` is the explicit opt-in to the non-destructive stash pattern for
// tracked foreign edits only (untracked collisions always refuse). The S6 guard
// still runs before this, and the post-merge verification is unchanged.
// NUL-separated output: no quoting of spaces or non-ASCII names, and untracked
// directories are listed file by file.
function dirtyPaths(root) {
  const fields = gitRaw(root, ["status", "--porcelain", "-z", "--untracked-files=all"]).split("\0");
  const tracked = new Set();
  const untracked = new Set();
  const renamed = new Set();
  for (let i = 0; i < fields.length; i += 1) {
    if (fields[i] === "") continue;
    const code = fields[i].slice(0, 2);
    const p = fields[i].slice(3).replace(/\/$/, "");
    (code === "??" ? untracked : tracked).add(p);
    if (/[RC]/.test(code)) {
      const from = fields[++i];
      if (code.includes("R")) tracked.add(from);
      renamed.add(p).add(from);
    }
  }
  return { tracked, untracked, renamed };
}

// What the ff-only merge would change in main: the branch's own differences and,
// when the base is ahead of main, the base's (the rebase brings those along).
function mainUpdatePaths(root, branch, base) {
  const diff = (ref) =>
    gitRaw(root, ["diff", "--name-only", "--no-renames", "-z", "main", ref])
      .split("\0")
      .filter(Boolean);
  return [...new Set([...diff(branch), ...diff(base)])];
}

// Same path, or one is a directory containing the other (file/directory clash).
function pathsOverlap(a, b) {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

// Refuse, or (with `reconcile`) stash the tracked foreign edits, when the main
// checkout has uncommitted changes to paths the merge would update. Returns the
// created stash (identified by commit id, never by stack position), else null.
function guardDirtyMain(root, slug, branch, base, { reconcile = false } = {}) {
  const updatePaths = mainUpdatePaths(root, branch, base);
  if (updatePaths.length === 0) return null;
  const { tracked, untracked, renamed } = dirtyPaths(root);
  const collides = (p) => updatePaths.some((u) => pathsOverlap(p, u));
  const trackedConflicts = [...tracked].filter(collides);
  const untrackedConflicts = [...untracked].filter(collides);
  const conflicts = [...trackedConflicts, ...untrackedConflicts];
  if (conflicts.length === 0) return null;
  if (!reconcile)
    throw new Error(
      `main checkout is dirty for paths this merge would update (${conflicts.join(", ")}) — ` +
        `commit or stash them, then retry; or re-run with --reconcile to stash tracked foreign edits to a named stash and restore them after the merge`,
    );
  if (untrackedConflicts.length > 0)
    throw new Error(
      `--reconcile refusing: untracked path(s) in main would be overwritten (${untrackedConflicts.join(", ")}) — move them aside first (untracked files are never auto-stashed)`,
    );
  if (trackedConflicts.some((p) => renamed.has(p)))
    throw new Error(
      `--reconcile refusing: a staged rename in main would be overwritten (${trackedConflicts.join(", ")}) — commit or unstage it first`,
    );
  const stashMsg = `wt-session reconcile ${slug} ${new Date().toISOString()}`;
  git(root, [LITERAL, "stash", "push", "-m", stashMsg, "--", ...trackedConflicts]);
  const stash = stashList(root).find((e) => e.subject.endsWith(stashMsg));
  if (!stash) return null;
  console.error(
    `reconcile: stashed foreign tracked edits to "${stashMsg}" (${trackedConflicts.join(", ")}); re-applied after the merge (a failed re-apply preserves the named stash)`,
  );
  return { stashMsg, sha: stash.sha, paths: trackedConflicts };
}

// The stash stack is shared by every worktree: other sessions push onto it.
function stashList(root) {
  return git(root, ["stash", "list", "--format=%H%x09%gd%x09%gs"])
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [sha, ref, ...subject] = line.split("\t");
      return { sha, ref, subject: subject.join("\t") };
    });
}

// `stash drop` only accepts a stack position; if another push moved ours between
// the lookup and the drop, put the wrongly dropped entry straight back.
function dropStash(root, sha) {
  const entry = stashList(root).find((e) => e.sha === sha);
  if (!entry) return;
  const dropped = /\(([0-9a-f]{40,})\)/.exec(git(root, ["stash", "drop", entry.ref]))?.[1];
  if (dropped && dropped !== sha)
    git(root, ["stash", "store", "-m", "restored by wt-session", dropped]);
}

// True when something the stash would write to has changed since the push.
// `git stash apply` only refuses unstaged changes; it merges into staged ones,
// and the conflict reset below would then overwrite them.
function changedSinceStash(root, stash) {
  const status = [LITERAL, "status", "--porcelain", "--ignored", "-uall", "--", ...stash.paths];
  if (git(root, status) !== "") return true;
  // A stash also records whatever else was staged when it was pushed.
  const others = gitRaw(root, [
    "diff",
    "--name-only",
    "--no-renames",
    "-z",
    `${stash.sha}^1`,
    `${stash.sha}^2`,
  ])
    .split("\0")
    .filter((p) => p !== "" && !stash.paths.includes(p));
  return (
    others.length > 0 &&
    !gitOk(root, [LITERAL, "diff", "--cached", "--quiet", `${stash.sha}^2`, "--", ...others])
  );
}

// Re-apply a reconcile stash after the merge. It is dropped only after a clean
// apply. If the files changed again meanwhile, staged or not, nothing is
// touched. A conflicting apply therefore started from clean stashed paths and
// resets them to the merged state; the stash keeps the foreign edits.
function restoreReconcileStash(root, stash) {
  if (!stash) return true;
  const keep = (why) => {
    console.error(
      `reconcile: could not re-apply foreign edits from "${stash.stashMsg}" (${why}) — the named stash is preserved; resolve with: git stash apply ${stash.sha}`,
    );
    return false;
  };
  const changed = "files changed since they were stashed; left untouched";
  if (changedSinceStash(root, stash)) return keep(changed);
  try {
    git(root, ["stash", "apply", stash.sha]);
  } catch {
    const unmerged = ["diff", "--name-only", "--diff-filter=U", "--", ...stash.paths];
    const conflicted = git(root, [LITERAL, ...unmerged]);
    if (conflicted === "") return keep(changed);
    for (const p of stash.paths) {
      try {
        git(root, [LITERAL, "checkout", "HEAD", "--", p]);
      } catch {
        // deleted by the merge: drop the conflicted copy (it is in the stash)
        gitOk(root, [LITERAL, "rm", "-f", "-q", "--", p]);
      }
    }
    return keep("conflict");
  }
  dropStash(root, stash.sha);
  console.log(`reconcile: restored foreign edits from "${stash.stashMsg}"`);
  return true;
}

// Records that a branch's own commits reached main: a rebase replays them under
// new ids, which the branch reflog alone would not recognise.
function landedKey(branch) {
  return `branch.${branch}.csmLanded`;
}

// True only when work committed on this branch is now in main. Being an ancestor
// of main is not enough: a worktree that has not started yet is one too, even
// after being rebased onto a newer main. Without evidence, the answer is no.
function hasLandedWork(root, branch) {
  if (!isBranchMergedIntoMain(root, branch)) return false;
  const ref = `refs/heads/${branch}`;
  try {
    const tip = git(root, ["rev-parse", ref]);
    if (gitOk(root, ["config", "--get", landedKey(branch)]))
      if (git(root, ["config", "--get", landedKey(branch)]) === tip) return true;
    return git(root, ["log", "-g", "--format=%H%x09%gs", ref])
      .split("\n")
      .map((line) => line.split("\t"))
      .filter(([, subject]) => /^(commit|cherry-pick|revert|am)\b/.test(subject ?? ""))
      .some(([sha]) => gitOk(root, ["merge-base", "--is-ancestor", sha, tip]));
  } catch {
    return false;
  }
}

// The ref a lane is rebased onto. Unpushed commits on local main (lanes merged
// serially, pushed once at the end) must be part of it, or the ff-only merge
// into main can never succeed.
function mergeBaseRef(root, hasRemote) {
  if (!hasRemote || !gitOk(root, ["rev-parse", "--verify", "--quiet", "refs/remotes/origin/main"]))
    return "main";
  const contains = (ref, ancestor) => gitOk(root, ["merge-base", "--is-ancestor", ancestor, ref]);
  if (contains("refs/heads/main", "refs/remotes/origin/main")) return "main";
  if (contains("refs/remotes/origin/main", "refs/heads/main")) return "origin/main";
  throw new Error(
    "main and origin/main have diverged — reconcile them in the main checkout before merging",
  );
}

export function mergeWorktree(root, slug, { push = false, reconcile = false } = {}) {
  const branch = `wt/${slug}`;
  if (!gitOk(root, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`])) {
    throw new Error(`branch ${branch} does not exist — nothing to merge`);
  }
  // Guard BEFORE any mutation: rebasing inside the main checkout would
  // rewrite the live tree's history when the worktree is missing.
  const cur = git(root, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (cur !== "main")
    throw new Error(`main checkout is on "${cur}" — switch it to main before merging`);
  const wt = git(root, ["worktree", "list", "--porcelain"])
    .split("\n")
    .filter((l) => l.startsWith("worktree "))
    .map((l) => l.slice("worktree ".length))
    .find(
      (d) =>
        gitOk(root, ["-C", d, "rev-parse", "--abbrev-ref", "HEAD"]) &&
        git(root, ["-C", d, "rev-parse", "--abbrev-ref", "HEAD"]) === branch,
    );
  if (!wt)
    throw new Error(
      `no worktree has ${branch} checked out — recreate it (create ${slug}) or nuke the branch`,
    );
  const hasRemote = gitOk(root, ["remote", "get-url", "origin"]);
  if (hasRemote) {
    try {
      git(root, ["fetch", "origin"]);
    } catch (err) {
      console.error(`fetch origin failed (${err.message}) — continuing with local base`);
    }
  }
  if (push && !hasRemote) throw new Error("no origin remote — cannot push");
  const base = mergeBaseRef(root, hasRemote);
  // S6 guard — AFTER base resolution and BEFORE the rebase (which would mutate
  // the wt history): when both the base ref and wt/<slug> changed skill-source or
  // generated paths since their merge-base, the rebase + ff-only merge would
  // fight over derived trees. Abort deterministically with zero mutation.
  // Both sides are compared with merge-base(base, branch), and the main side is
  // `base` itself: a local main behind origin/main would miss origin's changes,
  // and would refuse a lane already rebased onto them.
  const mb = git(root, ["merge-base", base, branch]);
  const baseTouchedGuard = gitDiffDirty(root, mb, base, S6_GUARD_PATHS);
  const wtTouchedGuard = gitDiffDirty(root, mb, branch, S6_GUARD_PATHS);
  if (baseTouchedGuard && wtTouchedGuard)
    throw new Error(
      `merge guard (S6): both ${base} and ${branch} changed ${S6_GUARD_PATHS_HELP} since ${mb} — refusing to merge (serialize-by-abort). Resolve in the worktree, then retry: git rebase ${base}, regenerate pack + capabilities + README matrix (node scripts/pack-bootstrap.mjs), commit`,
    );
  // T010 clean-main precondition — BEFORE the rebase (zero mutation on refusal):
  // refuse a merge whose updated paths collide with uncommitted main edits, or
  // stash those tracked edits behind the explicit --reconcile opt-in.
  const reconcileStash = guardDirtyMain(root, slug, branch, base, { reconcile });
  const hasOwnCommits = git(root, ["rev-list", "--count", `${base}..${branch}`]) !== "0";
  let verification = null;
  let restored = true;
  try {
    try {
      git(wt, ["rebase", base]);
    } catch (err) {
      try {
        git(wt, ["rebase", "--abort"]);
        console.error("rebase failed and was aborted — worktree restored to its pre-rebase state");
      } catch {
        console.error(
          "rebase failed; automatic abort failed — run: git -C <worktree> rebase --abort",
        );
      }
      throw err;
    }
    const preMergeMain = git(root, ["rev-parse", "refs/heads/main"]);
    git(root, ["merge", "--ff-only", branch]);
    const postMergeMain = git(root, ["rev-parse", "refs/heads/main"]);
    if (hasOwnCommits)
      git(root, ["config", landedKey(branch), git(root, ["rev-parse", `refs/heads/${branch}`])]);
    // S6 post-merge step: skill-source/generated merges get a CHECK-ONLY
    // verification in the main checkout (never a repairing pack write — R7).
    if (
      postMergeMain !== preMergeMain &&
      gitDiffDirty(root, preMergeMain, postMergeMain, S6_GUARD_PATHS)
    )
      verification = verifyMergedMain(root);
  } finally {
    // After the check-only verification (which needs a clean tree), and also on
    // a failed rebase/merge: never strand a reconcile stash.
    restored = restoreReconcileStash(root, reconcileStash);
  }
  // Only "not a skills checkout" means there was nothing to verify.
  const unverified = verification?.verified === false && verification.reason !== "no-structure";
  let pushed = false;
  let pushError = null;
  if (push && unverified) pushError = `not pushed: main is unverified (${verification.reason})`;
  else if (push) {
    try {
      git(root, ["push", "origin", "main"]);
      pushed = true;
    } catch (err) {
      pushError = `push failed: ${String(err.stderr || err.message).trim()}`;
    }
  }
  return { dir: wt, branch, pushed, pushError, verification, restored };
}

// --- T008: safe branch reaping ---------------------------------------------
// A branch is "fully merged" when every commit it points at is reachable from
// main (`git merge-base --is-ancestor`). This is stricter than `git branch
// --merged` (which wrongly treats any ancestor as merged) and is the exact
// safety property nuke needs before deleting the branch.
function isBranchMergedIntoMain(root, branch) {
  return gitOk(root, ["merge-base", "--is-ancestor", `refs/heads/${branch}`, "main"]);
}

// True when any registered worktree currently has `branch` checked out. A nuke
// must never delete a branch that is live in another worktree.
function isBranchCheckedOut(root, branch) {
  const ref = `refs/heads/${branch}`;
  return worktreeRecords(root).some((r) => !r.detached && r.branch === ref);
}

// Delete a branch without ever forcing an unverified path: `git branch -d`
// (safe delete) unless the caller explicitly forced. Failures are reported and
// never fatal so a partial nuke stays recoverable (rerun nuke).
function deleteBranch(root, branch, { force = false } = {}) {
  try {
    git(root, ["branch", force ? "-D" : "-d", branch]);
    return true;
  } catch (err) {
    console.error(
      `warning: branch ${branch} kept (${String(err.message).split("\n")[0]}) — rerun nuke`,
    );
    return false;
  }
}

// The registered worktree of a slug that no longer has wt/<slug> checked out,
// found by where `create` could have put it.
function findDisplacedWorktree(root, slug, bases) {
  // `../x` must not reach a worktree outside the bases.
  if (!SLUG_RE.test(slug)) return undefined;
  const places = bases.filter(Boolean).map((base) => path.join(path.resolve(base), slug));
  for (const entry of listRegistry(root))
    if (entry.kind === "worktree" && entry.branch === `wt/${slug}`) places.push(entry.path);
  return worktreeRecords(root)
    .slice(1)
    .find((r) => places.some((place) => samePath(r.dir, place)));
}

export function removeWorktree(
  root,
  slug,
  { force = false, managedRoot = MANAGED_WORKTREE_ROOT, dir: baseDir = null } = {},
) {
  const branch = `wt/${slug}`;
  const onBranch = worktreeRecords(root).find((r) => r.branch === `refs/heads/${branch}`);
  const entry = onBranch ?? findDisplacedWorktree(root, slug, [managedRoot, baseDir]);
  if (!entry) {
    if (slug === "main") throw new Error("refusing to remove the main checkout");
    // The branch may exist without a worktree (removed manually, or a nuke
    // interrupted between its two steps). Clean up the branch instead of
    // dying with a confusing 'no worktree found'.
    if (gitOk(root, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`])) {
      // Same unmerged-protection as the worktree path: a branch holding
      // commits absent from main must not die via the recovery path.
      if (!isBranchMergedIntoMain(root, branch) && !force)
        throw new Error(
          `branch ${branch} is not merged into main — merge it first or pass --force`,
        );
      if (isBranchCheckedOut(root, branch))
        throw new Error(`branch ${branch} is checked out in another worktree — refusing to delete`);
      const branchDeleted = deleteBranch(root, branch, { force });
      return { dir: null, branch, branchDeleted };
    }
    throw new Error(`no worktree for ${slug} found`);
  }
  if (samePath(entry.dir, worktreeRecords(root)[0].dir))
    throw new Error("refusing to remove the main checkout");
  if (samePath(entry.dir, root))
    throw new Error("refusing to remove the current worktree (run this from the main checkout)");
  if (!fs.existsSync(entry.dir)) {
    // Registration exists but the directory is gone (pruned manually):
    // clean up the stale registration so `worktree remove` can proceed, then
    // reap a merged, unchecked-out branch if one survives.
    git(root, ["worktree", "prune"]);
    // A locked registration survives the prune.
    if (worktreeRecords(root).some((r) => r.dir === entry.dir))
      throw new Error(
        `worktree registration ${entry.dir} was not pruned (locked?) — run git worktree unlock first`,
      );
    let branchDeleted = false;
    if (
      isBranchMergedIntoMain(root, branch) &&
      !isBranchCheckedOut(root, branch) &&
      gitOk(root, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`])
    )
      branchDeleted = deleteBranch(root, branch, { force });
    return { dir: entry.dir, branch, pruned: true, branchDeleted };
  }
  if (!onBranch && !force) {
    const where = entry.detached ? "has a detached HEAD" : `is on ${entry.branch}`;
    throw new Error(
      `worktree ${entry.dir} ${where}, not ${branch} — finish any rebase or bisect and switch back to ${branch}, or pass --force`,
    );
  }
  const status = worktreeStatus(entry.dir);
  if (status === null && !force)
    throw new Error(
      `worktree ${entry.dir} exists but its git status is unavailable — repair it or pass --force`,
    );
  if (status && !force)
    throw new Error(`worktree ${entry.dir} has uncommitted changes — commit/stash or pass --force`);
  // Fully merged (ancestor-of-main) guard. The helper always merges ff-only, so
  // a merged branch is an ancestor of main; a branch with commits main lacks is
  // refused unless --force.
  if (!isBranchMergedIntoMain(root, branch) && !force)
    throw new Error(`branch ${branch} is not merged into main — merge it first or pass --force`);
  git(root, ["worktree", "remove", ...(force ? ["--force"] : []), entry.dir]);
  // Branch second (git refuses to delete a checked-out branch). Never delete a
  // branch live in another worktree; if deletion fails the state is recoverable
  // (rerunning nuke takes the branch-only path above).
  let branchDeleted = false;
  if (gitOk(root, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`])) {
    if (isBranchCheckedOut(root, branch)) {
      console.error(`warning: branch ${branch} is checked out in another worktree — kept`);
    } else {
      branchDeleted = deleteBranch(root, branch, { force });
    }
  }
  return { dir: entry.dir, branch, branchDeleted };
}

// F8-12: reap foreign/stale worktree registrations. The Aug-20 history purge
// left a detached-HEAD safety worktree (/tmp/head-check) registered forever:
// prune never fires while its directory exists, and nuke cannot match it
// (detached = no branch). Policy: main checkout, managed wt/<slug> worktrees
// and unfinished git operations are untouchable here; anything else is removed
// when clean, --force covering what could lose work, plus one `worktree prune`
// pass for registrations whose directory is already gone.
export function pruneWorktrees(root, { force = false, managedRoot = MANAGED_WORKTREE_ROOT } = {}) {
  const records = worktreeRecords(root);
  const removed = [];
  const skipped = [];
  const note = (entry, action, detail, outcome) =>
    appendSessionTrace(root, action, entry.dir, detail, outcome);
  const skip = (entry, reason) => {
    skipped.push({ dir: entry.dir, branch: entry.branch, reason });
    note(entry, "prune-skip", reason, "skipped");
  };
  // records[0] is the main checkout, which `root` need not be.
  for (const entry of records.slice(1)) {
    if (samePath(entry.dir, root)) continue;
    if (!fs.existsSync(entry.dir)) {
      // A registration whose directory is gone is stale no matter whose it
      // was — clear it (the branch, if any, survives for nuke-style cleanup).
      removed.push({ dir: entry.dir, branch: entry.branch, kind: "missing" });
      note(entry, "prune-remove", "registration without a directory", "pruned");
      continue;
    }
    if (!entry.detached && entry.branch?.startsWith("refs/heads/wt/")) continue;
    const operation = operationInProgress(entry.dir);
    if (operation) {
      // A managed worktree looks detached while it is mid-rebase or mid-bisect.
      skip(entry, `${operation} in progress — finish or abort it first`);
      continue;
    }
    if (isDirAtOrUnder(process.cwd(), entry.dir)) {
      skip(entry, "current process directory");
      continue;
    }
    const status = worktreeStatus(entry.dir);
    if (!force) {
      let reason = null;
      if (status === null) reason = "status unavailable — repair it or rerun with --force";
      else if (status !== "") reason = "dirty — rerun with --force";
      else if (entry.detached && isDirUnder(entry.dir, managedRoot))
        reason = "detached worktree under the managed root — rerun with --force";
      else if (
        entry.detached &&
        git(entry.dir, ["for-each-ref", "--count=1", "--contains", "HEAD"]) === ""
      )
        reason = "detached HEAD holds commits no ref reaches — rerun with --force";
      if (reason) {
        skip(entry, reason);
        continue;
      }
    }
    try {
      // Without --force git re-checks cleanliness itself.
      git(root, ["worktree", "remove", ...(status === "" ? [] : ["--force"]), entry.dir]);
    } catch (err) {
      skip(entry, `git worktree remove failed: ${String(err.stderr || err.message).trim()}`);
      continue;
    }
    const kind = entry.detached ? "detached" : "foreign";
    removed.push({ dir: entry.dir, branch: entry.branch, kind });
    note(entry, "prune-remove", `${kind} worktree`, "removed");
  }
  // One prune pass clears every registration whose directory is gone.
  git(root, ["worktree", "prune", "-v"]);
  return { removed, skipped };
}

// --- T004: safe, registry-driven cleanup -----------------------------------
// Cleanup is DRY-RUN by default and removes only two classes of resource:
//   1. a registry "worktree" entry whose absolute path resolves strictly under
//      MANAGED_WORKTREE_ROOT, whose branch matches ^wt/, that git still lists
//      as that exact non-detached worktree, that is clean, that is not the
//      current process directory, and whose own work is merged into main;
//   2. a registry "tempdir" entry whose path resolves under the allowlist
//      (/tmp/csm-… or /tmp/opencode/csm-…) and that is not the current process
//      directory (or an ancestor of it), whose owner process is no longer
//      running, and that is not kept on purpose (or is named to be removed).
// Everything else is REFUSED, never guessed. Removal uses no --force, tolerates
// paths that already vanished, is idempotent, and traces each removal/refusal.
// `keepIgnored` (the create-time sweep) also refuses a worktree holding ignored
// files, which `git worktree remove` would delete without asking.

const TEMP_DIR_ALLOWLIST = ["/tmp/csm-", "/tmp/opencode/csm-"];

// Strict directory containment: equal paths and path-prefix collisions
// (/root/a vs /root/ab) are NOT "under".
export function isDirUnder(target, parent) {
  const t = canonicalPath(target);
  const p = canonicalPath(parent);
  return t !== p && t.startsWith(p + path.sep);
}

// Where removing `target` would really act: parents resolved, a final symlink
// kept as itself (removing it removes only the link).
function removalPath(target) {
  const abs = path.resolve(target);
  return path.join(canonicalPath(path.dirname(abs)), path.basename(abs));
}

function hasPrefix(value, prefixes) {
  return prefixes.some((prefix) => value.startsWith(prefix) && value.length > prefix.length);
}

// Both the spelling and the place it resolves to must be allowlisted. Only /tmp
// itself may be a symlink (macOS: /private/tmp).
export function isAllowlistedTempDir(target) {
  const tmp = canonicalPath("/tmp");
  const canonical = TEMP_DIR_ALLOWLIST.map((prefix) => tmp + prefix.slice("/tmp".length));
  return (
    hasPrefix(path.resolve(target), [...TEMP_DIR_ALLOWLIST, ...canonical]) &&
    hasPrefix(removalPath(target), canonical)
  );
}

// True when the worktree holds git-ignored files other than node_modules/
// directories, or when that cannot be established.
function holdsIgnoredFiles(dir) {
  const args = ["status", "--porcelain", "-z", "--ignored", "--untracked-files=normal"];
  try {
    return gitRaw(dir, args)
      .split("\0")
      .some((field) => field.startsWith("!! ") && !/(^|\/)node_modules\/$/.test(field.slice(3)));
  } catch {
    return true;
  }
}

function worktreeRecords(root) {
  const lines = git(root, ["worktree", "list", "--porcelain"]).split("\n");
  const records = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].startsWith("worktree ")) {
      records.push({ dir: lines[i].slice("worktree ".length), branch: null, detached: false });
    } else if (lines[i].startsWith("branch ")) {
      records[records.length - 1].branch = lines[i].slice("branch ".length);
    } else if (lines[i].startsWith("detached")) {
      records[records.length - 1].detached = true;
    }
  }
  return records;
}

export function cleanup(
  root,
  {
    apply = false,
    managedRoot = MANAGED_WORKTREE_ROOT,
    tempDirs = true,
    removeKept = [],
    keepIgnored = false,
  } = {},
) {
  const mainRoot = path.resolve(root);
  const mRoot = path.resolve(managedRoot);
  const ownDir = process.cwd();
  const holdsOwnDir = (target) => isDirAtOrUnder(ownDir, target);
  const removed = [];
  const refused = [];
  const tolerated = [];
  const skipped = [];
  if (removeKept.some((dir) => typeof dir !== "string" || dir === ""))
    throw new Error("--remove-kept needs a directory");
  const namedKept = new Set(removeKept.map((dir) => canonicalPath(dir)));

  const skip = (entry, target, reason) => {
    skipped.push({ kind: entry.kind, path: target, reason });
    appendSessionTrace(root, "cleanup-skip", target, `${entry.kind} skipped: ${reason}`, "skipped");
  };
  const refuse = (entry, target, reason) => {
    refused.push({ kind: entry.kind, path: target, reason });
    appendSessionTrace(
      root,
      "cleanup-refuse",
      target,
      `${entry.kind} refused: ${reason}`,
      "refused",
    );
  };
  const clear = (entry, target, outcome) => {
    // F2.1: a dry-run must not mutate the registry or write a removal trace.
    // Report the stale/missing entry and change nothing on disk.
    if (apply) {
      unregisterTemp(target, root);
      appendSessionTrace(root, "cleanup-remove", target, `${entry.kind} already gone`, outcome);
    }
    tolerated.push({ kind: entry.kind, path: target, outcome, planned: !apply });
  };

  const entries = listRegistry(root);
  for (const entry of entries) {
    const target = path.resolve(entry.path);

    if (entry.kind === "worktree") {
      if (samePath(target, worktreeRecords(root)[0].dir)) {
        refuse(entry, target, "main checkout");
        continue;
      }
      // `root` is the worktree the command runs from, which may be a linked one.
      if (samePath(target, mainRoot)) {
        refuse(entry, target, "current worktree (run this from the main checkout)");
        continue;
      }
      if (!isDirUnder(target, mRoot)) {
        refuse(entry, target, `outside managed worktree root ${mRoot}`);
        continue;
      }
      if (typeof entry.branch !== "string" || !entry.branch.startsWith("wt/")) {
        refuse(entry, target, "branch does not match ^wt/");
        continue;
      }
      if (!fs.existsSync(target)) {
        clear(entry, target, "already-missing");
        continue;
      }
      const record = worktreeRecords(root).find((r) => samePath(r.dir, target));
      if (!record) {
        refuse(entry, target, "not a registered git worktree (foreign/detached)");
        continue;
      }
      if (record.detached || record.branch !== `refs/heads/${entry.branch}`) {
        refuse(entry, target, "git worktree branch is detached or foreign");
        continue;
      }
      if (holdsOwnDir(target)) {
        refuse(entry, target, "current process directory");
        continue;
      }
      const status = worktreeStatus(target);
      if (status === null) {
        refuse(entry, target, "worktree status unavailable");
        continue;
      }
      if (status !== "") {
        refuse(entry, target, "worktree is dirty");
        continue;
      }
      if (!isBranchMergedIntoMain(root, entry.branch)) {
        refuse(entry, target, `branch ${entry.branch} is not merged into main`);
        continue;
      }
      if (!hasLandedWork(root, entry.branch)) {
        refuse(entry, target, `branch ${entry.branch} has no landed work of its own (not started)`);
        continue;
      }
      if (keepIgnored && holdsIgnoredFiles(target)) {
        refuse(entry, target, "holds ignored files; remove it with cleanup --apply or nuke");
        continue;
      }
      if (!apply) {
        removed.push({ kind: "worktree", path: target, branch: entry.branch, planned: true });
        continue;
      }
      try {
        git(root, ["worktree", "remove", target]);
      } catch (err) {
        refuse(entry, target, `git worktree remove failed: ${String(err.message).split("\n")[0]}`);
        continue;
      }
      unregisterTemp(target, root);
      removed.push({ kind: "worktree", path: target, branch: entry.branch });
      appendSessionTrace(
        root,
        "cleanup-remove",
        target,
        "clean, merged managed worktree",
        "removed",
      );
      continue;
    }

    // kind === "tempdir"
    if (!tempDirs) continue;
    // A registered dir is not "unknown", even when refused below.
    const named = namedKept.delete(canonicalPath(target));
    if (!isAllowlistedTempDir(target)) {
      refuse(entry, target, "not under temp allowlist (/tmp/csm-* or /tmp/opencode/csm-*)");
      continue;
    }
    if (holdsOwnDir(target)) {
      refuse(entry, target, "current process directory");
      continue;
    }
    // Before the existence check: an owner registers its directory first.
    let current = entry;
    if (!ownerAlive(current)) {
      // An owner marks what it keeps before it exits: look again once it has.
      current = lookupTemp(target, root) ?? current;
    }
    if (ownerAlive(current)) {
      skip(entry, target, `owner process ${current.pid} is still running`);
      continue;
    }
    if (!fs.existsSync(target)) {
      clear(entry, target, "already-missing");
      continue;
    }
    if (current.kept === true && !named) {
      skip(
        entry,
        target,
        `kept on purpose; remove it with: node scripts/wt-session.mjs cleanup --apply --remove-kept ${target}`,
      );
      continue;
    }
    if (!apply) {
      removed.push({ kind: "tempdir", path: target, planned: true });
      continue;
    }
    try {
      fs.rmSync(removalPath(target), { recursive: true, force: true });
    } catch (err) {
      refuse(entry, target, `fs.rm failed: ${String(err.message).split("\n")[0]}`);
      continue;
    }
    unregisterTemp(target, root);
    removed.push({ kind: "tempdir", path: target });
    appendSessionTrace(root, "cleanup-remove", target, "allowlisted temp dir", "removed");
  }

  const unknownKept = [...namedKept];
  for (const dir of unknownKept)
    refuse({ kind: "tempdir" }, dir, "--remove-kept names no registered temp dir");

  return { apply, removed, refused, tolerated, skipped, unknownKept };
}

// T008: `create` auto-sweeps stale managed worktrees before allocating a new
// one: `cleanup --apply` (never --force), so every refusal is preserved. Temp
// dirs are left to an explicit `cleanup`: a registered one may be in use by a
// process that is still running.
export function sweepStaleResources(root, { managedRoot = MANAGED_WORKTREE_ROOT } = {}) {
  return cleanup(root, { apply: true, managedRoot, tempDirs: false, keepIgnored: true });
}

// T008: READ-ONLY leftover check. Reports, and never deletes:
//   - managed wt/<slug> worktrees still registered strictly under managedRoot,
//     excluding the active session's own worktree (the one containing the cwd);
//   - local wt/* branches fully merged into main and checked out nowhere.
// It runs only git read commands and fs existence probes; the caller decides
// whether a non-empty report is fatal (warn-only by default).
export function detectLeftovers(root, { managedRoot = MANAGED_WORKTREE_ROOT } = {}) {
  const mRoot = path.resolve(managedRoot);
  const mainRoot = path.resolve(root);
  const worktrees = [];
  const checkedOut = new Set();
  for (const record of worktreeRecords(root)) {
    if (!record.detached && typeof record.branch === "string") {
      checkedOut.add(
        record.branch.startsWith("refs/heads/")
          ? record.branch.slice("refs/heads/".length)
          : record.branch,
      );
    }
    if (record.detached) continue;
    if (typeof record.branch !== "string" || !record.branch.startsWith("refs/heads/wt/")) continue;
    if (!isDirUnder(record.dir, mRoot)) continue;
    if (isDirAtOrUnder(process.cwd(), record.dir)) continue;
    const branch = record.branch.slice("refs/heads/".length);
    worktrees.push({
      path: path.resolve(record.dir),
      branch,
      landed: hasLandedWork(root, branch),
    });
  }
  const branches = [];
  let refs = [];
  try {
    refs = git(root, ["for-each-ref", "--format=%(refname:short)", "refs/heads/wt"])
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    refs = [];
  }
  for (const branch of refs) {
    if (checkedOut.has(branch)) continue;
    if (!isBranchMergedIntoMain(root, branch)) continue;
    branches.push({ branch, merged: true, landed: hasLandedWork(root, branch) });
  }
  return { root: mainRoot, managedRoot: mRoot, worktrees, branches };
}

// Human-readable, read-only leftover report (never a mutation).
export function formatLeftovers(report) {
  const { worktrees = [], branches = [] } = report;
  if (worktrees.length === 0 && branches.length === 0)
    return ["leftover check: none (no managed worktrees or merged wt/ branches remain)"];
  const lines = [
    `WARN leftover check: ${worktrees.length} managed worktree(s) and ${branches.length} merged branch(es) remain`,
  ];
  for (const w of worktrees)
    lines.push(
      `  leftover worktree: ${w.path} (${w.branch}) (may be active${w.landed ? "" : "; no landed work, so cleanup keeps it"})`,
    );
  for (const b of branches)
    lines.push(
      `  leftover merged branch: ${b.branch}${b.landed ? "" : " (no commits of its own)"}`,
    );
  lines.push(
    "leftover check: read-only — nothing was deleted; reap with `wt-session nuke`/`cleanup --apply`",
  );
  return lines;
}

async function main() {
  try {
    const args = parseArgs(process.argv.slice(2));
    // F6.3: resolveRoot runs git, so it must sit inside the try/catch — a
    // non-git cwd must not produce an unhandled rejection and skip the flush.
    const root = resolveRoot(args.root);
    const managedRoot = args.managedRoot ? path.resolve(args.managedRoot) : MANAGED_WORKTREE_ROOT;
    if (args.action === "create") {
      if (!args.slug || !SLUG_RE.test(args.slug))
        throw new Error("usage: wt-session create <goal-slug> (lowercase, hyphens)");
      // Auto-sweep stale managed resources before allocating the new worktree.
      // Sweep failures are advisory: never block creating the goal worktree.
      try {
        const swept = sweepStaleResources(root, { managedRoot });
        for (const r of swept.removed) console.log(`swept stale ${r.kind} ${r.path}`);
        for (const r of swept.refused)
          console.log(`sweep skipped ${r.kind} ${r.path}: ${r.reason}`);
      } catch (err) {
        console.error(`warning: stale-resource sweep failed (${err.message}) — continuing`);
      }
      const { dir, branch } = createWorktree(
        root,
        args.slug,
        worktreeBase(root, args.dir, managedRoot),
      );
      registerTemp({ kind: "worktree", path: dir, branch, runId: RUN_ID }, root);
      appendSessionTrace(
        root,
        "create-worktree",
        dir,
        `create worktree for ${args.slug}`,
        "created",
      );
      const setup = args.setup ? setupWorktree(dir) : { skipped: true };
      console.log(`created worktree: ${dir}`);
      console.log(`branch: ${branch}`);
      console.log(`setup: ${args.setup ? JSON.stringify(setup) : "skipped (--no-setup)"}`);
      console.log(`run the goal inside the worktree:`);
      console.log(`  cd ${dir}`);
      console.log(`  opencode run "<goal>"   # or csm-grill/csm-plan/csm-build there`);
      console.log(`when done: node scripts/wt-session.mjs merge ${args.slug} [--push]`);
    } else if (args.action === "list") {
      console.log(listWorktrees(root));
    } else if (args.action === "merge") {
      if (!args.slug) throw new Error("usage: wt-session merge <goal-slug> [--push] [--reconcile]");
      const result = mergeWorktree(root, args.slug, {
        push: args.push,
        reconcile: args.reconcile,
      });
      const { dir, branch, pushed, pushError, verification, restored } = result;
      const failedCheck =
        verification?.verified === false && ["parity", "check-suite"].includes(verification.reason);
      let outcome = "merged";
      if (!restored) outcome = "merged-stash-not-restored";
      else if (verification?.verified === false && verification.reason !== "no-structure")
        outcome = "merged-unverified";
      else if (pushError) outcome = "merged-push-failed";
      // F3.1: merging must NOT unregister the worktree — it still exists on
      // disk. Keeping the registry entry lets `cleanup` reap the merged-but-
      // present worktree and preserves interruption safety.
      appendSessionTrace(
        root,
        "merge-worktree",
        dir || branch,
        `merge ${branch} into main${pushError ? ` (${pushError})` : ""}`,
        outcome,
      );
      console.log(`merged ${branch} into main (ff-only)`);
      if (pushed) console.log("pushed origin main");
      if (pushError) process.stderr.write(`wt-session: ${pushError}\n`);
      if (!restored || failedCheck || pushError) process.exitCode = 1;
      console.log(`cleanup: node scripts/wt-session.mjs nuke ${args.slug}`);
    } else if (args.action === "prune") {
      const result = pruneWorktrees(root, { force: args.force, managedRoot });
      for (const r of result.removed)
        console.log(
          r.kind === "missing"
            ? `pruned stale registration ${r.dir}`
            : `removed ${r.kind} worktree ${r.dir}`,
        );
      for (const sk of result.skipped) console.log(`skipped ${sk.dir}: ${sk.reason}`);
      if (result.removed.length === 0 && result.skipped.length === 0)
        console.log("nothing to prune");
    } else if (args.action === "nuke") {
      if (!args.slug) throw new Error("usage: wt-session nuke <goal-slug> [--force]");
      let nuked;
      try {
        nuked = removeWorktree(root, args.slug, {
          force: args.force,
          managedRoot,
          dir: args.dir,
        });
      } catch (err) {
        appendSessionTrace(root, "nuke-refuse", `wt/${args.slug}`, err.message, "refused");
        throw err;
      }
      const { dir, branch, pruned, branchDeleted } = nuked;
      const kept = branchDeleted ? `deleted branch ${branch}` : `branch ${branch} kept`;
      if (dir === null) {
        // Only the branch was there: no worktree was removed, so none is claimed.
        const expected = path.join(worktreeBase(root, args.dir, managedRoot), args.slug);
        if (!fs.existsSync(expected)) unregisterTemp(expected, root);
        appendSessionTrace(
          root,
          "nuke-branch",
          branch,
          "no registered worktree for this slug",
          branchDeleted ? "branch-deleted" : "branch-kept",
        );
        console.log(`no registered worktree for ${args.slug}; nothing removed from disk`);
      } else {
        unregisterTemp(dir, root);
        appendSessionTrace(
          root,
          "nuke-worktree",
          dir,
          `nuke worktree ${branch}`,
          pruned ? "pruned" : "removed",
        );
        console.log(
          pruned ? `pruned stale worktree registration ${dir}` : `removed worktree ${dir}`,
        );
      }
      console.log(kept);
    } else if (args.action === "cleanup") {
      const result = cleanup(root, {
        apply: args.apply,
        managedRoot,
        removeKept: args.removeKept,
      });
      for (const r of result.removed)
        console.log(`${args.apply ? "removed" : "would remove"} ${r.kind} ${r.path}`);
      for (const r of result.tolerated)
        console.log(
          `${args.apply ? "tolerated" : "would tolerate"} missing ${r.kind} ${r.path}` +
            (args.apply ? " (registry entry cleared)" : " (registry entry left intact)"),
        );
      for (const r of result.skipped) console.log(`skipped ${r.kind} ${r.path}: ${r.reason}`);
      for (const r of result.refused) console.log(`refused ${r.kind} ${r.path}: ${r.reason}`);
      if (
        result.skipped.length === 0 &&
        result.removed.length === 0 &&
        result.refused.length === 0 &&
        result.tolerated.length === 0
      )
        console.log("nothing to clean");
      if (!args.apply && result.removed.length > 0)
        console.log("dry run: re-run with --apply to remove");
      // A mistyped path is the caller's error; other refusals are policy.
      if (result.unknownKept.length > 0) process.exitCode = 1;
    } else if (args.action === "leftover") {
      const report = detectLeftovers(root, { managedRoot });
      for (const line of formatLeftovers(report)) console.log(line);
      if (args.strict && report.worktrees.length + report.branches.length > 0) process.exitCode = 1;
    } else {
      throw new Error(
        `usage: wt-session <create|list|merge|nuke|prune|cleanup|leftover> [args] (see header for details)`,
      );
    }
  } catch (err) {
    process.stderr.write(`wt-session: ${err.message}\n`);
    process.exitCode = 1;
  }
  await flushTraces();
}

// Both sides are resolved: run through a symlink, a plain path comparison would
// skip main() and exit 0 having done nothing.
function isDirectInvocation() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectInvocation()) {
  await main();
}

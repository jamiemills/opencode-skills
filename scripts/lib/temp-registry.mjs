// Durable, lock-free registry of temporary resources (worktrees + temp dirs)
// created by the session helpers.
//
// F3.3: the old single-file read-modify-write lost concurrent entries. Entries
// now live as one JSON file per normalized path under the shared repo state dir
// (`<git-common-dir>/csm/state/registry.d/`), so two processes registering two
// different paths never touch the same file and no lock is needed. Each write
// is same-directory tmp + rename (atomic on local POSIX; EXDEV is impossible),
// so a concurrent reader never observes a torn entry.
//
// File name: `<sha256hex(canonical path)>.json` (full digest, never
// truncated). Entry shape: { kind: "worktree" | "tempdir", path (absolute),
// branch?, runId, ts (UTC ISO, ends with Z), pid?, started?, kept? }. Entries are
// deduplicated by resolved path — re-registering a path overwrites its single
// file in place. `pid` (with `started`, the process start time, to detect pid
// reuse) names the process that still owns the resource; `kept` marks one that
// was retained on purpose.
//
// This module never deletes anything on its own; `unregister` is the only
// remover and it only unlinks a registry entry file.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { createHash, randomBytes } from "node:crypto";
import { repoMainRoot, repoStateDir } from "./repo-state.mjs";

const STATE_DIR = path.join(".agents", "state");
const REGISTRY_BASENAME = "temp-registry.json";
const REGISTRY_DIRNAME = "registry.d";
const SENTINEL_BASENAME = ".migrated";
const KINDS = new Set(["worktree", "tempdir"]);

function utcNow() {
  return new Date().toISOString();
}

function isUtc(ts) {
  return typeof ts === "string" && ts.endsWith("Z") && !Number.isNaN(Date.parse(ts));
}

function defaultRoot(root) {
  return root ? path.resolve(root) : process.cwd();
}

// The legacy single-file registry path. Kept as the migration source (and for
// backwards compatibility); the live registry is the per-entry directory below.
export function registryPath(root = process.cwd()) {
  return path.join(defaultRoot(root), STATE_DIR, REGISTRY_BASENAME);
}

// The per-entry registry directory under the shared repo state dir. `repoStateDir`
// resolves the git *common* dir, so every linked worktree of a repository reads
// and writes the same registry.
export function registryDir(root = process.cwd()) {
  return path.join(repoStateDir(defaultRoot(root)), REGISTRY_DIRNAME);
}

// The real path of the deepest existing ancestor plus the remainder, so a path
// spells the same before and after it is removed (on macOS /tmp is a symlink).
export function canonicalPath(target) {
  const abs = path.resolve(target);
  try {
    return fs.realpathSync(abs);
  } catch {
    const parent = path.dirname(abs);
    return parent === abs ? abs : path.join(canonicalPath(parent), path.basename(abs));
  }
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

export function entryId(target) {
  return sha256(canonicalPath(target));
}

// The canonical id first, then the as-spelled id that entries registered for a
// not-yet-existing path used to be filed under.
function entryIds(target) {
  return [...new Set([entryId(target), sha256(path.resolve(target))])];
}

function randomToken() {
  return randomBytes(6).toString("hex");
}

// Zero and negative values address process groups, so they never name an owner.
function isPid(value) {
  return Number.isSafeInteger(value) && value > 0;
}

// The start time in the text of /proc/<pid>/stat (field 22); null when the line
// is too short. The command name (field 2) may itself hold spaces and ")".
export function procStartTime(statText) {
  return statText.slice(statText.lastIndexOf(")") + 2).split(" ")[19] || null;
}

// When a process started, as an opaque token; null when it cannot be told.
function processStart(pid) {
  try {
    if (process.platform === "linux") {
      return procStartTime(fs.readFileSync(`/proc/${pid}/stat`, "utf8"));
    }
    const started = execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8",
      env: { ...process.env, LC_ALL: "C", TZ: "UTC0" },
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return started || null;
  } catch {
    return null;
  }
}

// Is the process that owns this entry still running? An entry without an owner
// has none. Whatever cannot be disproved counts as running.
export function ownerAlive(entry) {
  if (!isPid(entry?.pid)) return false;
  try {
    process.kill(entry.pid, 0);
  } catch (err) {
    if (err.code === "ESRCH") return false;
  }
  if (typeof entry.started !== "string") return true;
  const started = processStart(entry.pid);
  return started === null || started === entry.started;
}

function isValidEntry(entry) {
  return (
    entry &&
    typeof entry === "object" &&
    !Array.isArray(entry) &&
    KINDS.has(entry.kind) &&
    typeof entry.path === "string" &&
    entry.path.length > 0
  );
}

// Load the registry as an array, tolerating a missing or corrupt file (an
// unreadable registry is treated as empty, never as a reason to fail).
export function load(root = process.cwd()) {
  return list(root);
}

// Atomic same-directory write: serialize to a unique sibling temp file, then
// rename over the target so a crash mid-write can never leave a truncated
// entry. Temp files (and the `.migrated` sentinel) are never valid entries.
function writeEntry(dir, entry) {
  const id = entryId(entry.path);
  const target = path.join(dir, `${id}.json`);
  const tmp = path.join(dir, `${id}.${process.pid}.${randomToken()}.tmp`);
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(entry, null, 2)}\n`, "utf8");
    fs.renameSync(tmp, target);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // best effort cleanup of the temp file
    }
    throw err;
  }
}

function normalize(entry) {
  if (!entry || typeof entry !== "object") throw new Error("registry entry must be an object");
  if (!KINDS.has(entry.kind))
    throw new Error(`registry entry kind must be one of ${[...KINDS].join(", ")}`);
  if (typeof entry.path !== "string" || entry.path.length === 0)
    throw new Error("registry entry path is required");
  const ts = entry.ts === undefined ? utcNow() : entry.ts;
  if (!isUtc(ts)) throw new Error("registry entry ts must be a UTC ISO timestamp (ends with Z)");
  const normalized = {
    kind: entry.kind,
    path: path.resolve(entry.path),
    runId:
      entry.runId === undefined ? process.env.CSM_RUN_ID || "unattributed" : String(entry.runId),
    ts,
  };
  if (entry.branch !== undefined && entry.branch !== null && entry.branch !== "") {
    normalized.branch = String(entry.branch);
  }
  if (isPid(entry.pid)) {
    normalized.pid = entry.pid;
    if (typeof entry.started === "string" && entry.started !== "")
      normalized.started = entry.started;
  }
  if (entry.kept === true) normalized.kept = true;
  return normalized;
}

// The legacy registry only ever lived in the main checkout; `repoMainRoot`
// resolves that shared main-worktree root (bare-repo and non-git fallbacks
// included) without a second porcelain parser.
function readLegacyEntries(root) {
  const candidates = [];
  const main = repoMainRoot(root);
  candidates.push(path.join(main, STATE_DIR, REGISTRY_BASENAME));
  candidates.push(registryPath(root));
  const seen = new Set();
  const entries = [];
  for (const file of candidates) {
    const resolved = path.resolve(file);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    let raw;
    try {
      raw = fs.readFileSync(resolved, "utf8");
    } catch {
      continue;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!Array.isArray(parsed)) continue;
    for (const entry of parsed) {
      if (isValidEntry(entry)) entries.push(entry);
    }
  }
  return entries;
}

// One-time migration of the legacy single-file registry, guarded by an
// atomically-created `registry.d/.migrated` sentinel (tmp + rename). Entries
// are copied before the sentinel lands, so a crash mid-migration simply re-runs
// (the copy is idempotent). Once the sentinel exists the legacy file is never
// read again — an entry unregistered after migration can never be resurrected.
// The legacy file itself is left in place (never deleted), so no deletion trace
// is owed.
function migrateOnce(root) {
  const dir = registryDir(root);
  fs.mkdirSync(dir, { recursive: true });
  const sentinel = path.join(dir, SENTINEL_BASENAME);
  if (fs.existsSync(sentinel)) return;
  for (const entry of readLegacyEntries(root)) {
    try {
      writeEntry(dir, normalize(entry));
    } catch {
      // A malformed legacy entry is quarantined (skipped), never fatal.
    }
  }
  const tmp = path.join(dir, `${SENTINEL_BASENAME}.${process.pid}.${randomToken()}.tmp`);
  try {
    fs.writeFileSync(tmp, `${JSON.stringify({ ts: utcNow() })}\n`, "utf8");
    fs.renameSync(tmp, sentinel);
  } catch {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // best effort cleanup of the temp file
    }
  }
}

// Register (or update, deduplicated by resolved path) a resource. Returns the
// normalized entry as stored.
export function register(entry, root = process.cwd()) {
  const normalized = normalize(entry);
  migrateOnce(root);
  writeEntry(registryDir(root), normalized);
  return normalized;
}

// Remove a path from the registry. Idempotent: a path that is not registered is
// a no-op and returns false. Returns true when an entry file was removed.
export function unregister(target, root = process.cwd()) {
  if (typeof target !== "string" || target.length === 0) return false;
  migrateOnce(root);
  let removed = false;
  for (const id of entryIds(target)) {
    try {
      fs.unlinkSync(path.join(registryDir(root), `${id}.json`));
      removed = true;
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
  }
  return removed;
}

// The stored entry for a path, or null.
export function lookup(target, root = process.cwd()) {
  for (const id of entryIds(target)) {
    try {
      const file = path.join(registryDir(root), `${id}.json`);
      const entry = JSON.parse(fs.readFileSync(file, "utf8"));
      if (isValidEntry(entry)) return entry;
    } catch {
      // absent or unreadable: try the other spelling
    }
  }
  return null;
}

// Mark a registered resource as retained on purpose, so that `cleanup` leaves it
// after its owner has exited. Returns false when the path is not registered.
export function keep(target, root = process.cwd()) {
  const entry = lookup(target, root);
  if (entry === null) return false;
  register({ ...entry, kept: true }, root);
  return true;
}

const NAME_ATTEMPTS = 16;
let ownStart;

// Create a temp dir inside the `cleanup` allowlist, registered to this process.
// The entry is written BEFORE the directory exists, so a run that dies at any
// point leaves nothing that `wt-session cleanup` cannot see. Returns the
// canonical path.
export function makeSessionTempDir(label, { root = process.cwd(), runId } = {}) {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(label))
    throw new Error("temp dir label must be lowercase letters, digits and hyphens");
  ownStart ??= processStart(process.pid);
  const base = fs.realpathSync("/tmp");
  for (let attempt = 1; ; attempt += 1) {
    const dir = path.join(base, `csm-${label}-${randomToken()}`);
    // Registering an existing name would take over someone else's entry.
    if (fs.existsSync(dir) || lookup(dir, root) !== null) continue;
    register(
      { kind: "tempdir", path: dir, runId, pid: process.pid, started: ownStart ?? undefined },
      root,
    );
    try {
      fs.mkdirSync(dir, { mode: 0o700 });
      return dir;
    } catch (err) {
      unregister(dir, root);
      if (err.code !== "EEXIST" || attempt >= NAME_ATTEMPTS) throw err;
    }
  }
}

// List the live entries. Only `*.json` files are considered (`*.tmp` writes and
// the `.migrated` sentinel are ignored). A malformed file, or one whose
// embedded `path` does not hash to the file's own id, is quarantined — skipped,
// never thrown.
export function list(root = process.cwd()) {
  migrateOnce(root);
  const dir = registryDir(root);
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const entries = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const id = name.slice(0, -".json".length);
    let raw;
    try {
      raw = fs.readFileSync(path.join(dir, name), "utf8");
    } catch {
      continue;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!isValidEntry(parsed)) continue;
    if (!entryIds(parsed.path).includes(id)) continue;
    entries.push({ ...parsed });
  }
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return entries;
}

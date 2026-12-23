import { constants as fsConstants } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readlink, rename, rm, link, unlink } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { parseJson } from "../schema-runtime/index.mjs";

const { O_APPEND, O_CREAT, O_EXCL, O_NOFOLLOW, O_NONBLOCK, O_RDONLY, O_RDWR, O_WRONLY } =
  fsConstants;
// Darwin (macOS 11+, the floor for Node 22) open(2): fail with ELOOP if ANY
// component is a symlink. Not exported by node:fs; EINVAL with O_NOFOLLOW.
const DARWIN_O_NOFOLLOW_ANY = 0x20000000;
const OPEN_ATTEMPTS = 32;
const LOCK_ATTEMPTS = 32;

// Stable diagnostics for operators and replay tests. Callers may add a domain prefix.
export const DURABLE_RECOVERY_CODES = Object.freeze({
  symlink: "unsafe path component",
  "partial-tail": "unterminated JSONL tail",
  "duplicate-identity": "duplicate JSONL identity",
  "durable-locked": "live or unclaimed durable lock",
  "lock-ownership": "lock changed before release",
  "concurrent-replacement": "file changed during read",
});

function failure(code, message, cause) {
  return Object.assign(new Error(message, cause ? { cause } : undefined), { code });
}

// Symlink rule (fail closed): every symlink in a durable path is refused, except
// a root-owned entry directly under a root-owned filesystem root that group and
// others cannot write (macOS /tmp, /var and /etc; merged-/usr /bin). Only root
// can create, replace or retarget such a link. Its target is walked under the
// same rule, so it cannot lead through a user-controllable link.
export function isTrustedSystemSymlink(path, info, parent) {
  return dirname(path) === "/" && info.uid === 0 && parent.uid === 0 && !(parent.mode & 0o022);
}

async function isSystemSymlink(path, info) {
  return dirname(path) === "/" && isTrustedSystemSymlink(path, info, await lstat("/"));
}

// Walk every component and return the path with trusted system links resolved.
async function canonicalDurablePath(absolute, { allowMissingLeaf = false } = {}) {
  let current = resolve("/");
  const pending = absolute.split("/").filter(Boolean);
  let links = 0;
  while (pending.length) {
    const next = resolve(current, pending.shift());
    const info = await lstat(next).catch(() => null);
    if (!info) {
      if (allowMissingLeaf || !pending.length) return resolve(next, ...pending);
    } else if (info.isSymbolicLink()) {
      if (++links > 8 || !(await isSystemSymlink(next, info)))
        throw failure("symlink", "durable paths must not contain symlinks");
      pending.unshift(
        ...resolve(current, await readlink(next))
          .split("/")
          .filter(Boolean),
      );
      current = resolve("/");
      continue;
    }
    current = next;
  }
  return current;
}

export async function assertNoSymlinkComponents(
  path,
  { root = null, allowMissingLeaf = false } = {},
) {
  const absolute = resolve(path);
  const start = root ? resolve(root) : dirname(absolute);
  const suffix = relative(start, absolute).split("/").filter(Boolean);
  if (isAbsolute(relative(start, absolute)) || suffix.includes(".."))
    throw failure("path-containment", "durable path escapes its root");
  await canonicalDurablePath(absolute, { allowMissingLeaf });
  return absolute;
}

/**
 * Open a path already canonicalised (no symlink components) so that a symlink
 * swapped in after validation cannot redirect the handle. Darwin: the kernel
 * refuses any symlink component atomically. Linux: the leaf is O_NOFOLLOW and
 * the kernel's name for the handle must equal the validated path, so nothing is
 * read or written through a redirected handle. The check follows the open, so on
 * Linux a creating open can still leave an empty file in the other directory,
 * and callers' rename and link stay path-based.
 * Other platforms cannot prove this and are refused.
 */
export async function openContained(canonical, flags, mode) {
  if (process.platform !== "linux" && process.platform !== "darwin")
    throw failure("unsupported-platform", "durable containment cannot be verified");
  const darwin = process.platform === "darwin";
  const openFlags = flags | O_NONBLOCK | (darwin ? DARWIN_O_NOFOLLOW_ANY : O_NOFOLLOW);
  // A concurrent rename over the file makes Linux report "<path> (deleted)";
  // reopen to get the current file rather than failing the reader.
  for (let attempt = 0; attempt < OPEN_ATTEMPTS; attempt += 1) {
    let handle;
    try {
      handle = await open(canonical, openFlags, mode);
    } catch (error) {
      if (error.code === "ELOOP")
        throw failure("symlink", "durable paths must not contain symlinks", error);
      throw error;
    }
    if (darwin) return handle;
    const opened = await readlink(`/proc/self/fd/${handle.fd}`).catch(async (cause) => {
      await handle.close();
      throw failure("unsupported-platform", "durable containment cannot be verified", cause);
    });
    if (opened === canonical) return handle;
    await handle.close();
    await canonicalDurablePath(canonical);
  }
  throw failure("concurrent-replacement", "durable path changed while being opened");
}

export async function readDurableJson(path, options = {}) {
  const bytes = await readDurableBytes(path, options);
  return parseJson(bytes.toString("utf8"));
}

export async function readDurableBytes(path, options = {}) {
  const absolute = await assertNoSymlinkComponents(path, options);
  const handle = await openContained(await canonicalDurablePath(absolute, options), O_RDONLY);
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() && !before.isDirectory())
      throw failure("not-regular-file", "durable path must be a regular file");
    const bytes = await handle.readFile();
    const after = await handle.stat({ bigint: true });
    if (
      `${before.dev}:${before.ino}:${before.size}:${before.mtimeNs}` !==
      `${after.dev}:${after.ino}:${after.size}:${after.mtimeNs}`
    )
      throw failure("concurrent-replacement", "durable JSON changed while being read");
    return bytes;
  } finally {
    await handle.close();
  }
}

async function flushDirectory(directory) {
  try {
    const handle = await open(directory, O_RDONLY);
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (!["EINVAL", "ENOTSUP", "EISDIR"].includes(error.code)) throw error;
  }
}

export async function atomicWrite(
  path,
  data,
  { mode = 0o600, root = null, quarantine = true, exclusive = false } = {},
) {
  const absolute = await assertNoSymlinkComponents(path, { root, allowMissingLeaf: true });
  const target = await canonicalDurablePath(absolute, { allowMissingLeaf: true });
  const directory = dirname(target);
  await assertNoSymlinkComponents(dirname(absolute), { root, allowMissingLeaf: true });
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await assertNoSymlinkComponents(dirname(absolute), { root, allowMissingLeaf: false });
  const temporary = `${target}.tmp-${process.pid}-${randomUUID()}`;
  let handle;
  try {
    handle = await openContained(temporary, O_WRONLY | O_CREAT | O_EXCL, mode);
    await handle.writeFile(data);
    await handle.sync();
    await handle.close();
    handle = undefined;
    if (exclusive) {
      await link(temporary, target);
      await rm(temporary, { force: true });
    } else await rename(temporary, target);
    await flushDirectory(directory);
  } catch (error) {
    await handle?.close().catch(() => {});
    // An exclusive write refused because the target exists is not a damaged
    // write: keeping the temporary would only retain a copy of the content.
    if (quarantine && !(exclusive && error.code === "EEXIST"))
      await rename(temporary, `${temporary}.quarantine`).catch(() => {});
    else await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

export async function writeDurableJson(path, value, options = {}) {
  return atomicWrite(path, `${JSON.stringify(value, null, 2)}\n`, options);
}

// One in-process contender per journal; other processes are waited for below.
const appendQueues = new Map();

export async function appendDurableJsonLine(path, value, options = {}) {
  const key = resolve(path);
  const line = `${JSON.stringify(value)}\n`;
  const append = (appendQueues.get(key) ?? Promise.resolve()).then(() =>
    appendLine(path, line, options),
  );
  const tail = append
    .catch(() => {})
    .then(() => {
      if (appendQueues.get(key) === tail) appendQueues.delete(key);
    });
  appendQueues.set(key, tail);
  return append;
}

async function appendLine(path, line, { mode = 0o600, waitMs = 10_000 }) {
  const lock = await waitForLock(`${path}.append-lock`, waitMs);
  try {
    const absolute = await assertNoSymlinkComponents(path, { allowMissingLeaf: true });
    const canonical = await canonicalDurablePath(absolute, { allowMissingLeaf: true });
    const handle = await openContained(canonical, O_RDWR | O_APPEND | O_CREAT, mode);
    try {
      const { size } = await handle.stat();
      const last = Buffer.alloc(1);
      // Appending onto an unterminated tail would turn a recoverable tail into a
      // permanently invalid middle line. Leave the bytes for explicit repair.
      if (size > 0 && (await handle.read(last, 0, 1, size - 1)).bytesRead && last[0] !== 0x0a)
        throw failure("partial-tail", "JSONL has an unterminated partial tail");
      try {
        await handle.writeFile(line);
      } catch (error) {
        // Still under the lock: drop the half-written line so it does not
        // become a torn tail that refuses every later append.
        await handle.truncate(size).catch(() => {});
        throw error;
      }
      await handle.sync();
    } finally {
      await handle.close();
    }
    await flushDirectory(dirname(canonical));
  } finally {
    await lock.release();
  }
}

// Holders that outlasted a full wait, by lock path (a reused pid, or a release
// that failed in this process). While that same holder remains, later appends
// try once, so a queue behind it costs one wait rather than one wait each (an
// append that allows a longer wait still waits). An entry is dropped as soon as
// a later append acquires that path's lock, whether or not the append then
// succeeds; until then the map holds one small record per stuck path.
const stuckLocks = new Map();

async function waitForLock(path, waitMs) {
  const key = resolve(path);
  const deadline = Date.now() + waitMs;
  let stuck = stuckLocks.get(key);
  for (let delay = 2; ; delay = Math.min(delay * 2, 100)) {
    try {
      const lock = await acquireLock(path);
      stuckLocks.delete(key);
      return lock;
    } catch (error) {
      if (error.code !== "durable-locked") throw error;
      if (Date.now() >= deadline) {
        const holder = (await inspectLock(path, Infinity).catch(() => null))?.identity;
        if (holder) stuckLocks.set(key, { holder, waitMs });
        throw error;
      }
      if (stuck && waitMs <= stuck.waitMs) {
        const current = await inspectLock(path, Infinity).catch(() => null);
        if (current?.identity === stuck.holder) throw error;
        stuck = undefined;
      }
    }
    await new Promise((done) => setTimeout(done, delay * (0.5 + Math.random())));
  }
}

// Probe process liveness without signaling: true = alive, false = provably
// dead (ESRCH), null = indeterminate. Pid 0/negative is not a real owner.
function lockOwnerAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    if (error.code === "EPERM") return true;
    return null;
  }
}

// Publish a fully written owner record under `path`: link(2) is exclusive, so
// no observer (and no crash) can ever see a lock without its owner.
async function publishOwner(path, token) {
  const claim = `${path}.claim-${randomUUID()}`;
  const handle = await openContained(claim, O_WRONLY | O_CREAT | O_EXCL, 0o600);
  try {
    await handle.writeFile(
      `${JSON.stringify({ pid: process.pid, token, createdAt: new Date().toISOString() })}\n`,
    );
    await handle.sync();
    await link(claim, path);
    return true;
  } catch (error) {
    if (error.code === "EEXIST") return false;
    throw error;
  } finally {
    await handle.close();
    await rm(claim, { force: true });
  }
}

// Describe an existing lock: null if it vanished; any other failure to stat it
// is thrown, so it is never mistaken for a release. Liveness is authoritative and
// age-independent: a process that exits mid-release leaves a lock younger than
// staleMs that age alone can never reclaim, silently dropping every append behind
// it. A provably-dead owner is reclaimed at any age; a live owner is never
// evicted by age. Only an owner whose liveness cannot be probed falls back to
// the staleMs bound, measured from createdAt or, for an empty or malformed
// record, from the file's mtime. An unreadable lock is never stale.
async function inspectLock(path, staleMs) {
  const info = await lstat(path, { bigint: true }).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!info) return null;
  // A holder that cannot be read is still identified, so that a queue behind it
  // can tell it has not changed.
  const unreadable = () => ({ stale: false, identity: lockIdentity(info, "") });
  if (!info.isFile()) return unreadable();
  let bytes;
  try {
    bytes = await readDurableBytes(path);
  } catch (error) {
    return error.code === "ENOENT" ? null : unreadable();
  }
  let owner = null;
  try {
    owner = parseJson(bytes.toString("utf8"));
  } catch {
    // Empty or torn record: judged by mtime below.
  }
  const createdAt = owner?.createdAt ? Date.parse(owner.createdAt) : Number.NaN;
  const age = Date.now() - (Number.isFinite(createdAt) ? createdAt : Number(info.mtimeMs));
  const alive = lockOwnerAlive(Number(owner?.pid));
  return {
    stale: alive === false || (alive === null && age >= staleMs),
    identity: lockIdentity(info, bytes),
  };
}

function lockIdentity(info, bytes) {
  return createHash("sha256")
    .update(`${info.dev}:${info.ino}:${info.mtimeNs}:`)
    .update(bytes)
    .digest("hex")
    .slice(0, 16);
}

/** Name of the ticket that entitles one contender to reclaim this stale lock. */
export async function reclaimTicketPath(path, generation) {
  const info = await lstat(path, { bigint: true });
  return `${path}.reclaim-${lockIdentity(info, await readDurableBytes(path))}.${generation}`;
}

// Only the holder of the ticket for one specific stale lock may move it aside,
// and it re-checks that lock under the ticket, so a lock published meanwhile is
// never renamed. A ticket left by a dead reclaimer passes to the next generation.
async function reclaimStaleLock(path, staleMs) {
  const lock = await inspectLock(path, staleMs);
  if (!lock) return;
  const locked = () => failure("durable-locked", "durable path is locked");
  if (!lock.stale) throw locked();
  const ticket = (generation) => `${path}.reclaim-${lock.identity}.${generation}`;
  let generation = 0;
  while (!(await publishOwner(ticket(generation), randomUUID()))) {
    const holder = await inspectLock(ticket(generation), staleMs);
    if (!holder) return;
    if (!holder.stale || ++generation >= LOCK_ATTEMPTS) throw locked();
  }
  let gone = false;
  try {
    const current = await inspectLock(path, staleMs);
    if (current?.identity === lock.identity)
      await rename(path, `${path}.abandoned-${Date.now()}-${randomUUID()}`);
    gone = true;
  } finally {
    // Dead predecessors' tickets are only removed once the stale lock is gone.
    for (let index = generation; index >= (gone ? 0 : generation); index -= 1)
      await rm(ticket(index), { force: true });
  }
}

export async function acquireLock(path, { staleMs = 5 * 60 * 1000 } = {}) {
  const absolute = await assertNoSymlinkComponents(path, { allowMissingLeaf: true });
  const canonical = await canonicalDurablePath(absolute, { allowMissingLeaf: true });
  for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt += 1) {
    const token = randomUUID();
    if (await publishOwner(canonical, token)) return lockHandle(path, token);
    await reclaimStaleLock(canonical, staleMs);
  }
  throw failure("durable-locked", "durable path is locked");
}

function lockHandle(path, token) {
  return {
    token,
    async release() {
      const retired = `${path}.release-${token}`;
      try {
        await link(path, retired);
      } catch (error) {
        if (error.code === "ENOENT") return;
        throw failure("lock-ownership", "durable lock ownership changed", error);
      }
      try {
        const owner = await readDurableJson(retired);
        const current = await lstat(path).catch(() => null);
        const claimed = await lstat(retired).catch(() => null);
        if (
          owner?.token !== token ||
          !current ||
          !claimed ||
          current.dev !== claimed.dev ||
          current.ino !== claimed.ino
        )
          throw failure("lock-ownership", "durable lock ownership changed");
        await unlink(path);
      } finally {
        await rm(retired, { force: true });
        await flushDirectory(dirname(resolve(path)));
      }
    },
  };
}

export async function withLock(path, operation, options = {}) {
  const lock = await acquireLock(path, options);
  try {
    return await operation();
  } finally {
    await lock.release();
  }
}

export async function readJsonLines(
  path,
  { identity, quarantine = false, recoverPartialTail = false, onRecord, onPartialTail } = {},
) {
  const absolute = await assertNoSymlinkComponents(path);
  const handle = await openContained(await canonicalDurablePath(absolute), O_RDONLY);
  let text;
  try {
    const before = await handle.stat({ bigint: true });
    text = await handle.readFile("utf8");
    const after = await handle.stat({ bigint: true });
    if (
      `${before.dev}:${before.ino}:${before.size}:${before.mtimeNs}` !==
      `${after.dev}:${after.ino}:${after.size}:${after.mtimeNs}`
    )
      throw failure("concurrent-replacement", "durable JSONL changed while being read");
  } finally {
    await handle.close();
  }
  const lines = text.split(/\r?\n/);
  const hasPartialTail = lines.at(-1) !== "";
  if (hasPartialTail) {
    if (quarantine)
      await rename(path, `${path}.partial-${Date.now()}-${randomUUID()}`).catch(() => {});
    if (!recoverPartialTail)
      throw failure("partial-tail", "JSONL has an unterminated partial tail");
    onPartialTail?.(lines.at(-1));
    lines.pop();
  }
  const records = [];
  const identities = new Set();
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    let value;
    try {
      JSON.parse(line);
    } catch (cause) {
      const error = failure("invalid-jsonl", `JSONL line ${index + 1} is invalid`, cause);
      error.line = `${line}\n`;
      throw error;
    }
    value = parseJson(line);
    const key = identity?.(value);
    if (key !== undefined && key !== null) {
      if (identities.has(key))
        throw failure("duplicate-identity", `JSONL identity is duplicated: ${key}`);
      identities.add(key);
    }
    records.push(value);
    onRecord?.(value, index);
  }
  return records;
}

export async function syncDirectory(path) {
  await flushDirectory(path);
}

export async function linkDurable(source, target, { root = null } = {}) {
  await assertNoSymlinkComponents(source, { root });
  const absoluteTarget = await assertNoSymlinkComponents(target, { root, allowMissingLeaf: true });
  await link(source, absoluteTarget);
  await flushDirectory(dirname(absoluteTarget));
}

export function digestBytes(bytes) {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

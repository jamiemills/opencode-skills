"use strict";

// Fail-fast run lease at <evidenceDir>/.run-lock (ledger-style exclusive claim,
// inode+token-guarded release). Two concurrent fresh starts on one runId race
// here: the lease is the atomic claim. `resume` takes over a STALE lease (owner
// pid known-dead, or a claim that names no owner) while holding a takeover
// marker bound to that exact stale lock, so only one racer can replace it; a
// live-owner conflict is a hard error naming the holder. Extracted so the claim
// can be tested directly.

import { createHash } from "node:crypto";
import { link, lstat, open, readFile, rm } from "node:fs/promises";
import { join } from "node:path";

export const RUN_LOCK = ".run-lock";
export const RUN_LOCK_FORMAT = "csm-run-lock/1";

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

function makeLease({ lockPath, claim, ino, handle }) {
  let released = false;
  return {
    lockPath,
    claim,
    async release() {
      if (released) return;
      released = true;
      try {
        const current = await lstat(lockPath).catch(() => null);
        if (current === null || current.ino !== ino) return;
        // Fail closed on an unparseable/foreign claim: never delete a lock that
        // is not provably ours (guards inode reuse and read/write races).
        let holder = null;
        try {
          holder = JSON.parse(await readFile(lockPath, "utf8"));
        } catch {
          holder = null;
        }
        if (holder === null || holder.token !== claim.token) return;
        await rm(lockPath, { force: true });
      } finally {
        await handle.close().catch(() => {});
      }
    },
  };
}

const sha = (text) => createHash("sha256").update(text).digest("hex").slice(0, 16);

// The marker that serialises takeovers of one particular stale lock.
export function takeoverMarkerPath(lockPath, staleText, staleIno) {
  return `${lockPath}.takeover-${sha(`${staleIno}\n${staleText}`)}`;
}

function ownerPidOf(text) {
  try {
    const pid = JSON.parse(text)?.pid;
    return typeof pid === "number" ? pid : null;
  } catch {
    return null;
  }
}

// Create `path` holding `text` in one step, so that it is never observable empty
// or half written (a crash cannot leave an ownerless claim): write a private
// temporary file, then link it into place. EEXIST means `path` is taken. The
// returned handle keeps the inode alive until the caller closes it.
async function createClaimFile(path, text, token) {
  const temporary = `${path}.tmp-${token}`;
  const handle = await open(temporary, "wx", 0o644);
  try {
    await handle.writeFile(text);
    const { ino } = await handle.stat();
    await link(temporary, path);
    return { handle, ino };
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
}

async function readLock(lockPath) {
  try {
    const { ino } = await lstat(lockPath);
    return { ino, text: await readFile(lockPath, "utf8") };
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

// Remove exactly the stale lock that was observed. Returns false when the lock
// changed in the meantime (the caller re-evaluates), and throws while another
// live process holds the takeover. A marker left by a dead process is never
// reused: its successor is derived from its content, so two resumers cannot
// both claim the replacement.
async function removeStaleLock({ lockPath, stale, claimText, token, runId }) {
  const deadMarkers = [];
  let marker = takeoverMarkerPath(lockPath, stale.text, stale.ino);
  let claimed;
  while (claimed === undefined) {
    try {
      claimed = await createClaimFile(marker, claimText, token);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      const held = await readLock(marker);
      if (held === null) return false;
      const pid = ownerPidOf(held.text);
      if (pid !== null && isPidAlive(pid))
        throw new Error(
          `run ${runId} is already active: pid ${pid} is taking over its stale lease (${marker})`,
          { cause: error },
        );
      deadMarkers.push(marker);
      marker = `${lockPath}.takeover-${sha(`${marker}\n${held.text}`)}`;
    }
  }
  try {
    const current = await readLock(lockPath);
    if (current === null || current.ino !== stale.ino || current.text !== stale.text) return false;
    await rm(lockPath, { force: true });
    for (const dead of deadMarkers) await rm(dead, { force: true });
    return true;
  } finally {
    await rm(marker, { force: true });
    await claimed.handle.close().catch(() => {});
  }
}

export async function acquireRunLease({ evidenceDir, runId, resume = false }) {
  const lockPath = join(evidenceDir, RUN_LOCK);
  const claim = {
    format: RUN_LOCK_FORMAT,
    kind: "run",
    token: sha(`${process.pid}-${Date.now()}-${Math.random()}`),
    pid: process.pid,
    runId,
    createdAt: new Date().toISOString(),
  };
  const claimText = `${JSON.stringify(claim, null, 2)}\n`;

  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      const { handle, ino } = await createClaimFile(lockPath, claimText, claim.token);
      return makeLease({ lockPath, claim, ino, handle });
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      const stale = await readLock(lockPath);
      if (stale === null) continue; // released in the meantime; claim again
      const ownerPid = ownerPidOf(stale.text);
      const ownerAlive = ownerPid !== null && isPidAlive(ownerPid);
      // Claims are created whole, so one that names no owner was abandoned by
      // a crash; --resume may replace it.
      if (resume && !ownerAlive) {
        if (await removeStaleLock({ lockPath, stale, claimText, token: claim.token, runId }))
          console.error(
            `run ${runId}: removed stale run lease (held by dead pid ${ownerPid ?? "unknown"}) under --resume`,
          );
        continue;
      }
      const where = ownerAlive ? "is already active" : "has a stale lease";
      throw new Error(
        `run ${runId} ${where} (lease ${lockPath} held by pid ${ownerPid ?? "unknown"}); wait for it to finish, or pass --resume only when that process is dead`,
        { cause: error },
      );
    }
  }
  throw new Error(`run ${runId} could not acquire the run lease after retries`);
}

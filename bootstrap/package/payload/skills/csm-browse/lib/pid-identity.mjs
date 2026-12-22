import { execFile as execFileCb, execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { readFile, unlink } from "node:fs/promises";
import { promisify } from "node:util";
import { readDurableJson, writeDurableJson } from "../../../lib/durable-json/index.mjs";

// F-012: creator identity for lock/pid artifacts. A recycled PID owned by an
// unrelated process must never pass a liveness probe. Identity is the
// recorded process start time (/proc field 22, or ps lstart on macOS) — unique to one process lifetime, so a
// recycled PID always mismatches. Artifacts without a sidecar (legacy) keep
// the old kill(pid, 0)-only semantics.

// Linux exposes process identity under /proc; macOS has no /proc, so ps is
// asked instead. Both return null when the process cannot be identified.
const USE_PS = process.platform !== "linux";
const PS = "/bin/ps";
const PS_OPTIONS = { env: { LC_ALL: "C", TZ: "UTC" }, timeout: 5000 };
const psArgvArgs = (pid) => ["-ww", "-o", "command=", "-p", String(pid)];
const splitProcArgv = (text) => text.split("\0").filter(Boolean);
// ps joins argv with spaces, so an argument containing spaces splits into
// several tokens. Session ids never contain spaces, which keeps the exact-token
// match below sound.
const splitPsArgv = (text) => text.trim().split(/\s+/).filter(Boolean);

export async function readProcessArgv(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    if (!USE_PS) return splitProcArgv(await readFile(`/proc/${pid}/cmdline`, "utf-8"));
    const { stdout } = await promisify(execFileCb)(PS, psArgvArgs(pid), PS_OPTIONS);
    return splitPsArgv(stdout);
  } catch {
    return null;
  }
}

export function readProcessArgvSync(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    if (!USE_PS) return splitProcArgv(readFileSync(`/proc/${pid}/cmdline`, "utf-8"));
    return splitPsArgv(
      execFileSync(PS, psArgvArgs(pid), {
        ...PS_OPTIONS,
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "ignore"],
      }),
    );
  } catch {
    return null;
  }
}

export function argvIsSessionDaemon(argv, sid) {
  if (!argv || typeof sid !== "string" || !sid) return false;
  return (
    argv.some((a, i) => a === "--session" && argv[i + 1] === sid) &&
    argv.some((a) => a.includes("session-daemon.mjs"))
  );
}

async function procStartTime(pid) {
  if (USE_PS) {
    try {
      const { stdout } = await promisify(execFileCb)(
        PS,
        ["-o", "lstart=", "-p", String(pid)],
        PS_OPTIONS,
      );
      return stdout.trim() || null;
    } catch {
      return null;
    }
  }
  try {
    const stat = await readFile(`/proc/${pid}/stat`, "utf8");
    // comm may contain spaces/parens; fields restart after the last ')'.
    const afterComm = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return afterComm[19]; // field 22 (starttime) minus the 3 skipped head fields
  } catch {
    return null;
  }
}

export async function currentIdentity() {
  return { pid: process.pid, starttime: await procStartTime(process.pid) };
}

export async function writeCreatorArtifact(artifactPath) {
  await writeDurableJson(`${artifactPath}.creator`, await currentIdentity(), { mode: 0o600 });
}

export async function clearCreatorArtifact(artifactPath) {
  try {
    await unlink(`${artifactPath}.creator`);
  } catch {}
}

// Returns true when the holder at `pid` should be considered ALIVE. A missing
// or unreadable sidecar preserves legacy behavior; a mismatched starttime
// proves the original holder is gone even though the PID was recycled.
export async function holderIdentityMatches(artifactPath, pid) {
  let identity;
  try {
    identity = await readDurableJson(`${artifactPath}.creator`);
  } catch {
    return true;
  }
  if (!identity || typeof identity.pid !== "number" || typeof identity.starttime !== "string") {
    return true;
  }
  if (identity.pid !== pid) return true; // sidecar belongs to a different claim cycle
  const now = await procStartTime(pid);
  return now === null || now === identity.starttime;
}

// H-03 / H-13: host process discovery must work without /proc and with macOS
// pgrep. These tests use real processes and the real pgrep/ps; the docker
// layer is stubbed and only this file's own children are ever signalled.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFile as execFileCb } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { freshSessionsRoot, removeRoot, backage } from "./helpers/env.mjs";

const execFile = promisify(execFileCb);
const root = await freshSessionsRoot("csm-browse-hostproc-");
const { setExecLayerForTests } = await import("./helpers/exec-layer.mjs");
const cleanup = await import("../../lib/cleanup.mjs");
const { sweep } = await import("../../lib/sweep.mjs");
const { pidMatchesDaemon } = await import("../../scripts/ensure-browser.mjs");
const identity = await import("../../lib/pid-identity.mjs");

const children = [];
after(async () => {
  for (const c of children) c.kill("SIGKILL");
  setExecLayerForTests();
  await removeRoot(root);
});

async function spawnIdle(...argv) {
  const child = spawn(
    process.execPath,
    ["-e", "process.stdout.write('up'); setInterval(() => {}, 1000)", ...argv],
    { stdio: ["ignore", "pipe", "ignore"] },
  );
  children.push(child);
  await new Promise((resolve) => child.stdout.once("data", resolve));
  return child;
}

function exited(child, ms = 5000) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

test("H-03 isSessionDaemon and pidMatchesDaemon identify a live daemon by exact sid", async () => {
  const child = await spawnIdle("session-daemon.mjs", "--session", "hp-live-2");
  assert.equal(await cleanup.isSessionDaemon(child.pid, "hp-live-2"), true);
  assert.equal(pidMatchesDaemon(child.pid, "hp-live-2"), true);
  assert.equal(await cleanup.isSessionDaemon(child.pid, "hp-live"), false);
  assert.equal(pidMatchesDaemon(child.pid, "hp-live"), false, "a sid prefix must not match");
});

test("H-03 killGate terminates the real gate process for exactly its port", async () => {
  const port = 41000 + (process.pid % 10000);
  const gate = await spawnIdle("cdp-gate.mjs", "--sid", "hp-gate", "--port", String(port));
  const other = await spawnIdle("cdp-gate.mjs", "--sid", "hp-gate", "--port", String(port + 1));
  await cleanup.killGate(port);
  assert.equal(await exited(gate), true, "the gate must be terminated");
  assert.equal(await exited(other, 200), false, "a gate on another port must survive");
});

test("H-03 sweep keeps an idle session whose daemon is alive and reaps a real orphan daemon", async () => {
  const live = await spawnIdle("session-daemon.mjs", "--session", "hp-idle");
  const orphan = await spawnIdle("session-daemon.mjs", "--session", "hp-orphan");
  const dir = join(root, "hp-idle");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(join(dir, "daemon.pid"), `${live.pid}\n`);
  await backage(join(dir, "daemon.pid"));
  await backage(dir);
  setExecLayerForTests({
    // Real pgrep, restricted to this test's children.
    execFile: async (cmd, args) => {
      if (cmd !== "pgrep") return { stdout: "" };
      const { stdout } = await execFile(cmd, args);
      const mine = new Set([String(live.pid), String(orphan.pid)]);
      return {
        stdout: stdout
          .split("\n")
          .filter((l) => mine.has(l.split(" ")[0]))
          .join("\n"),
      };
    },
    hostPgrep: async () => [],
    pgrepMatch: async () => [],
    pkillMatch: async () => {},
    execInContainer: async () => "",
    killPid: () => {},
  });
  const { swept } = await sweep({ containerName: "none", ip: "" });
  assert.equal(existsSync(dir), true, `live session was reaped: ${swept}`);
  assert.ok(swept.includes(`orphan daemon sid=hp-orphan pid=${orphan.pid}`), `${swept}`);
  assert.equal(await exited(orphan), true);
  assert.equal(await exited(live, 200), false);
});

test("H-03 a recycled creator pid is detected from its start time", async () => {
  const artifact = join(root, "claim");
  await identity.writeCreatorArtifact(artifact);
  assert.equal(await identity.holderIdentityMatches(artifact, process.pid), true);
  const current = await identity.currentIdentity();
  assert.equal(typeof current.starttime, "string", "start time must be readable");
  await writeFile(
    `${artifact}.creator`,
    JSON.stringify({ pid: process.pid, starttime: "a different process" }),
  );
  assert.equal(await identity.holderIdentityMatches(artifact, process.pid), false);
});

test("H-13 sweeping session a leaves the recorder of session ab alone", async () => {
  const dir = join(root, "a");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await backage(dir);
  const patterns = [];
  setExecLayerForTests({
    execFile: async (cmd, args) => {
      if (cmd === "pkill") patterns.push(args[1]);
      return { stdout: "" };
    },
    hostPgrep: async () => [],
    pgrepMatch: async () => [],
    pkillMatch: async () => {},
    execInContainer: async () => "",
    killPid: () => {},
  });
  await sweep({ containerName: "none", ip: "" });
  assert.equal(patterns.length, 1);
  const re = new RegExp(patterns[0]);
  assert.match(`ffmpeg -y ${dir}/artifacts/x.webm`, re);
  assert.doesNotMatch(`ffmpeg -y ${dir}b/artifacts/x.webm`, re);
  assert.doesNotMatch(`ffmpeg -y ${dir}-2/artifacts/x.webm`, re);
});

// H-19: at shutdown the daemon writes every accepted event, and the drop count
// and exit reason reach daemon.log. A preload holds back chosen writes so both
// properties are tested without depending on machine speed.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { startFakeCdp } from "./helpers/fake-cdp-server.mjs";

const SKILL_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const root = await realpath(await mkdtemp(join(tmpdir(), "csm-browse-flush-")));
after(() => rm(root, { recursive: true, force: true }));

// HOLD=events: events.jsonl cannot be opened until 500 ms after SIGTERM.
// HOLD=log: daemon.log can never be opened after SIGTERM (a stuck disk).
const preload = join(root, "hold.mjs");
await writeFile(
  preload,
  `import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
let release;
const released = new Promise((resolve) => (release = resolve));
let terminating = false;
process.on("SIGTERM", () => {
  terminating = true;
  setTimeout(release, 500);
});
const open = fsp.open;
fsp.open = async (path, ...rest) => {
  if (process.env.HOLD === "events" && String(path).endsWith("events.jsonl")) await released;
  if (process.env.HOLD === "log" && terminating && String(path).endsWith("daemon.log"))
    await new Promise(() => {});
  return open(path, ...rest);
};
syncBuiltinESMExports();
`,
);

async function runDaemon(sid, hold, events) {
  const dir = join(root, sid);
  await mkdir(dir, { mode: 0o700 });
  const server = await startFakeCdp({
    responses: {
      "Target.getTargets": () => ({
        targetInfos: [{ type: "page", targetId: "t1", url: "about:blank" }],
      }),
      "Target.attachToTarget": () => ({ sessionId: "TAB1" }),
    },
  });
  await writeFile(
    join(dir, "state.json"),
    JSON.stringify({ wsUrl: server.url, internalPort: 9224, publicPort: 9225 }),
  );
  const child = spawn(
    process.execPath,
    ["--import", pathToFileURL(preload).href, "scripts/session-daemon.mjs", "--session", sid],
    {
      cwd: SKILL_DIR,
      env: { ...process.env, CSM_BROWSE_SESSIONS_ROOT: root, HOLD: hold },
      stdio: "ignore",
    },
  );
  const exited = once(child, "exit");
  try {
    const deadline = Date.now() + 30000;
    while (!existsSync(join(dir, "daemon.ready"))) {
      assert.ok(Date.now() < deadline && child.exitCode === null, "daemon not ready");
      await sleep(25);
    }
    for (const socket of server.connections) {
      for (let i = 0; i < events; i++) {
        socket.send(
          JSON.stringify({
            method: "Runtime.consoleAPICalled",
            sessionId: "TAB1",
            params: { type: "log", args: [{ type: "string", value: `event ${i}` }] },
          }),
        );
      }
    }
    await sleep(1500);
    child.kill("SIGTERM");
    const [code] = await Promise.race([exited, sleep(20000, ["hung"], { ref: false })]);
    let written = 0;
    for (const name of await readdir(dir)) {
      if (!name.startsWith("events")) continue;
      written += (await readFile(join(dir, name), "utf8")).split("\n").length - 1;
    }
    return { code, written, log: await readFile(join(dir, "daemon.log"), "utf8") };
  } finally {
    child.kill("SIGKILL");
    await server.stop();
  }
}

test("H-19 events still queued at shutdown are written", { timeout: 60000 }, async () => {
  const { code, written, log } = await runDaemon("drain", "events", 1500);
  assert.equal(code, 0);
  assert.equal(written, 1500, log);
});

test("H-19 the drop count and exit reason reach daemon.log", { timeout: 60000 }, async () => {
  const { code, written, log } = await runDaemon("drops", "events", 6000);
  assert.equal(code, 0);
  const dropped = Number(/Collectors dropped: writes=(\d+)/.exec(log)?.[1]);
  assert.equal(written + dropped, 6000, log);
  assert.match(log, /Daemon exiting: signal SIGTERM/);
});

test("H-19 a stuck log disk does not hang shutdown", { timeout: 60000 }, async () => {
  const { code } = await runDaemon("stuck", "log", 0);
  assert.equal(code, 0);
});

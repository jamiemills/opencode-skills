// H-09 failed encodes, H-11 stitched tiles, H-12 partial event lines,
// H-14 close retry, H-19 dropped and unflushed events.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { freshSessionsRoot, removeRoot } from "./helpers/env.mjs";
import { startFakeCdp } from "./helpers/fake-cdp-server.mjs";

const root = await freshSessionsRoot("csm-browse-evidence-");
const bin = await mkdtemp(join(tmpdir(), "csm-browse-evidence-bin-"));
// Logs its argv and writes its output; FAKE_FFMPEG_EXIT makes it fail.
await writeFile(
  join(bin, "ffmpeg"),
  `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (process.env.FAKE_FFMPEG_LOG) fs.appendFileSync(process.env.FAKE_FFMPEG_LOG, JSON.stringify(args) + "\\n");
fs.writeFileSync(args.at(-1), "FAKE");
process.stdin.on("data", () => {});
process.stdin.on("end", () => {
  if (process.env.FAKE_FFMPEG_EXIT) console.error("encoder exploded");
  process.exitCode = Number(process.env.FAKE_FFMPEG_EXIT || 0);
});
`,
);
await chmod(join(bin, "ffmpeg"), 0o755);
process.env.PATH = `${bin}${delimiter}${process.env.PATH}`;

const recorder = await import("../../lib/recorder.mjs");
const { collectorsHook } = await import("../../lib/collectors.mjs");
const { setExecLayerForTests } = await import("./helpers/exec-layer.mjs");

after(async () => {
  setExecLayerForTests();
  await removeRoot(root);
  await rm(bin, { recursive: true, force: true });
});

async function sessionAt(sid) {
  const dir = join(root, sid);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function fakeClient() {
  const client = new EventEmitter();
  client.send = async () => ({});
  return client;
}

// Run a verb module in a child because verbs call process.exit().
function runVerb(module, context) {
  const url = new URL(`../../lib/verbs/${module}.mjs`, import.meta.url);
  const script = `const { run } = await import(${JSON.stringify(url.href)});
    await run(${JSON.stringify(context)});`;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
      env: { ...process.env },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("H-09 a non-zero ffmpeg exit fails screencast-stop and keeps its log", async () => {
  const dir = await sessionAt("enc-fail");
  const client = fakeClient();
  process.env.FAKE_FFMPEG_EXIT = "1";
  try {
    await recorder.startRecorder(client, "s", dir, "bad.webm");
    await assert.rejects(recorder.stopRecorder(client, "s", dir), /ffmpeg exited with code 1/);
  } finally {
    delete process.env.FAKE_FFMPEG_EXIT;
  }
  assert.match(await readFile(join(dir, "ffmpeg-stderr.log"), "utf8"), /encoder exploded/);
  const stats = JSON.parse(await readFile(join(dir, "recorder.json"), "utf8"));
  assert.match(stats.error, /code 1/);
});

// Capture a page of `bodyH` pixels in a `winH` viewport and return the
// [from, to) page rows that each stitched tile contributes.
// `stuck` models a page where window.scrollTo has no effect; `report` receives
// the verb's JSON result.
async function stitchedRows({ sid, bodyH, winH, sticky = 0, stuck = false, report = {} }) {
  const dir = await sessionAt(sid);
  const log = join(dir, "ffmpeg.log");
  process.env.FAKE_FFMPEG_LOG = log;
  let scrollY = 0;
  const shots = [];
  const fake = await startFakeCdp({
    responses: {
      "Target.getTargets": () => ({ targetInfos: [{ type: "page", targetId: "p" }] }),
      "Target.attachToTarget": () => ({ sessionId: "s" }),
      "Runtime.evaluate": ({ expression }) => {
        const scroll = expression.match(/scrollTo\(0,(\d+)\)/);
        if (scroll && !stuck) scrollY = Math.min(Number(scroll[1]), Math.max(0, bodyH - winH));
        if (expression === "window.scrollY") return { result: { value: scrollY } };
        if (expression.includes("getComputedStyle(e)") && expression.includes("sticky"))
          return { result: { value: sticky } };
        if (expression.includes("document.body.scrollHeight"))
          return { result: { value: JSON.stringify({ h: bodyH, wh: winH }) } };
        return { result: { value: null } };
      },
      "Page.captureScreenshot": () => {
        shots.push(scrollY);
        return { data: Buffer.from("png").toString("base64") };
      },
    },
  });
  try {
    const result = await runVerb("capture", {
      args: ["page.png", "--full"],
      state: { wsUrl: fake.url, sessionDir: dir },
    });
    assert.equal(result.code, 0, result.stderr);
    Object.assign(report, JSON.parse(result.stdout.trim().split("\n").at(-1)));
  } finally {
    await fake.stop();
    delete process.env.FAKE_FFMPEG_LOG;
  }
  const crops = new Map();
  for (const line of (await readFile(log, "utf8")).trim().split("\n")) {
    const args = JSON.parse(line);
    const filter = args[args.indexOf("-vf") + 1];
    const tile = args.at(-1).match(/stitch-(\d+)-crop/);
    if (tile) crops.set(Number(tile[1]), filter);
  }
  return shots.map((y, i) => {
    const filter = crops.get(i + 1);
    if (!filter) return [y, y + Math.min(winH, bodyH)];
    const [, height, top] = filter.match(/^crop=iw:(ih-\d+|\d+):0:(\d+)$/);
    const rows = height.startsWith("ih-") ? winH - Number(height.slice(3)) : Number(height);
    return [y + Number(top), y + Number(top) + rows];
  });
}

test("H-11 the last tile's overlap is cropped", async () => {
  assert.deepEqual(await stitchedRows({ sid: "stitch-plain", bodyH: 1000, winH: 400 }), [
    [0, 400],
    [400, 800],
    [800, 1000],
  ]);
});

test("H-11 overlap is cropped together with a sticky header", async () => {
  assert.deepEqual(
    await stitchedRows({ sid: "stitch-sticky", bodyH: 1000, winH: 400, sticky: 100 }),
    [
      [0, 400],
      [400, 700],
      [700, 1000],
    ],
  );
});

test("X-H-4 a page that cannot scroll is reported as truncated", async () => {
  for (const sticky of [0, 100]) {
    const report = {};
    const sid = `stitch-stuck-${sticky}`;
    await stitchedRows({ sid, bodyH: 3000, winH: 875, sticky, stuck: true, report });
    assert.equal(report.tiles, 1);
    assert.equal(report.truncated, true);
    assert.equal(report.sourceHeight, 3000);
    assert.equal(report.cappedHeight, 875);
  }
});

test("X-H-4 a complete capture counts its tiles and is not truncated", async () => {
  const report = {};
  await stitchedRows({ sid: "stitch-whole", bodyH: 1000, winH: 400, report });
  assert.equal(report.tiles, 3);
  assert.equal(report.truncated, undefined);
});

const networkEvent = (n) => JSON.stringify({ type: "network", payload: { url: `http://x/${n}` } });

test("H-12 a partial or torn line does not hide the other events", async () => {
  const dir = await sessionAt("torn");
  await writeFile(
    join(dir, "events.jsonl"),
    `${networkEvent(1)}\n{"type":"netw${networkEvent(2)}\n${networkEvent(3)}\n{"type":"net`,
  );
  const result = await runVerb("log", {
    args: ["network"],
    state: { sessionDir: dir, sid: "torn" },
  });
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(
    JSON.parse(result.stdout).map((e) => e.payload.url),
    ["http://x/1", "http://x/3"],
  );
  assert.match(result.stderr, /Skipped 2 incomplete event line/);
});

test("H-12 events stay readable while the daemon keeps appending", async () => {
  const dir = await sessionAt("busy");
  const file = join(dir, "events.jsonl");
  const line = `${JSON.stringify({ type: "network", payload: { url: "http://x/y" } })}\n`;
  await writeFile(file, line.repeat(20000));
  const appender = spawn(process.execPath, [
    "-e",
    `const fs = require("node:fs");
     process.stdout.write("up");
     setInterval(() => fs.appendFileSync(${JSON.stringify(file)}, ${JSON.stringify(line)}), 0);`,
  ]);
  try {
    await new Promise((resolve) => appender.stdout.once("data", resolve));
    const result = await runVerb("log", {
      args: ["network", "--tail", "1"],
      state: { sessionDir: dir, sid: "busy" },
    });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).length, 1);
  } finally {
    appender.kill("SIGKILL");
  }
});

test("H-14 close keeps the host state until container teardown succeeds", async () => {
  const sid = "close-retry";
  const dir = await sessionAt(sid);
  const state = { sid, sessionDir: dir, profileDir: `/config/csm-browse/sessions/${sid}` };
  const { run } = await import("../../lib/verbs/close.mjs");
  setExecLayerForTests({
    hostPgrep: async () => [],
    pkillMatch: async () => {
      throw new Error("docker is down");
    },
    execInContainer: async () => {
      throw new Error("docker is down");
    },
  });
  const exit = process.exit;
  const log = console.log;
  const printed = [];
  let code = null;
  process.exit = (c) => {
    code = c;
  };
  console.log = (line) => printed.push(JSON.parse(line));
  try {
    await run({ args: [], state, sid });
  } finally {
    process.exit = exit;
    console.log = log;
  }
  assert.equal(code, 1);
  assert.equal(existsSync(dir), true, "host state is needed to retry the teardown");
  assert.ok(!printed[0].removed.includes("host-dir"));
});

function logEvent(client, n) {
  client.emit("Log.entryAdded", { entry: { source: "t", level: "info", text: `event ${n}` } });
}

test("H-19 events refused by a full buffer are counted and the rest drain", async () => {
  const dir = await sessionAt("overflow");
  const client = fakeClient();
  const handle = await collectorsHook(client, "s", dir);
  for (let i = 0; i < 4100; i++) logEvent(client, i);
  const { droppedWrites } = handle.stats();
  assert.ok(droppedWrites > 0, "overflow must be counted");
  assert.equal(typeof handle.drain, "function", "shutdown needs a way to await the writes");
  await handle.drain();
  let written = 0;
  for (const name of await readdir(dir)) {
    if (name.startsWith("events"))
      written += (await readFile(join(dir, name), "utf8")).split("\n").length - 1;
  }
  assert.equal(written + droppedWrites, 4100);
});

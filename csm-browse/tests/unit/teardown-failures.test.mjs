// X-H-2, X-H-3: a teardown step that failed is reported, and the host session
// directory (the only record for a retry) is kept.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { freshSessionsRoot, removeRoot, backage } from "./helpers/env.mjs";

const root = await freshSessionsRoot("csm-browse-teardown-");
const { sweep } = await import("../../lib/sweep.mjs");
const { run } = await import("../../lib/verbs/close.mjs");
const { setExecLayerForTests } = await import("./helpers/exec-layer.mjs");

after(async () => {
  setExecLayerForTests();
  await removeRoot(root);
});

const down = async () => {
  throw new Error("spawn docker ENOENT");
};
const working = {
  execFile: async () => ({ stdout: "" }),
  hostPgrep: async () => [],
  killPid: () => {},
  pgrepMatch: async () => [],
  pkillMatch: async () => {},
  execInContainer: async () => "",
};

async function staleSession(sid) {
  const dir = join(root, sid);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const statePath = join(dir, "state.json");
  await writeFile(statePath, JSON.stringify({ sid, publicPort: 9225 }), { mode: 0o600 });
  await backage(statePath);
  await backage(dir);
  return dir;
}

async function closeSession(sid, layer) {
  setExecLayerForTests({ ...working, ...layer });
  const dir = await staleSession(sid);
  const state = {
    sid,
    sessionDir: dir,
    profileDir: `/config/csm-browse/sessions/${sid}`,
    publicPort: 9225,
  };
  const { exit } = process;
  const { log } = console;
  const printed = [];
  let code = 0;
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
  return { code, dir, out: printed[0] };
}

test("X-H-2 close reports a failed gate search and exits 1", async () => {
  const { code, dir, out } = await closeSession("gate-search", { hostPgrep: down });
  assert.equal(code, 1);
  assert.ok(!out.removed.includes("gate"), JSON.stringify(out));
  assert.match(out.failures.join(), /killGate: spawn docker ENOENT/);
  assert.equal(existsSync(dir), true);
});

test("X-H-2 close reports a gate that could not be signalled", async () => {
  const { code, out } = await closeSession("gate-signal", {
    hostPgrep: async () => [{ pid: 4242, cmd: "node cdp-gate.mjs --sid gate-signal --port 9225" }],
    killPid: () => {
      throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
    },
  });
  assert.equal(code, 1);
  assert.match(out.failures.join(), /killGate: kill EPERM/);
});

for (const [name, layer] of [
  ["the container is unreachable", { pkillMatch: down, execInContainer: down }],
  ["the container dir cannot be removed", { execInContainer: down }],
  ["the gate search fails", { hostPgrep: down }],
]) {
  test(`X-H-3 sweep keeps and reports a session when ${name}`, async () => {
    setExecLayerForTests({ ...working, ...layer });
    const sid = `sweep-${name.split(" ").at(1)}-${name.split(" ").at(-1)}`;
    const dir = await staleSession(sid);
    const result = await sweep({ containerName: "chromium-vnc", ip: "" });
    assert.equal(existsSync(dir), true, "host state is needed to retry the teardown");
    assert.ok(!result.swept.some((e) => e.includes(sid)), result.swept.join());
    assert.ok(
      result.failed?.some((e) => e.includes(`sid=${sid} `) && e.includes("ENOENT")),
      JSON.stringify(result.failed),
    );

    // Once the teardown works, the next sweep removes it.
    setExecLayerForTests(working);
    await backage(join(dir, "state.json"));
    await backage(dir);
    const retry = await sweep({ containerName: "chromium-vnc", ip: "" });
    assert.ok(retry.swept.some((e) => e.includes(`sid=${sid} `)));
    assert.equal(existsSync(dir), false);
  });
}

for (const [name, sid, layer, expected] of [
  [
    "the container dir cannot be removed",
    "orphan-dir",
    { execInContainer: down },
    /removeContainerSession: spawn docker ENOENT/,
  ],
  ["the gate search fails", "orphan-gate", { hostPgrep: down }, /killGate: spawn docker ENOENT/],
]) {
  test(`FU-078 sweep reports an orphan chromium as failed when ${name}`, async () => {
    setExecLayerForTests({
      ...working,
      pgrepMatch: async () => [
        {
          pid: 77,
          cmd: `chromium --user-data-dir=/config/csm-browse/sessions/${sid}/ --remote-debugging-port=9224`,
        },
      ],
      ...layer,
    });
    const result = await sweep({ containerName: "chromium-vnc", ip: "" });
    assert.ok(!result.swept.some((e) => e.includes(sid)), result.swept.join());
    const entry = result.failed.find((e) => e.includes(`sid=${sid}`));
    assert.match(entry ?? "", expected, JSON.stringify(result.failed));
  });
}

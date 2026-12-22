// X-H-1: a dry run reports what it would do and never changes a container.
// X-C-1 (csm-browse part): the scripts run when started through a symlink.
// ensure-browser runs as a real process against a fake `docker` on a PATH that
// cannot reach a real one.
import test from "node:test";
import assert from "node:assert/strict";
import { execFile as execFileCb } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFile = promisify(execFileCb);
const script = (name) => fileURLToPath(new URL(`../../scripts/${name}`, import.meta.url));

const FAKE_DOCKER = `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_LOG, args.join(" ") + "\\n");
const mode = process.env.FAKE_MODE;
if (args[0] === "ps") {
  const all = args.includes("-a");
  if (mode !== "missing" && (mode !== "stopped" || all)) console.log("chromium-vnc");
} else if (args[0] === "inspect") {
  if (mode === "missing") process.exit(1);
  console.log(mode === "unhardened" ? "map[9222/tcp:[]]|bridge|false" : "map[]|csm-browse-net|true");
} else if (args[0] === "exec" && mode === "relay-live") console.log("LIVE");
`;

async function withFakeHost(fn) {
  const dir = await mkdtemp(join(tmpdir(), "csm-browse-dry-"));
  try {
    const bin = join(dir, "bin");
    await mkdir(bin);
    await writeFile(join(bin, "docker"), FAKE_DOCKER);
    await chmod(join(bin, "docker"), 0o755);
    // Keep the run away from real host processes.
    for (const tool of ["pgrep", "pkill"]) {
      await writeFile(join(bin, tool), "#!/bin/sh\nexit 1\n");
      await chmod(join(bin, tool), 0o755);
    }
    const log = join(dir, "docker.log");
    await writeFile(log, "");
    const run = async (path, args, mode) => {
      const env = {
        PATH: `${bin}:${dirname(process.execPath)}`,
        HOME: dir,
        CSM_BROWSE_SESSIONS_ROOT: join(dir, "sessions"),
        CSM_BROWSE_CONFIG_ROOT: join(dir, "config"),
        FAKE_LOG: log,
        FAKE_MODE: mode,
      };
      try {
        const out = await execFile(process.execPath, [path, ...args], { timeout: 60000, env });
        return { code: 0, ...out };
      } catch (e) {
        return { code: e.code, stdout: e.stdout, stderr: e.stderr };
      }
    };
    const calls = async () => (await readFile(log, "utf8")).split("\n").filter(Boolean);
    return await fn({ dir, run, calls });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const CHANGES = /^(rm|cp|run|start|restart|stop|kill|pull|network create)\b|^exec .*pkill/;

for (const mode of ["unhardened", "stopped", "missing", "hardened", "relay-live"]) {
  for (const flags of [["--cleanup-stale"], ["--session", "dry"]]) {
    test(`X-H-1 ${flags[0]} --dry-run on a ${mode} container changes nothing`, async () => {
      await withFakeHost(async ({ run, calls }) => {
        const result = await run(script("ensure-browser.mjs"), [...flags, "--dry-run"], mode);
        const made = await calls();
        assert.deepEqual(
          made.filter((c) => CHANGES.test(c)),
          [],
          made.join("\n"),
        );
        assert.equal(result.code, 0, result.stderr);
        assert.match(result.stdout, /Would /);
      });
    });
  }
}

test("ensure-browser and cdp-gate run when started through a symlink", async () => {
  await withFakeHost(async ({ dir, run }) => {
    for (const name of ["ensure-browser.mjs", "cdp-gate.mjs"]) {
      const link = join(dir, name);
      await symlink(script(name), link);
      const result = await run(link, [], "missing");
      assert.equal(result.code, 1, `${name} did nothing: ${result.stdout}`);
      assert.match(result.stderr, /Usage|usage/);
    }
  });
});

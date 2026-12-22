// H-05: the shared container is removed only on positive evidence that it is
// not hardened AND after its profile was copied out. ensure-browser runs as a
// real process against a fake `docker` on a PATH that cannot reach a real one.
import test from "node:test";
import assert from "node:assert/strict";
import { execFile as execFileCb } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFile = promisify(execFileCb);
const SCRIPT = fileURLToPath(new URL("../../scripts/ensure-browser.mjs", import.meta.url));

// FAKE_MODE picks the failure; every invocation is logged.
const FAKE_DOCKER = `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_LOG, args.join(" ") + "\\n");
const mode = process.env.FAKE_MODE;
const fail = () => { console.error("fake docker failure"); process.exit(1); };
if (args[0] === "ps") console.log("chromium-vnc");
else if (args[0] === "inspect") {
  if (mode === "inspect-fails") fail();
  const hardened = mode === "probe-fails";
  console.log(hardened ? "map[]|csm-browse-net|true" : "map[9222/tcp:[]]|bridge|false");
} else if (args[0] === "exec" && mode === "probe-fails") fail();
else if (args[0] === "cp" && mode === "copy-fails") fail();
else if (args[0] === "run") fail();
`;

async function ensureBrowser(mode) {
  const dir = await mkdtemp(join(tmpdir(), "csm-browse-migrate-"));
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
    let stderr = "";
    let code = 0;
    try {
      await execFile(process.execPath, [SCRIPT, "--session", "mig"], {
        timeout: 30000,
        env: {
          PATH: `${bin}:${dirname(process.execPath)}`,
          HOME: dir,
          CSM_BROWSE_SESSIONS_ROOT: join(dir, "sessions"),
          CSM_BROWSE_CONFIG_ROOT: join(dir, "config"),
          FAKE_LOG: log,
          FAKE_MODE: mode,
        },
      });
    } catch (e) {
      code = e.code;
      stderr = e.stderr;
    }
    const calls = (await readFile(log, "utf8")).split("\n").filter(Boolean);
    return { calls, code, stderr };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const removals = (calls) => calls.filter((c) => c.startsWith("rm "));

for (const mode of ["inspect-fails", "probe-fails"]) {
  test(`H-05 ${mode}: the container is left alone`, async () => {
    const { calls, code, stderr } = await ensureBrowser(mode);
    assert.deepEqual(removals(calls), [], calls.join("\n"));
    assert.notEqual(code, 0);
    assert.match(stderr, /leaving it untouched/);
  });
}

test("H-05 a failed profile copy stops the migration before removal", async () => {
  const { calls, code, stderr } = await ensureBrowser("copy-fails");
  assert.ok(calls.some((c) => c.startsWith("cp ")));
  assert.deepEqual(removals(calls), [], calls.join("\n"));
  assert.notEqual(code, 0);
  assert.match(stderr, /not removing it/);
});

test("H-05 a positively unhardened container is still migrated", async () => {
  const { calls } = await ensureBrowser("unhardened");
  assert.deepEqual(removals(calls), ["rm -f chromium-vnc"], calls.join("\n"));
});

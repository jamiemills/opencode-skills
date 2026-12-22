// Static checks on instructions and on the Docker-gated e2e suite, which
// cannot run here.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = (path) => readFile(new URL(`../../${path}`, import.meta.url), "utf8");

test("X-H-7 e2e searches host processes with the platform pgrep flag", async () => {
  const text = await source("tests/e2e.mjs");
  assert.match(text, /import \{ HOST_PGREP_LIST_FLAG \} from "\.\.\/lib\/docker\.mjs";/);
  const hostSearches = [...text.matchAll(/run\("pgrep", \[\s*([^,\]]+)/g)].map((m) => m[1]);
  assert.ok(hostSearches.length >= 4);
  assert.deepEqual([...new Set(hostSearches)], ["HOST_PGREP_LIST_FLAG"]);
});

test("X-L-2 every documented install ignores a parent pnpm workspace", async () => {
  for (const path of ["SKILL.md", "scripts/check-skill.mjs"]) {
    const commands = (await source(path)).match(/pnpm install[^\n`")]*/g) ?? [];
    assert.ok(commands.length > 0, `${path} names no install command`);
    for (const command of commands) assert.match(command, /--ignore-workspace/, path);
  }
});

// The scanner's own output is not repository content (F-19), and a link to a
// repository is scanned as the repository (X-F-5).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { SCRIPT, git, temp } from "./helpers/rr-g1-pipeline.mjs";

const REPO = Object.freeze({ "a.js": "export const a = 1;\n", "package.json": "{}\n" });

function cli(cwd, ...args) {
  return execFileSync("node", [SCRIPT, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, XDG_CONFIG_HOME: join(cwd, ".xdg") },
  });
}

const run = (cwd, out, ...args) => {
  const stdout = cli(cwd, ...args);
  return { files: /Files: (\d+)/.exec(stdout)[1], bytes: readFileSync(resolve(cwd, out), "utf8") };
};

test("F-19 two default runs give identical bytes and file counts", (t) => {
  const repo = temp(t, REPO);
  git(repo, "init", "-q");
  const first = run(repo, "NORMS.json");
  const second = run(repo, "NORMS.json");
  assert.equal(first.files, "2");
  assert.deepEqual(second, first);
});

test("F-19 a tracked --out inside the repository is left out, placeholder included", (t) => {
  const repo = temp(t, { ...REPO, "docs/out.json": "{}\n" });
  git(repo, "init", "-q");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "feat: init");
  const args = ["--out", "docs/out.json"];
  const first = run(repo, "docs/out.json", ...args);
  git(repo, "add", "-A");
  const second = run(repo, "docs/out.json", ...args);
  assert.equal(first.files, "2");
  assert.deepEqual(second, first);
});

test("F-19 an earlier artifact is recognised by content, a namesake is counted", (t) => {
  const repo = temp(t, { ...REPO, "sub/NORMS.json": '{"mine":true}\n' });
  const out = join(temp(t), "o.json");
  const before = run(repo, out, "--out", out);
  assert.equal(before.files, "3", "an unrelated NORMS.json is repository content");
  copyFileSync(out, join(repo, "previous-scan.json"));
  writeFileSync(
    join(repo, "reformatted.json"),
    JSON.stringify(JSON.parse(readFileSync(out, "utf8")), null, 2),
  );
  assert.match(cli(repo, "--out", out), /Files: 3\n/);
});

test("X-F-5 --repos naming a link to a directory scans the directory", (t) => {
  const parent = temp(t, { "real/a.py": "def f():\n    return 1\n" });
  symlinkSync("real", join(parent, "link"));
  const out = join(temp(t), "o.json");
  cli(parent, "--repos", join(parent, "link"), "--out", out);
  const payload = JSON.parse(readFileSync(out, "utf8")).payload;
  assert.equal(payload.repositories[0].source.name, "real");
});

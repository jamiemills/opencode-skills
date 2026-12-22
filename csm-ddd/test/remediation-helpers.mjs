"use strict";

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export function tempRepo(t, files = {}) {
  const root = mkdtempSync(join(tmpdir(), "csm-ddd-rr-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
  return root;
}

export function git(root, args, input) {
  return execFileSync(
    "git",
    ["-C", root, "-c", "user.name=a", "-c", "user.email=a@b.invalid", ...args],
    { encoding: "utf8", input, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } },
  ).trim();
}

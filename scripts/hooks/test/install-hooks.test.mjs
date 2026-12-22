// install-hooks must never let a parent pnpm-workspace.yaml capture its pnpm
// calls (L-05c). A stub pnpm on PATH records argv and environment; no real
// install ever runs.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import test from "node:test";

const scripts = resolve(import.meta.dirname, "..", "..");

function fixture(t) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "install-hooks-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const repo = join(base, "repo");
  const bin = join(base, "bin");
  const calls = join(base, "calls.txt");
  mkdirSync(join(repo, "scripts", "lib"), { recursive: true });
  mkdirSync(join(repo, "scripts", "hooks"));
  mkdirSync(bin);
  cpSync(join(scripts, "install-hooks.mjs"), join(repo, "scripts", "install-hooks.mjs"));
  cpSync(join(scripts, "lib", "hook-shim.mjs"), join(repo, "scripts", "lib", "hook-shim.mjs"));
  writeFileSync(join(repo, "scripts", "hooks", "pre-commit"), "#!/bin/sh\n");
  writeFileSync(
    join(bin, "pnpm"),
    '#!/bin/sh\necho "$*|${NPM_CONFIG_WORKSPACE_DIR-unset}" >> "$PNPM_CALLS"\n',
  );
  chmodSync(join(bin, "pnpm"), 0o755);
  const env = {
    ...process.env,
    PATH: `${bin}${delimiter}${process.env.PATH}`,
    PNPM_CALLS: calls,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "NPM_CONFIG_WORKSPACE_DIR"])
    delete env[name];
  const run = (command, args) => execFileSync(command, args, { cwd: repo, env, stdio: "pipe" });
  run("git", ["init", "-q"]);
  run("git", ["add", "scripts/hooks/pre-commit"]);
  return {
    repo,
    install: (...args) => {
      run(process.execPath, ["scripts/install-hooks.mjs", ...args]);
      return readFileSync(calls, "utf8")
        .trim()
        .split("\n")
        .map((line) => line.split("|"));
    },
  };
}

test("L-05c: install-hooks pins every pnpm call to the repository workspace", (t) => {
  const { repo, install } = fixture(t);
  const calls = install();
  assert.deepEqual(
    calls.map(([argv]) => argv),
    [
      "install --frozen-lockfile --ignore-scripts --ignore-workspace",
      "exec lefthook install --force",
      "exec lefthook validate",
    ],
  );
  for (const [argv, workspace] of calls) assert.equal(workspace, repo, argv);
});

test("L-05c: install-hooks --uninstall pins its pnpm call too", (t) => {
  const { repo, install } = fixture(t);
  assert.deepEqual(install("--uninstall"), [["exec lefthook uninstall", repo]]);
});

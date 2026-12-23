// Shared fixture for the packer regression suites: a throwaway git checkout
// holding the working-tree version of every tracked file, so tests can plant
// hostile source files and run the real packer without touching this checkout.
import { execFile } from "node:child_process";
import { cp, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const REPO = resolve(import.meta.dirname, "..", "..");

// Ambient git/test-runner variables must not redirect the fixture's git or
// turn a nested `node --test` into a no-op.
export function cleanEnv() {
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "NODE_TEST_CONTEXT"])
    delete env[name];
  return env;
}

// The 300 s timeout is a per-child hang guard; the J-11 test (two nested suites) took 167 s in total on a loaded machine.
export function run(command, args, cwd) {
  return execFileAsync(command, args, {
    cwd,
    env: cleanEnv(),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: 300_000,
  }).then(
    ({ stdout, stderr }) => ({ status: 0, stdout, stderr }),
    (error) => ({
      status: typeof error.code === "number" ? error.code : 1,
      stdout: error.stdout ?? "",
      stderr: error.stderr ?? String(error),
    }),
  );
}

export const git = (cwd, ...args) => run("git", args, cwd);

export async function commitAll(cwd) {
  for (const args of [
    ["add", "-A"],
    ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "fixture", "--no-gpg-sign"],
  ]) {
    const result = await git(cwd, ...args);
    if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  }
}

export async function makeRepo() {
  const sandbox = await realpath(await mkdtemp(join(tmpdir(), "csm-pack-fixture-")));
  const repo = join(sandbox, "repo");
  const listed = await git(REPO, "ls-files", "-z");
  if (listed.status !== 0) throw new Error(`git ls-files failed: ${listed.stderr}`);
  for (const rel of listed.stdout.split("\0").filter(Boolean))
    await cp(join(REPO, rel), join(repo, rel), { verbatimSymlinks: true });
  await git(repo, "init", "-q");
  await commitAll(repo);
  await symlink(join(REPO, "node_modules"), join(repo, "node_modules"), "dir");
  return { sandbox, repo, remove: () => rm(sandbox, { recursive: true, force: true }) };
}

export const pack = (repo, ...args) =>
  run(process.execPath, [join(repo, "scripts", "pack-bootstrap.mjs"), ...args], repo);

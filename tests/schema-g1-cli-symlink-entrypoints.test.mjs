// A CLI reached through a symlinked path must run, with the same exit code and
// output as by its real path. A gate that silently exits 0 passes everything.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const ROOT = join(import.meta.dirname, "..");

function sandbox(t) {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "csm-symlink-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function bothWays(t, { root = ROOT, script, args = [], status, expect }) {
  const directory = sandbox(t);
  symlinkSync(root, join(directory, "checkout"));
  const env = { ...process.env, HOME: directory, XDG_CONFIG_HOME: join(directory, "config") };
  delete env.CSM_TRACE_LOG;
  const run = (base) =>
    spawnSync(process.execPath, [join(base, script), ...args], {
      cwd: directory,
      env,
      encoding: "utf8",
    });
  const real = run(root);
  const linked = run(join(directory, "checkout"));
  assert.equal(real.status, status, real.stderr);
  assert.match(real.stdout + real.stderr, expect);
  assert.equal(linked.status, real.status, `symlinked ${script}: ${linked.stderr}`);
  return { real, linked };
}

const same = ({ real, linked }) => {
  assert.equal(linked.stdout, real.stdout);
  assert.equal(linked.stderr, real.stderr);
};

const record = (t, value) => {
  const path = join(sandbox(t), "record.json");
  writeFileSync(path, JSON.stringify(value));
  return path;
};

test("verify-completion refuses an invalid verdict through a symlink", (t) => {
  const path = record(t, {});
  same(
    bothWays(t, {
      script: "scripts/verify-completion.mjs",
      args: ["--plan", path, "--verdict", path],
      status: 2,
      expect: /verdict-schema-invalid/,
    }),
  );
});

test("completion-evidence refuses a bad record through a symlink", (t) => {
  same(
    bothWays(t, {
      script: "scripts/lib/completion-evidence.mjs",
      args: ["--record", record(t, { status: "complete", tasks: [] })],
      status: 2,
      expect: /complete-with/,
    }),
  );
});

test("reconcile runs through a symlink", (t) => {
  same(bothWays(t, { script: "scripts/completion/reconcile.mjs", status: 2, expect: /usage/ }));
});

test("csm-continue prints its decision through a symlink", (t) => {
  same(bothWays(t, { script: "scripts/csm-continue.mjs", status: 0, expect: /\S/ }));
});

test("install-opencode-plugin reports its plan through a symlink", (t) => {
  // HOME is redirected per call, so only the action is comparable.
  const { real, linked } = bothWays(t, {
    script: "scripts/install-opencode-plugin.mjs",
    args: ["--dry-run"],
    status: 0,
    expect: /"dryRun":true/,
  });
  assert.equal(JSON.parse(linked.stdout).action, JSON.parse(real.stdout).action);
});

// run-g7-evaluation writes a tracked evidence file by default, so it runs only as
// a copy beside a stub harness.
test("run-g7-evaluation runs through a symlink", (t) => {
  const root = sandbox(t);
  mkdirSync(join(root, "scripts"));
  mkdirSync(join(root, "lib", "evals", "orchestration"), { recursive: true });
  copyFileSync(
    join(ROOT, "scripts", "run-g7-evaluation.mjs"),
    join(root, "scripts", "run-g7-evaluation.mjs"),
  );
  writeFileSync(
    join(root, "lib", "evals", "orchestration", "index.mjs"),
    'export const createEvaluationHarness = () => ({ runCorpus: async () => ({ corpus: { corpusId: "stub", scenarioCount: 0 }, results: [], report: { slis: {}, safetyGates: [], overall: "PASSED" } }) });\n',
  );
  same(
    bothWays(t, {
      root,
      script: "scripts/run-g7-evaluation.mjs",
      args: ["--out", join(root, "g7.json")],
      status: 0,
      expect: /"overall":"PASSED"/,
    }),
  );
});

test("bench-dwrr runs through a symlink", (t) => {
  same(
    bothWays(t, {
      script: "scripts/bench-dwrr.mjs",
      args: ["--no-such-flag"],
      status: 1,
      expect: /unknown argument/,
    }),
  );
});

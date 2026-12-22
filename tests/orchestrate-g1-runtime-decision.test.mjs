"use strict";

// The decision CLIs redact what they send (B-20a) and run through a symlinked
// checkout (X-C-1); the redactors cover the remaining secret shapes (X-Bb-3,
// W06, W01).
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { runDecisionCli } from "../csm-orchestrate/lib/decision-adapter/cli.mjs";

const exec = promisify(execFile);
const repoRoot = fileURLToPath(new URL("../", import.meta.url));

// Secret-shaped values are assembled at runtime so no literal is committed.
const KEY = ["sk", "live", "abcdef0123456789"].join("-");

const questions = { p: { type: "noul", instructions: "x" } };

test("B-20a: the decision CLI sends only redacted state", async () => {
  const bodies = [];
  await runDecisionCli({
    env: { OPENROUTER_ROUTER_KEY: "k".repeat(24) },
    argv: [
      JSON.stringify({ pointId: "p", state: { apiKey: KEY, note: `Bearer ${KEY}` }, questions }),
    ],
    write: () => {},
    fetchImpl: async (_url, options) => {
      bodies.push(options.body);
      return new Response("{}", { status: 200 });
    },
  });
  assert.equal(bodies.length, 1);
  assert.match(bodies[0], /REDACTED/);
  assert.ok(!bodies[0].includes(KEY), "no planted value leaves the process");
});

for (const [name, args] of [
  ["cli.mjs", []],
  ["consult.mjs", []],
])
  test(`X-C-1: ${name} behaves the same through a symlinked checkout path`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "g1-link-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await symlink(repoRoot, join(dir, "checkout"));
    // A provider with no key: no request leaves the process.
    const env = { PATH: process.env.PATH, CSM_DECISION_CLI: "1" };
    const run = async (root) => {
      const script = join(root, "csm-orchestrate", "lib", "decision-adapter", name);
      const { stdout } = await exec(process.execPath, [script, ...args], { cwd: dir, env });
      return JSON.parse(stdout);
    };
    const real = await run(repoRoot);
    const linked = await run(join(dir, "checkout"));
    assert.equal(linked.ok, real.ok);
    assert.equal(linked.ok, false);
  });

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
import { redactDecisionState } from "../csm-orchestrate/lib/decision-adapter/redaction.mjs";
import { redactTraceValue } from "../csm-orchestrate/lib/recovery.mjs";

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

for (const name of ["cli.mjs", "consult.mjs"])
  test(`X-C-1: ${name} behaves the same through a symlinked checkout path`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "g1-link-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await symlink(repoRoot, join(dir, "checkout"));
    // A provider with no key: no request leaves the process.
    const env = { PATH: process.env.PATH, CSM_DECISION_CLI: "1" };
    const run = async (root) => {
      const script = join(root, "csm-orchestrate", "lib", "decision-adapter", name);
      const { stdout } = await exec(process.execPath, [script], { cwd: dir, env });
      return JSON.parse(stdout);
    };
    const real = await run(repoRoot);
    const linked = await run(join(dir, "checkout"));
    assert.equal(linked.ok, real.ok);
    assert.equal(linked.ok, false);
  });

const SECRET = ["hunter", "2-very-secret"].join("");
const BASIC = Buffer.from(`user:${SECRET}`).toString("base64");
const onWire = (value) => JSON.stringify(redactDecisionState(value, { env: {} }));
const inTrace = (value) => JSON.stringify(redactTraceValue(value));

test("X-Bb-3: password assignments and pass keys never leave or reach a trace", () => {
  const leaks = [
    { x: `password=${SECRET}` },
    { x: `run DB_PASSWORD=${SECRET} make` },
    { x: `export PGPASSWORD="${SECRET} with space"` },
    { x: `MYSQL_PWD='${SECRET}'` },
    { x: JSON.stringify({ password: SECRET }) },
    { x: JSON.stringify({ user: "u", pass: `a\"${SECRET}` }) },
    { x: JSON.stringify(JSON.stringify({ passphrase: SECRET })) },
    { x: `https://h.example/?u=1&password=${SECRET}&n=2` },
    { pass: SECRET },
    { passphrase: SECRET },
    { db_pass: SECRET },
  ];
  for (const [index, value] of leaks.entries()) {
    assert.ok(!onWire(value).includes(SECRET), `wire ${index}: ${onWire(value)}`);
    assert.ok(!inTrace(value).includes(SECRET), `trace ${index}: ${inTrace(value)}`);
  }
});

test("X-Bb-3: ordinary words are left alone", () => {
  const value = {
    bypass: "on",
    passed: 12,
    compass: "north",
    a: "bypass=1 compass=north passed=3 surpass: yes",
    b: "tests pass: 12, password: required",
    c: JSON.stringify({ bypass: "x", passed: "y", compass: "z" }),
    d: "PWD=/home/u OLDPWD=/tmp",
  };
  assert.deepEqual(redactTraceValue(value), value);
  assert.deepEqual(redactDecisionState(value, { env: {} }), value);
});

test("X-Bb-3: the new patterns stay linear", () => {
  const long = [
    "password=".repeat(20_000),
    `password="${"\\a".repeat(100_000)}`,
    `pass${"\\".repeat(200_000)}`,
    `authorization${" ".repeat(200_000)}`,
    "authorization\\\\\\\\".repeat(20_000),
  ];
  const started = process.hrtime.bigint();
  for (const text of long) {
    redactTraceValue(text);
    redactDecisionState(text, { env: {} });
  }
  const elapsed = Number(process.hrtime.bigint() - started) / 1e6;
  assert.ok(elapsed < 4000, `took ${elapsed}ms`);
});

test("W06: Basic credentials as a header pair and in doubly escaped JSON", () => {
  const header = `Basic ${BASIC}`;
  for (const value of [
    { x: ["Authorization", header] },
    { x: [["proxy-authorization", header]] },
    { x: ["Host", "h.example", "Authorization", header] },
    { x: JSON.stringify(["Authorization", header]) },
    { x: JSON.stringify(JSON.stringify({ Authorization: header })) },
  ])
    assert.ok(!onWire(value).includes(BASIC), onWire(value));
});

test("W01: a trace redacts Authorization: Basic", () => {
  for (const text of [
    `Authorization: Basic ${BASIC}`,
    JSON.stringify({ Authorization: `Basic ${BASIC}` }),
  ])
    assert.ok(!inTrace({ text }).includes(BASIC), inTrace({ text }));
  assert.equal(redactTraceValue("Basic understanding"), "Basic understanding");
});

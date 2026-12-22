"use strict";

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  analyzeRepository,
  publicationPaths,
  readPublishedPair,
  writeArtifacts,
} from "../lib/ddd/pipeline.mjs";
import { tempRepo } from "./remediation-helpers.mjs";

const cli = join(import.meta.dirname, "..", "scripts", "ddd.mjs");

async function fixture(t) {
  const root = tempRepo(t, { "billing/a.mjs": "export const a = 1;" });
  const out = join(root, "out");
  mkdirSync(out);
  const pair = (name) => [join(out, `${name}-report.json`), join(out, `${name}-graph.json`)];
  const analysis = (runId) => analyzeRepository({ root, runId });
  return { root, out, pair, analysis };
}

// A process id above every platform's pid_max, so it can never be alive.
const DEAD_PID = 2 ** 30;

function crash(paths, { pid = DEAD_PID, legacy = false } = {}) {
  const createdAt = "2020-01-01T00:00:00.000Z";
  writeFileSync(
    paths.lock,
    JSON.stringify({ format: "csm-ddd-publication-lock/1", token: "dead", pid, createdAt }),
  );
  writeFileSync(
    paths.recoveryLock,
    JSON.stringify({
      format: "csm-ddd-recovery-lock/1",
      token: "dead",
      ...(legacy ? {} : { pid, createdAt }),
    }),
  );
  // A legacy recovery lock carries no timestamp, so its file time is its age.
  utimesSync(paths.recoveryLock, new Date(createdAt), new Date(createdAt));
}

test("I-25 recovery clears both locks left by a crashed writer", async (t) => {
  const { pair, analysis } = await fixture(t);
  const [report, graph] = pair("one");
  const paths = publicationPaths(report, graph);
  crash(paths);
  await writeArtifacts(await analysis("run-a"), report, graph, { recoverAbandonedLock: true });
  assert.equal(existsSync(paths.lock), false);
  assert.equal(existsSync(paths.recoveryLock), false);
  assert.equal((await readPublishedPair(report, graph)).ok, true);
});

test("I-25 recovery never takes locks from a running writer", async (t) => {
  const { pair, analysis } = await fixture(t);
  const [report, graph] = pair("one");
  const paths = publicationPaths(report, graph);
  crash(paths, { pid: process.pid });
  await assert.rejects(
    writeArtifacts(await analysis("run-a"), report, graph, { recoverAbandonedLock: true }),
    /publication lock is owned/,
  );
  assert.match(readFileSync(paths.lock, "utf8"), /"dead"/);
  assert.match(readFileSync(paths.recoveryLock, "utf8"), /"dead"/);
});

test("I-25 the CLI exposes abandoned-lock recovery", async (t) => {
  const { root, pair } = await fixture(t);
  const [report, graph] = pair("one");
  crash(publicationPaths(report, graph), { legacy: true });
  const args = [cli, "--repo", root, "--out-report", report, "--out-graph", graph];
  const refused = spawnSync(process.execPath, args, { encoding: "utf8" });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /--recover-abandoned-lock/);
  const recovered = spawnSync(process.execPath, [...args, "--recover-abandoned-lock"], {
    encoding: "utf8",
  });
  assert.equal(recovered.status, 0, recovered.stderr);
});

test("I-25 a later run in the same directory keeps earlier pairs readable", async (t) => {
  const { pair, analysis } = await fixture(t);
  const first = pair("one");
  const second = pair("two");
  await writeArtifacts(await analysis("run-a"), ...first);
  await writeArtifacts(await analysis("run-b"), ...second);
  const earlier = await readPublishedPair(...first);
  assert.equal(earlier.ok, true, earlier.errors?.join("; "));
  assert.equal(earlier.pointer.runId, "run-a");
  assert.equal((await readPublishedPair(...second)).pointer.runId, "run-b");
});

"use strict";

import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  cleanupWorkspace,
  executeCandidate,
  publishAtomic,
  redactedProvenance,
  sha256,
} from "../lib/runtime/index.mjs";

async function temp() {
  return mkdtemp(join(tmpdir(), "csm-autoresearch-test-"));
}
const node = process.execPath;

test("candidate execution uses argument arrays and an explicit environment allowlist", async () => {
  const root = await temp();
  const result = await executeCandidate({
    command: node,
    args: [
      "-e",
      "process.stdout.write(process.env.VISIBLE || 'missing'); process.stdout.write(process.env.HIDDEN || '')",
    ],
    cwd: root,
    env: { VISIBLE: "yes", HIDDEN: "no" },
    envAllowlist: ["VISIBLE"],
    timeoutMs: 30000,
    maxOutputBytes: 100,
    workspace: root,
  });
  assert.equal(result.status, "ok");
  assert.equal(result.stdout, "yes");
  assert.equal(result.cleanup.verifiable, true);
  assert.equal((await cleanupWorkspace(root)).cleaned, true);
});

test("a cancellation that arrives before the child starts still blocks the run", async () => {
  const root = await temp();
  const candidate = {
    command: node,
    args: ["-e", "require('fs').writeFileSync('ran', '1'); setTimeout(() => {}, 60000)"],
    cwd: root,
    timeoutMs: 30000,
    workspace: root,
  };
  const already = new AbortController();
  already.abort();
  const first = await executeCandidate({ ...candidate, signal: already.signal });
  assert.equal(first.status, "blocked");
  assert.deepEqual(first.diagnostics, ["cancelled"]);
  // Aborted while the workspace is still being inspected, before any listener exists.
  const during = new AbortController();
  const pending = executeCandidate({ ...candidate, signal: during.signal });
  during.abort();
  const second = await pending;
  assert.equal(second.status, "blocked");
  assert.deepEqual(second.diagnostics, ["cancelled"]);
  await assert.rejects(readFile(join(root, "ran")), { code: "ENOENT" });
  await cleanupWorkspace(root);
});

test("output, timeout, cancellation, and workspace limits fail closed", async () => {
  const outputRoot = await temp();
  const output = await executeCandidate({
    command: node,
    args: ["-e", "process.stdout.write('x'.repeat(1000))"],
    cwd: outputRoot,
    timeoutMs: 30000,
    maxOutputBytes: 10,
    workspace: outputRoot,
  });
  assert.equal(output.status, "resource_exhausted");
  await cleanupWorkspace(outputRoot);
  const timeoutRoot = await temp();
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 20);
  const cancelled = await executeCandidate({
    command: node,
    args: ["-e", "setTimeout(() => {}, 60000)"],
    cwd: timeoutRoot,
    timeoutMs: 30000,
    signal: controller.signal,
    workspace: timeoutRoot,
  });
  assert.equal(cancelled.status, "blocked");
  assert.deepEqual(cancelled.diagnostics, ["cancelled"]);
  await cleanupWorkspace(timeoutRoot);
  const workspaceRoot = await temp();
  const full = await executeCandidate({
    command: node,
    args: ["-e", "require('fs').writeFileSync('large', '123456789')"],
    cwd: workspaceRoot,
    timeoutMs: 30000,
    maxWorkspaceBytes: 3,
    workspace: workspaceRoot,
  });
  assert.equal(full.status, "resource_exhausted");
  await cleanupWorkspace(workspaceRoot);
});

test("atomic publication and redacted provenance do not expose paths", async () => {
  const root = await temp();
  const path = join(root, "report.json");
  await publishAtomic(path, { ok: true });
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { ok: true });
  const provenance = redactedProvenance({
    evaluatorHash: sha256("evaluator"),
    environmentHash: sha256("environment"),
    limits: { timeoutMs: 1 },
    sandboxProvider: "provider\nsecret",
  });
  assert.equal(provenance.redacted, true);
  assert.equal(provenance.sandboxProvider, "providersecret");
  assert.equal(JSON.stringify(provenance).includes(root), false);
  assert.equal((await cleanupWorkspace(root)).cleaned, true);
});

test("unsupported command capabilities are not enabled by fallback", async () => {
  const result = await executeCandidate({
    command: node,
    args: [],
    cwd: "/tmp",
    envAllowlist: "not-an-array",
  });
  assert.equal(result.status, "policy_violation");
  const unsupported = await executeCandidate({
    command: node,
    args: [],
    cwd: "/tmp",
    timeoutMs: 30000,
    maxOutputBytes: 100,
    maxMemoryMb: 32,
    workspace: "/tmp/csm-nonexistent-trial",
  });
  assert.equal(unsupported.status, "policy_violation");
});

test("network and unbounded process claims fail before hostile code runs", async () => {
  const root = await temp();
  let executed = false;
  const result = await executeCandidate({
    command: node,
    args: ["-e", "process.env.CREDENTIAL = 'leaked'; process.stdout.write('executed')"],
    cwd: root,
    network: "disabled",
    maxProcesses: 2,
    env: { CREDENTIAL: "synthetic-secret" },
    envAllowlist: ["CREDENTIAL"],
    workspace: root,
  });
  executed = result.stdout === "executed";
  assert.equal(result.status, "policy_violation");
  assert.equal(executed, false);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, "");
  assert.doesNotMatch(JSON.stringify(result), /synthetic-secret/);
  await cleanupWorkspace(root);
});

test("runtime refuses descendant containment claims and preflights workspace bytes", async () => {
  const root = await temp();
  await writeFile(join(root, "oversized"), "123456789");
  const preflight = await executeCandidate({
    command: node,
    args: ["-e", "process.stdout.write('executed')"],
    cwd: root,
    timeoutMs: 30000,
    maxOutputBytes: 100,
    maxWorkspaceBytes: 3,
    workspace: root,
  });
  assert.equal(preflight.status, "resource_exhausted");
  assert.equal(preflight.stdout, "");
  const unsupported = await executeCandidate({
    command: node,
    args: ["-e", "process.stdout.write('executed')"],
    cwd: root,
    timeoutMs: 30000,
    maxOutputBytes: 100,
    requireDescendantContainment: true,
    workspace: root,
  });
  assert.equal(unsupported.status, "policy_violation");
  assert.match(unsupported.diagnostics[0], /descendant containment/);
  await cleanupWorkspace(root);
});

test("output limit aggregates stdout and stderr", async () => {
  const root = await temp();
  const result = await executeCandidate({
    command: node,
    args: ["-e", "process.stdout.write('123456'); process.stderr.write('789012')"],
    cwd: root,
    timeoutMs: 30000,
    maxOutputBytes: 10,
    workspace: root,
  });
  assert.equal(result.status, "resource_exhausted");
  assert.ok(Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr) <= 10);
  await cleanupWorkspace(root);
});

test("timeout performs bounded process-group descendant cleanup", async () => {
  const root = await temp();
  const markerRoot = await temp();
  const marker = join(markerRoot, "descendant-marker");
  const childScript = `setTimeout(()=>require('node:fs').writeFileSync(${JSON.stringify(marker)},'leaked'),4000)`;
  const script = [
    "const {spawn}=require('node:child_process');",
    `spawn(process.execPath,['-e',${JSON.stringify(childScript)}]);`,
    "setTimeout(()=>{},60000);",
  ].join("");
  const result = await executeCandidate({
    command: node,
    args: ["-e", script],
    cwd: root,
    timeoutMs: 500,
    maxOutputBytes: 4096,
    workspace: root,
  });
  assert.equal(result.status, "timed_out");
  await new Promise((resolve) => setTimeout(resolve, 4500));
  await assert.rejects(() => readFile(marker), /ENOENT/);
  await cleanupWorkspace(markerRoot);
});

test("hard timeout does not wait for a detached pipe descendant", async () => {
  const root = await temp();
  const markerRoot = await temp();
  const pidFile = join(markerRoot, "descendant-pid");
  // The descendant leaves the process group and holds the host's output pipes.
  const childScript = `require('node:fs').writeFileSync(${JSON.stringify(pidFile)},String(process.pid)); setTimeout(()=>{},60000)`;
  const script = [
    "const {spawn}=require('node:child_process');",
    `spawn(process.execPath,['-e',${JSON.stringify(childScript)}],{detached:true,stdio:['ignore','inherit','inherit']});`,
    "setTimeout(()=>{},60000);",
  ].join("");
  let pid;
  const readPid = async () => Number(await readFile(pidFile, "utf8").catch(() => "")) || undefined;
  try {
    const started = Date.now();
    const result = await executeCandidate({
      command: node,
      args: ["-e", script],
      cwd: root,
      timeoutMs: 2000,
      maxOutputBytes: 100,
      workspace: root,
    });
    const elapsed = Date.now() - started;
    assert.equal(result.status, "timed_out");
    for (let waited = 0; !pid && waited < 30000; waited += 50) {
      pid = await readPid();
      if (!pid) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(pid, "the descendant never wrote its pid file");
    assert.ok(elapsed < 30000, `returned after ${elapsed} ms`);
    assert.equal(process.kill(pid, 0), true, "the descendant should still be running");
  } finally {
    pid ??= await readPid();
    if (pid)
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // It has already exited.
      }
    await cleanupWorkspace(markerRoot);
  }
});

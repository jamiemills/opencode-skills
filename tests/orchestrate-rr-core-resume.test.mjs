"use strict";
// Repo-review regressions for the orchestrator run loop: resume correctness,
// cursor ownership, run receipts and the remainder policy. Each test runs the
// real orchestrate() against the real sqlite cursor store and a stub host.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { loadCapabilities } from "../csm-orchestrate/lib/capabilities.mjs";
import { orchestrate } from "../csm-orchestrate/lib/index.mjs";
import { redactTraceValue } from "../csm-orchestrate/lib/recovery.mjs";
import {
  createMemoryTransport,
  createTelemetryEmitter,
} from "../csm-orchestrate/lib/telemetry.mjs";
import { createSqliteStore } from "../lib/orchestration-store/index.mjs";
import { approachFor, hostFixture, workingOptions } from "./helpers-final-review.mjs";

const capabilities = await loadCapabilities();
const directory = mkdtempSync(join(tmpdir(), "rr-core-"));
const newStore = (name) =>
  createSqliteStore({ mode: "wal", databasePath: join(directory, `${name}.db`) });

const approvalsFor =
  (runId) =>
  async ({ phase, node, childRunId }) => ({
    schema: "csm-orchestrate-approval/1",
    approvalId: `approval-${childRunId}`,
    binding: {
      parentRunId: runId,
      childRunId,
      phaseId: phase.phaseId,
      edgeId: `edge-${node.nodeId}`,
    },
    scope: node.approvalScope.length ? node.approvalScope : ["read"],
    approvedDigest: node.capabilityDigest,
    approvedAt: "2026-09-01T00:00:00.000Z",
    expiresAt: "2099-09-01T00:00:00.000Z",
    status: "approved",
  });

const options = (runId, host, store, extra = {}) => ({
  approach: approachFor(runId, "exp"),
  runId,
  host,
  capabilities,
  signals: { capabilities: ["csm-build"], inputs: ["plan"] },
  approvals: approvalsFor(runId),
  cursorStore: store,
  retryBackoffMs: 0,
  childArtifactResolver: host.artifactResolver,
  artifactResolver: host.artifactResolver,
  schemaRegistry: { resolve() {}, validate: () => ({ valid: true, errors: [] }) },
  ...extra,
});

const nodeState = (result) => result.progress.items.map((item) => item.state);

test("A-01: resume does not verify a run whose artifact does not exist", async () => {
  const base = hostFixture({ ideaSlug: "exp" });
  const host = {
    invokeSiblingSkill: (request) => base.invokeSiblingSkill(request),
    artifactResolver: {
      async resolve() {
        return { status: "missing", code: "missing", message: "artifact file does not exist" };
      },
    },
  };
  const store = newStore("a01");
  const run = () => orchestrate(options("run-rr-a01", host, store));

  const first = await run();
  assert.equal(first.outcome.status, "INCOMPLETE");
  const resumed = await run();
  assert.equal(resumed.outcome.status, "INCOMPLETE");
  assert.equal(resumed.reason, "missing");
  assert.equal(resumed.outcome.accepted, false);
  assert.equal(base.calls, 1);
});

// The process-local fallback is only for artifacts the live run validated.
test("A-01: a process-local resolver does not excuse an artifact that was never validated", async () => {
  const base = hostFixture({ ideaSlug: "exp" });
  const host = {
    invokeSiblingSkill: (request) => base.invokeSiblingSkill(request),
    artifactResolver: {
      processLocal: true,
      async resolve() {
        return { status: "missing", code: "missing", message: "artifact file does not exist" };
      },
    },
  };
  const store = newStore("a01-local");
  const run = () => orchestrate(options("run-rr-a01-local", host, store));

  assert.equal((await run()).outcome.status, "INCOMPLETE");
  const resumed = await run();
  assert.equal(resumed.outcome.status, "INCOMPLETE");
  assert.equal(resumed.reason, "missing");
  assert.equal(base.calls, 1);
});

test("A-01: resume applies the output size cap to the stored child response", async () => {
  const host = hostFixture({ ideaSlug: "exp" });
  const store = newStore("a01-size");
  const run = () => orchestrate(options("run-rr-a01-size", host, store, { maxOutputSize: 64 }));

  const first = await run();
  assert.equal(first.reason, "output-size-exceeded");
  const resumed = await run();
  assert.equal(resumed.reason, "output-size-exceeded");
  assert.notEqual(resumed.outcome.status, "REQUIRES_REVIEW");
});

test("A-01: resume rejects an artifact that changed after the live run", async () => {
  const base = hostFixture({ ideaSlug: "exp" });
  let tampered = false;
  const host = {
    invokeSiblingSkill: (request) => base.invokeSiblingSkill(request),
    artifactResolver: {
      async resolve(path, expected) {
        if (tampered)
          return { status: "rejected", code: "digest-mismatch", message: "file digest differs" };
        return base.artifactResolver.resolve(path, expected);
      },
    },
  };
  const store = newStore("a01-tamper");
  const run = () => orchestrate(options("run-rr-a01-tamper", host, store));

  const first = await run();
  assert.equal(first.outcome.status, "REQUIRES_REVIEW");
  tampered = true;
  const resumed = await run();
  assert.equal(resumed.outcome.status, "INCOMPLETE");
  assert.equal(resumed.reason, "digest-mismatch");
});

test("A-03: a blocked resume keeps its real reason", async () => {
  const host = {
    artifactResolver: hostFixture({ ideaSlug: "exp" }).artifactResolver,
    async invokeSiblingSkill() {
      return { status: "failed", failure: { class: "child", code: "boom", message: "x" } };
    },
  };
  const store = newStore("a03");
  const run = () => orchestrate(options("run-rr-a03", host, store));

  await run();
  const resumed = await run();
  assert.equal(resumed.reason, "durable-terminal-child");
  assert.equal(resumed.outcome.status, "BLOCKED");
  assert.equal(resumed.gate.failures[0].message, "resume blocked: durable-terminal-child");
});

test("CO-27c: the run loop hides an environment secret in a failed child's message", async (t) => {
  const name = "DB_PASSWORD";
  const before = process.env[name];
  t.after(() => {
    if (before === undefined) delete process.env[name];
    else process.env[name] = before;
  });
  // No pattern matches the message, so only the environment's value can.
  const secret = ["Qv", "bnMkLpOiUyTr"].join("");
  process.env[name] = secret;
  const host = {
    artifactResolver: hostFixture({ ideaSlug: "exp" }).artifactResolver,
    async invokeSiblingSkill() {
      const message = `got ${secret}`;
      return { status: "failed", failure: { class: "child", code: "boom", message } };
    },
  };
  const result = await orchestrate(options("run-rr-env", host, newStore("env")));
  assert.equal(result.gate.failures[0].message, "got [REDACTED]");
});

test("A-04: a run that succeeded on retry can be resumed", async () => {
  const base = hostFixture({ ideaSlug: "exp" });
  let dispatches = 0;
  const host = {
    artifactResolver: base.artifactResolver,
    async invokeSiblingSkill(request) {
      dispatches += 1;
      if (dispatches === 1)
        return { status: "failed", failure: { class: "transport", code: "flaky", message: "x" } };
      return base.invokeSiblingSkill(request);
    },
  };
  const store = newStore("a04");
  const run = () => orchestrate(options("run-rr-a04", host, store));

  const first = await run();
  assert.equal(first.outcome.status, "REQUIRES_REVIEW");
  const resumed = await run();
  assert.equal(resumed.reason, "independent-final-review-required");
  assert.equal(resumed.outcome.status, "REQUIRES_REVIEW");
  assert.equal(dispatches, 2, "resume must not dispatch again");
});

test("A-05: a child that returned path-bearing artifacts can be resumed", async () => {
  const base = hostFixture({ ideaSlug: "exp" });
  const digest = `sha256:${"e".repeat(64)}`;
  const host = {
    artifactResolver: {
      async resolve(path, expected = {}) {
        return {
          status: "resolved",
          path,
          owner: expected.expectedOwner,
          fileDigest: expected.expectedFileDigest,
          value: {
            evidenceId: "ev-out",
            artifactId: "art-out",
            owner: expected.expectedOwner,
            runId: expected.expectedSourceRunId,
            sourceRunId: expected.expectedSourceRunId,
            schema: "csm-norms/1",
          },
        };
      },
    },
    async invokeSiblingSkill(request) {
      const result = await base.invokeSiblingSkill(request);
      result.evidence = [];
      result.technical[0].evidenceRefs = ["ev-out"];
      result.functional[0].evidenceRefs = ["ev-out"];
      result.outputArtifactRefs = [
        {
          outputName: "norms",
          name: "norms",
          kind: "artifact",
          artifactId: "art-out",
          evidenceId: "ev-out",
          owner: request.skill,
          sourceOwner: request.skill,
          sourceRunId: request.childRunId,
          sourceArtifactId: "art-out",
          schema: "csm-norms/1",
          schemaRevision: 1,
          path: "out.json",
          resolution: "fixture",
          digest,
        },
      ];
      return result;
    },
  };
  const store = newStore("a05");
  const run = () =>
    orchestrate(options("run-rr-a05", host, store, { signals: { capabilities: ["csm-scan"] } }));

  const first = await run();
  assert.equal(first.outcome.status, "REQUIRES_REVIEW");
  const resumed = await run();
  assert.equal(resumed.reason, "independent-final-review-required");
  assert.equal(base.calls, 1);
});

test("A-12: a node blocked for missing approval runs once approval is granted", async () => {
  const host = hostFixture({ ideaSlug: "exp" });
  const store = newStore("a12-approval");

  const first = await orchestrate(
    options("run-rr-a12", host, store, { approvals: async () => undefined }),
  );
  assert.equal(first.reason, "missing-approval");
  assert.equal(host.calls, 0);

  const resumed = await orchestrate(options("run-rr-a12", host, store));
  assert.equal(resumed.reason, "independent-final-review-required");
  assert.equal(resumed.outcome.status, "REQUIRES_REVIEW");
  assert.equal(host.calls, 1);
  // The blocked item reopens with the dispatch and ends as the receipt implies.
  assert.deepEqual(nodeState(resumed), ["verified"]);
});

test("A-12: a node stopped by the step cap runs on resume", async () => {
  const host = hostFixture({ ideaSlug: "exp" });
  const store = newStore("a12-steps");

  const first = await orchestrate(options("run-rr-a12-steps", host, store, { maxSteps: 0 }));
  assert.equal(first.reason, "max-steps-exceeded");
  assert.equal(host.calls, 0);

  const resumed = await orchestrate(options("run-rr-a12-steps", host, store));
  assert.equal(resumed.reason, "independent-final-review-required");
  assert.equal(host.calls, 1);
});

test("A-12: a retry refused before dispatch is retried on resume", async () => {
  const base = hostFixture({ ideaSlug: "exp" });
  let dispatches = 0;
  const host = {
    artifactResolver: base.artifactResolver,
    async invokeSiblingSkill(request) {
      dispatches += 1;
      if (dispatches === 1)
        return { status: "failed", failure: { class: "transport", code: "flaky", message: "x" } };
      return base.invokeSiblingSkill(request);
    },
  };
  const store = newStore("a12-retry");
  const granted = approvalsFor("run-rr-a12-retry");

  const first = await orchestrate(
    options("run-rr-a12-retry", host, store, {
      approvals: async (context) => (context.attempt ? undefined : granted(context)),
    }),
  );
  assert.equal(first.reason, "missing-approval");
  assert.equal(dispatches, 1);

  const resumed = await orchestrate(options("run-rr-a12-retry", host, store));
  assert.equal(resumed.reason, "independent-final-review-required");
  assert.equal(dispatches, 2);
});

test("A-13: a remainder phase never turns a hard node failure into VERIFIED", async () => {
  const runId = "run-rr-a13";
  const review = await workingOptions({
    runId,
    ideaSlug: "exp",
    finalReview: async (request) => ({
      reviewId: "review-exp-final",
      runId,
      status: "ACCEPTED",
      independent: true,
      requirementCoverage: [
        {
          requirementId: request.requirements[0].requirementId,
          evidenceRefs: [
            {
              evidenceId: request.evidence[0].evidenceId,
              acceptanceSignalId: request.evidence[0].acceptanceSignalId,
            },
          ],
        },
      ],
      evidenceEntailment: "supported",
      technical: [{ status: "pass" }],
      functional: [{ status: "pass" }],
      findings: [],
    }),
  });
  const base = hostFixture({ ideaSlug: "exp" });
  const skills = [];
  const host = {
    invokeReview: review.host.invokeReview,
    async invokeSiblingSkill(request) {
      skills.push(request.skill);
      if (skills.length === 1)
        return {
          status: "failed",
          failure: { class: "policy", code: "tests-failed", message: "node failed" },
        };
      const result = await base.invokeSiblingSkill(request);
      result.evidence[0].requirementIds = ["req-exp-p1"];
      return result;
    },
  };
  const reviewRoot = mkdtempSync(join(directory, "review-"));
  const resolver = {
    async resolve(path, expected = {}) {
      if (!path.startsWith("review-")) return base.artifactResolver.resolve(path, expected);
      const bytes = await readFile(join(reviewRoot, path));
      return {
        status: "resolved",
        owner: expected.expectedOwner,
        fileDigest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
        value: JSON.parse(bytes),
      };
    },
  };

  const result = await orchestrate(
    options(runId, host, newStore("a13"), {
      signals: { capabilities: ["csm-scan", "csm-ddd"] },
      maxParallelism: 1,
      remainderPolicy: { maxRemainders: 1 },
      artifactResolver: resolver,
      childArtifactResolver: base.artifactResolver,
      reviewArtifactRoot: reviewRoot,
    }),
  );

  assert.equal(skills.length, 2, "the remainder phase still runs the pending node");
  assert.equal(result.outcome.status, "FAILED");
  assert.equal(result.outcome.accepted, false);
  assert.equal(result.reason, "tests-failed");
  assert.equal(result.supersession.resumable, true);
});

test("A-14: a resume that ends differently is persisted under a new receipt id", async () => {
  const runId = "run-rr-a14";
  const host = hostFixture({ ideaSlug: "exp" });
  const store = newStore("a14");
  const durable = async () =>
    (await store.loadTerminalRecords(runId)).map((record) => [
      record.receiptId,
      record.result.outcome.status,
    ]);

  const first = await orchestrate(options(runId, host, store));
  assert.equal(first.outcome.status, "REQUIRES_REVIEW");
  const second = await orchestrate(options(runId, host, store, { finalReview: async () => null }));
  assert.equal(second.outcome.status, "INCOMPLETE");
  assert.equal(second.receipt.receiptId, `${first.receipt.receiptId}-r2`);
  assert.deepEqual(await durable(), [
    [first.receipt.receiptId, "REQUIRES_REVIEW"],
    [second.receipt.receiptId, "INCOMPLETE"],
  ]);

  // The same ending again is not written twice.
  const third = await orchestrate(options(runId, host, store, { finalReview: async () => null }));
  assert.equal(third.receipt.receiptId, second.receipt.receiptId);
  assert.equal((await durable()).length, 2);
});

test("A-16: a node keeps one task and worker id from start to finish", async () => {
  for (const fail of [false, true]) {
    const runId = `run-rr-a16-${fail}`;
    const emitter = createTelemetryEmitter({ transport: createMemoryTransport(), runId });
    const base = hostFixture({ ideaSlug: "exp" });
    const host = fail
      ? {
          artifactResolver: base.artifactResolver,
          async invokeSiblingSkill() {
            return { status: "failed", failure: { class: "child", code: "boom", message: "x" } };
          },
        }
      : base;
    await orchestrate(options(runId, host, newStore(`a16-${fail}`), { telemetryEmitter: emitter }));
    const events = (await emitter.getEvents()).filter((event) =>
      /^(task|worker)\./.test(event.eventType),
    );
    assert.ok(events.length >= 3);
    assert.equal(new Set(events.map((event) => event.workerId)).size, 1);
    assert.equal(new Set(events.map((event) => event.taskId)).size, 1);
  }
});

test("C-05: a writer that lost its cursor is blocked instead of overwriting it", async () => {
  const runId = "run-rr-c05";
  const store = newStore("c05");
  const base = hostFixture({ ideaSlug: "exp" });
  let taken;
  const host = {
    artifactResolver: base.artifactResolver,
    async invokeSiblingSkill(request) {
      // A second writer claims the node cursor while the child is running.
      const [cursorId] = await store.listCursorIds(runId);
      const meta = await store.getCursorMeta(cursorId);
      taken = { cursorId, ...(await store.claimCursor(cursorId, meta.revision)) };
      return base.invokeSiblingSkill(request);
    },
  };

  const result = await orchestrate(options(runId, host, store));

  assert.equal(result.outcome.status, "BLOCKED");
  assert.equal(result.reason, "stale-writer");
  assert.equal((await store.getCursorMeta(taken.cursorId)).revision, taken.revision);
  assert.equal((await store.loadCursor(taken.cursorId)).checkpointState, "saved");
});

test("C-05: every node cursor write carries a revision and the claimed fence", async () => {
  const store = newStore("c05-args");
  const writes = [];
  const save = store.saveCursor.bind(store);
  store.saveCursor = (cursor, saveOptions = {}) => {
    writes.push(saveOptions);
    return save(cursor, saveOptions);
  };

  await orchestrate(options("run-rr-c05-args", hostFixture({ ideaSlug: "exp" }), store));

  assert.equal(writes.length, 2);
  assert.deepEqual(writes[0], { expectedRevision: 0 });
  assert.deepEqual(writes[1], { expectedRevision: 2, fencingToken: 1 });
});

test("B-20b: trace redaction covers credential shapes inside strings", () => {
  const bearer = ["Bear", "er ", "a1".repeat(12)].join("");
  const provider = ["sk", "-live-", "b2".repeat(12)].join("");
  const github = ["gh", "p_", "x".repeat(36)].join("");
  const url = ["https://user:", "hunter2hunter2", "@example.invalid/path"].join("");

  const redacted = redactTraceValue({
    note: `curl -H "Authorization: ${bearer}"`,
    request: { prompt: `use key ${provider} and ${github}` },
    list: [url],
    auth: "opaque-value",
    plain: "risk-assessment of the task-scheduler sha256 digest",
  });

  const text = JSON.stringify(redacted);
  for (const secret of [bearer, provider, github, "hunter2hunter2", "opaque-value"])
    assert.equal(text.includes(secret), false, `leaked: ${secret.slice(0, 4)}`);
  assert.equal(redacted.list[0], "https://user:[REDACTED]@example.invalid/path");
  assert.equal(redacted.plain, "risk-assessment of the task-scheduler sha256 digest");
});

test("FU-001: a step cap between a failed attempt and its retry does not block the resume", async () => {
  const base = hostFixture({ ideaSlug: "exp" });
  let dispatches = 0;
  const host = {
    artifactResolver: base.artifactResolver,
    async invokeSiblingSkill(request) {
      dispatches += 1;
      if (dispatches === 1)
        return { status: "failed", failure: { class: "transport", code: "flaky", message: "x" } };
      return base.invokeSiblingSkill(request);
    },
  };
  const store = newStore("fu001");

  const first = await orchestrate(options("run-rr-fu001", host, store, { maxSteps: 1 }));
  assert.equal(first.reason, "max-steps-exceeded");
  assert.equal(dispatches, 1);

  const resumed = await orchestrate(options("run-rr-fu001", host, store));
  assert.equal(resumed.outcome.status, "REQUIRES_REVIEW", resumed.reason);
  assert.equal(dispatches, 2);
});

test("FU-003: the loser of two concurrent runs of one run id ends as a stale writer", async () => {
  const runId = "run-rr-fu003";
  const host = hostFixture({ ideaSlug: "exp" });
  const store = newStore("fu003");
  // Holds each run's first progress read until both have made it, so that both
  // write from the same revision whatever the machine load.
  const loadProgress = store.loadProgress;
  let release;
  const bothRead = new Promise((resolve) => (release = resolve));
  let reads = 0;
  store.loadProgress = async (...args) => {
    const loaded = await loadProgress(...args);
    reads += 1;
    if (reads === 2) release();
    await bothRead;
    return loaded;
  };
  const run = () => orchestrate(options(runId, host, store));

  const results = await Promise.all([run(), run()]);

  const reasons = results.map((result) => result.reason);
  assert.equal(reasons.includes("unhandled-exception"), false, reasons.join(", "));
  assert.ok(reasons.includes("stale-writer"), reasons.join(", "));
  assert.ok(host.calls <= 1, `host calls: ${host.calls}`);
});

// CO-13: credential-shaped values are built at run time, never written here.
const CREDENTIAL = ["gh", "p_", "x".repeat(36)].join("");
const CREDENTIAL_START = CREDENTIAL.slice(0, 8);
// The credential starts `lead` characters into the message.
const messageWithCredential = (lead) => `${"m".repeat(lead - 1)} ${CREDENTIAL} trailing text`;

async function crashRecorded(name, message) {
  const runId = `run-rr-co13-${name}`;
  const transport = createMemoryTransport();
  const result = await orchestrate(
    options(runId, hostFixture({ ideaSlug: "exp" }), newStore(`co13-${name}`), {
      telemetryEmitter: createTelemetryEmitter({ runId, transport }),
      approvals: async () => {
        throw new Error(message);
      },
    }),
  );
  assert.equal(result.reason, "unhandled-exception");
  return transport.list().find((event) => event.eventType === "terminal").payload.crash;
}

test("CO-13: the recorded crash message is redacted before it is cut", async () => {
  // Early in the message, and across the 200 character cut.
  for (const lead of [20, 190]) {
    const crash = await crashRecorded(`cut-${lead}`, messageWithCredential(lead));
    assert.equal(crash.includes(CREDENTIAL_START), false, `leaked at ${lead}: ${crash.slice(-20)}`);
    assert.ok(crash.length <= 200);
  }
});

test("CO-13: the cut leaves no part of a redaction marker", async () => {
  const crash = await crashRecorded("marker", messageWithCredential(195));
  assert.equal(crash, `${"m".repeat(194)} `);
});

test("CO-13: the CSM_DEBUG2 crash stack is redacted", async (t) => {
  const printed = [];
  t.mock.method(console, "error", (...parts) => printed.push(parts.join(" ")));
  const previous = process.env.CSM_DEBUG2;
  process.env.CSM_DEBUG2 = "1";
  t.after(() => {
    if (previous === undefined) delete process.env.CSM_DEBUG2;
    else process.env.CSM_DEBUG2 = previous;
  });
  await crashRecorded("debug", messageWithCredential(20));
  const stack = printed.find((line) => line.startsWith("CSM_DEBUG2 crash:"));
  assert.equal(stack.includes(CREDENTIAL_START), false);
});

test("CO-13: a child's failure text is redacted before it is cut into the blocker", async () => {
  for (const lead of [20, 490]) {
    const host = {
      artifactResolver: hostFixture({ ideaSlug: "exp" }).artifactResolver,
      async invokeSiblingSkill() {
        return {
          status: "failed",
          failure: { class: "child", code: CREDENTIAL, message: messageWithCredential(lead) },
        };
      },
    };
    const result = await orchestrate(
      options(`run-rr-co13-blocker-${lead}`, host, newStore(`co13-blocker-${lead}`)),
    );
    const { code, message } = result.progress.items[0].blocker;
    assert.equal(message.includes(CREDENTIAL_START), false, `leaked at ${lead}`);
    assert.equal(code.includes(CREDENTIAL_START.toUpperCase()), false, code);
  }
});

test("CO-13: store error text is redacted in the run's reconciliation events", async () => {
  const runId = "run-rr-co13-store";
  const transport = createMemoryTransport();
  const store = newStore("co13-store");
  const { loadProgress, saveCursor } = store;
  let reads = 0;
  store.loadProgress = (...args) => {
    reads += 1;
    if (reads === 1) throw new Error(messageWithCredential(190));
    return loadProgress(...args);
  };
  store.saveCursor = (cursor, ...rest) => {
    if (cursor.cursorId.startsWith("cursor-supersession-"))
      throw new Error(messageWithCredential(190));
    return saveCursor(cursor, ...rest);
  };
  const host = {
    artifactResolver: hostFixture({ ideaSlug: "exp" }).artifactResolver,
    async invokeSiblingSkill() {
      return { status: "failed", failure: { class: "child", code: "boom", message: "x" } };
    },
  };
  await orchestrate(
    options(runId, host, store, {
      telemetryEmitter: createTelemetryEmitter({ runId, transport }),
    }),
  );
  const payloads = transport.list().map((event) => event.payload);
  const reload = payloads.find((payload) => payload.status === "progress-reload-skipped");
  const persist = payloads.find((payload) => payload.code === "supersession-persist-failed");
  assert.equal(reload.reason.includes(CREDENTIAL_START), false);
  assert.equal(persist.message.includes(CREDENTIAL_START), false);
});

// CO-18: every record the orchestrator writes or returns, without the child
// attempt table, which invocation.mjs fills with the child's own response.
async function recordsOf(store, runId, result, transport) {
  const cursorIds = await store.listCursorIds(runId);
  return JSON.stringify({
    result,
    cursors: await Promise.all(cursorIds.map((id) => store.loadCursor(id))),
    terminal: await store.loadTerminalRecords(runId),
    progress: await store.loadProgress(`progress-run-${runId}`),
    events: transport?.list() ?? [],
  });
}

const QUOTING = `upstream said ${CREDENTIAL} and gave up`;
const assertNoCredential = (records) =>
  assert.equal(
    records.includes(CREDENTIAL_START),
    false,
    records.slice(records.indexOf(CREDENTIAL_START) - 120).slice(0, 180),
  );

async function co18Run(name, host, extra = {}, prepare = () => {}) {
  const runId = `run-rr-co18-${name}`;
  const store = newStore(`co18-${name}`);
  prepare(store);
  const transport = createMemoryTransport();
  const result = await orchestrate(
    options(runId, host, store, {
      telemetryEmitter: createTelemetryEmitter({ runId, transport }),
      ...extra,
    }),
  );
  return { result, records: await recordsOf(store, runId, result, transport) };
}

test("CO-18: a child's failure message is redacted in the gate and the supersession", async () => {
  const host = {
    artifactResolver: hostFixture({ ideaSlug: "exp" }).artifactResolver,
    async invokeSiblingSkill() {
      return { status: "failed", failure: { class: "child", code: "boom", message: QUOTING } };
    },
  };
  const { result, records } = await co18Run("child", host);
  assert.equal(result.reason, "boom");
  assert.equal(result.supersession.failure.failure.message, "upstream said [REDACTED] and gave up");
  assertNoCredential(records);
});

test("CO-18: a refused worker lease message is redacted", async () => {
  const { result, records } = await co18Run("lease", hostFixture({ ideaSlug: "exp" }), {}, (s) => {
    s.claimWorker = async () => {
      throw new Error(QUOTING);
    };
  });
  assert.equal(result.reason, "worker-lease-held");
  assertNoCredential(records);
});

test("CO-18: an upstream handoff error message is redacted", async () => {
  const base = hostFixture({ ideaSlug: "exp" });
  const input = {
    name: "plan",
    kind: "artifact",
    artifactId: "artifact-plan",
    sourceOwner: "csm-plan",
    sourceRunId: "run-external-plan",
    sourceArtifactId: "artifact-plan",
    schema: "csm-plan/2",
    schemaRevision: 2,
    path: "external-plan.json",
    resolution: "fixture",
    digest: `sha256:${"e".repeat(64)}`,
  };
  const resolver = {
    async resolve() {
      throw new Error(QUOTING);
    },
  };
  const { result, records } = await co18Run("upstream", base, {
    inputArtifactRefs: [input],
    childArtifactResolver: resolver,
  });
  assert.equal(result.reason, "invalid-upstream-handoff");
  assertNoCredential(records);
});

test("CO-18: telemetry loss records on the returned receipt are redacted", async () => {
  const runId = "run-rr-co18-loss";
  const sink = () => {
    throw new Error(QUOTING);
  };
  // A bare emitter, then the real one, whose own loss records pass through too.
  for (const [index, telemetryEmitter] of [
    { emit: sink },
    createTelemetryEmitter({ runId, transport: { write: sink, list: () => [] } }),
  ].entries()) {
    const result = await orchestrate(
      options(runId, hostFixture({ ideaSlug: "exp" }), newStore(`co18-loss-${index}`), {
        telemetryEmitter,
      }),
    );
    assert.ok(result.telemetryLosses.length > 0);
    assertNoCredential(JSON.stringify(result));
  }
});

test("CO-18: a rejected dynamic proposal's message is redacted", async () => {
  const { result, records } = await co18Run("dynamic", hostFixture({ ideaSlug: "exp" }), {
    dynamicApproved: true,
    dynamicProposal: new Proxy(
      {},
      {
        get() {
          throw new Error(QUOTING);
        },
      },
    ),
  });
  assert.equal(result.failure.code, "dynamic-proposal-rejected");
  assertNoCredential(records);
});

const reviewRefs = (recordId) =>
  ["review", "artifact", "receipt"].map((recordType) => ({
    recordType,
    recordId,
    schema: "csm-wrong/1",
    path: "review.json",
    digest: `sha256:${"a".repeat(64)}`,
    sourceDigest: `sha256:${"b".repeat(64)}`,
    sourceArtifactId: "artifact-review",
    sourceRunId: "run-review",
    sourceOwner: "reviewer",
  }));

const reviewer = (answer) => ({
  producerExecutorId: "producer",
  finalReviewExecutor: { invokeReview: async () => answer },
});

test("CO-18: an ambiguous final review's message is redacted", async () => {
  const { result, records } = await co18Run(
    "ambiguous",
    hostFixture({ ideaSlug: "exp" }),
    reviewer({ status: "failed", failure: { code: "review-broke", message: QUOTING } }),
  );
  assert.equal(result.reason, "upstream said [REDACTED] and gave up");
  assertNoCredential(records);
});

test("CO-18: a host review artifact failure message is redacted", async () => {
  const { result, records } = await co18Run(
    "host-artifact",
    hostFixture({ ideaSlug: "exp" }),
    reviewer({ status: "completed", review: {}, reviewArtifactRefs: reviewRefs(CREDENTIAL) }),
  );
  assert.equal(result.reason, "invalid-review-artifact");
  assertNoCredential(records);
});

test("CO-18: an injected review artifact failure message is redacted", async () => {
  const runId = "run-rr-co18-injected";
  const { result, records } = await co18Run("injected", hostFixture({ ideaSlug: "exp" }), {
    finalReview: async (request) => ({
      reviewArtifactRefs: reviewRefs(CREDENTIAL),
      review: {
        schema: "csm-orchestrate-adversarial-review/2",
        reviewId: "review-exp-final",
        runId,
        phaseId: request.phase.phaseId,
        status: "ACCEPTED",
        independent: true,
        provenance: {
          mode: "local-test-seam",
          reviewer: "test",
          reviewerChildRunId: "run-rr-co18-reviewer",
        },
        requirementCoverage: [],
        evidenceEntailment: "supported",
        technical: [],
        functional: [],
        findings: [],
      },
    }),
  });
  assert.equal(result.reason, "invalid-review-artifact", JSON.stringify(result.failure));
  assertNoCredential(records);
});

test("CO-18: a failed durable reconciliation message is redacted", async () => {
  const runId = "run-rr-co18-reconcile";
  const store = newStore("co18-reconcile");
  const host = hostFixture({ ideaSlug: "exp" });
  const scan = { signals: { capabilities: ["csm-scan"] } };
  // Leaves a saved cursor of a read-only node with nothing dispatched.
  await orchestrate(options(runId, host, store, { ...scan, approvals: async () => undefined }));
  const { loadCursor } = store;
  store.loadCursor = async (...args) => {
    const cursor = await loadCursor(...args);
    if (cursor) delete cursor.terminalIntent;
    return cursor;
  };
  store.recordReconciliation = async () => {
    throw new Error(QUOTING);
  };
  const result = await orchestrate(options(runId, host, store, scan));
  assert.equal(result.reason, "reconciliation-required");
  assertNoCredential(await recordsOf(store, runId, result));
});

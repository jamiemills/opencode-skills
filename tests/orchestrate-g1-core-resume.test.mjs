"use strict";
// Gap regressions for the orchestrator resume path, approvals and the isolation
// gate (B-22, A-06, A-12, J-06, X-A-2, X-A-1). Each runs the real orchestrate()
// against the real sqlite cursor store and a stub host.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

import { loadCapabilities } from "../csm-orchestrate/lib/capabilities.mjs";
import { orchestrate } from "../csm-orchestrate/lib/index.mjs";
import {
  createProgressDocument,
  itemForNode,
  updateProgress,
} from "../csm-orchestrate/lib/progress.mjs";
import { createInProcessExecutorAdapter } from "../csm-orchestrate/lib/skill-executor-adapter.mjs";
import {
  createExecutorDescriptors,
  createExecutorHandlers,
} from "../csm-orchestrate/lib/skill-executor-handlers.mjs";
import { createSkillExecutorRegistry } from "../csm-orchestrate/lib/skill-executor-registry.mjs";
import {
  createMemoryTransport,
  createTelemetryEmitter,
  TELEMETRY_EVENT_SCHEMA_ID_V2,
} from "../csm-orchestrate/lib/telemetry.mjs";
import { foldWorkerState } from "../csm-orchestrate/lib/worker-state.mjs";
import { createSqliteStore } from "../lib/orchestration-store/index.mjs";
import { digest } from "../lib/schema-runtime/index.mjs";
import { approachFor, hostFixture } from "./helpers-final-review.mjs";

const capabilities = await loadCapabilities();
const directory = mkdtempSync(join(tmpdir(), "csm-g1-core-"));
after(() => rmSync(directory, { recursive: true, force: true }));
let stores = 0;
const newStore = () =>
  createSqliteStore({ mode: "wal", databasePath: join(directory, `${(stores += 1)}.db`) });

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

const itemStates = (result) => result.progress.items.map((item) => item.state);

// A host whose artifact resolver can be switched to answer "missing".
function switchableHost() {
  const base = hostFixture({ ideaSlug: "exp" });
  const host = {
    missing: false,
    get calls() {
      return base.calls;
    },
    invokeSiblingSkill: (request) => base.invokeSiblingSkill(request),
    artifactResolver: {
      async resolve(path, expected) {
        return host.missing
          ? { status: "missing", code: "missing", message: "artifact file does not exist" }
          : base.artifactResolver.resolve(path, expected);
      },
    },
  };
  return host;
}

// One telemetry stream shared by every run of a run id, folded after each.
function workerStream(runId) {
  const transport = createMemoryTransport();
  return {
    run: (host, store, extra = {}) =>
      orchestrate(
        options(runId, host, store, {
          telemetryEmitter: createTelemetryEmitter({ runId, transport }),
          ...extra,
        }),
      ),
    events: () => transport.list(),
    row() {
      const { workers } = foldWorkerState(transport.list());
      assert.equal(workers.length, 1);
      return workers[0];
    },
  };
}

test("B-22: a worker blocked for approval reads completed after the resume", async () => {
  const stream = workerStream("run-g1-b22-approval");
  const host = hostFixture({ ideaSlug: "exp" });
  const store = newStore();
  await stream.run(host, store, { approvals: async () => undefined });
  assert.equal(stream.row().state, "failed");
  await stream.run(host, store, { approvals: async () => undefined });
  assert.equal(stream.row().state, "failed");
  await stream.run(host, store);
  assert.equal(stream.row().state, "completed");
});

test("B-22: a worker re-accepted from durable state reads what the latest run found", async () => {
  const stream = workerStream("run-g1-b22-missing");
  const host = switchableHost();
  const store = newStore();
  host.missing = true;
  await stream.run(host, store);
  await stream.run(host, store);
  assert.equal(stream.row().state, "failed");
  host.missing = false;
  const resumed = await stream.run(host, store);
  assert.equal(resumed.outcome.status, "REQUIRES_REVIEW");
  assert.equal(host.calls, 1);
  assert.equal(stream.row().state, "completed");
  host.missing = true;
  await stream.run(host, store);
  assert.equal(stream.row().state, "failed");
});

test("B-22: a node that failed before its first cursor reads completed after the resume", async () => {
  const stream = workerStream("run-g1-b22-precursor");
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
  let missing = true;
  const resolver = {
    async resolve(path, expected) {
      if (path !== input.path) return base.artifactResolver.resolve(path, expected);
      return missing
        ? { status: "missing", code: "missing" }
        : {
            status: "resolved",
            owner: expected.expectedOwner,
            fileDigest: expected.expectedFileDigest,
            value: {
              artifactId: expected.expectedArtifactId,
              sourceRunId: expected.expectedSourceRunId,
            },
          };
    },
  };
  const extra = {
    inputArtifactRefs: [input],
    childArtifactResolver: resolver,
    artifactResolver: resolver,
  };
  const store = newStore();
  const blocked = await stream.run(base, store, extra);
  assert.equal(blocked.reason, "invalid-upstream-handoff");
  assert.equal(stream.row().state, "failed");
  await stream.run(base, store, extra);
  assert.equal(stream.row().state, "failed");
  missing = false;
  const resumed = await stream.run(base, store, extra);
  assert.equal(resumed.outcome.status, "REQUIRES_REVIEW", resumed.reason);
  assert.equal(base.calls, 1);
  assert.equal(stream.row().state, "completed");
});

test("B-22: a node resumed on its retry child keeps one worker row", async () => {
  const runId = "run-g1-b22-retry";
  const stream = workerStream(runId);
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
  const store = newStore();
  const granted = approvalsFor(runId);
  await stream.run(host, store, {
    approvals: async (context) => (context.attempt ? undefined : granted(context)),
  });
  assert.equal(stream.row().state, "failed");
  await stream.run(host, store);
  assert.equal(stream.row().state, "completed");
});

test("B-22: every worker lifecycle event carries the attempt", async () => {
  const stream = workerStream("run-g1-b22-attempt");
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
  await stream.run(host, newStore());
  const lifecycle = stream.events().filter((event) => /^(task|worker)\./.test(event.eventType));
  assert.deepEqual(
    lifecycle.map((event) => [event.eventType, event.attempt]),
    [
      ["task.created", 1],
      ["worker.started", 1],
      ["worker.completed", 2],
      ["task.completed", 2],
    ],
  );
});

const workerEvent = (eventType, index) => ({
  schema: TELEMETRY_EVENT_SCHEMA_ID_V2,
  eventId: `event-${index}`,
  workerId: "worker-1",
  eventType,
});

test("B-22: a late tool or invocation event changes nothing on a terminal row", () => {
  const finished = foldWorkerState([workerEvent("worker.completed", 0)]).workers[0];
  const late = foldWorkerState(
    ["worker.completed", "tool.failed", "invocation.completed"].map(workerEvent),
  ).workers[0];
  assert.deepEqual(late, finished);
});

test("A-06: a crash reaches an emitter that has no default config digest", async () => {
  const runId = "run-g1-a06";
  const transport = createMemoryTransport();
  const result = await orchestrate({
    ...options(runId, hostFixture({ ideaSlug: "exp" }), newStore()),
    approach: { bad: true },
    telemetryEmitter: createTelemetryEmitter({ runId, transport }),
  });
  assert.equal(result.reason, "unhandled-exception");
  const terminal = transport.list().filter((event) => event.eventType === "terminal");
  assert.equal(terminal.length, 1);
  assert.ok(terminal[0].payload.crash.length > 0);
});

const handlers = createExecutorHandlers({});
const descriptors = createExecutorDescriptors({ handlers });
const registry = await createSkillExecutorRegistry({ descriptors });
const scanBinding = descriptors.find((item) => item.skill === "csm-scan");

// The executor adapter behind a seam that the run loop sees as trusted, so the
// adapter's own refusals are the ones under test.
function throughAdapter(store, adapterOptions, seen) {
  const inner = createInProcessExecutorAdapter({
    registry,
    capabilities,
    cursorStore: store,
    ...adapterOptions,
  });
  return {
    signals: { capabilities: ["csm-scan"], inputs: ["repository"] },
    executorRegistry: registry,
    executorBindings: { "csm-scan": scanBinding },
    executorAdapter: {
      effectiveIsolation: async () => ({ isolation: "trusted-in-process" }),
      async invoke(...args) {
        const response = await inner.invoke(...args);
        seen.push(response);
        return response;
      },
    },
  };
}

async function refusedThenResumed(runId, adapterOptions, extra = {}) {
  const store = newStore();
  const host = hostFixture({ ideaSlug: "exp" });
  const seen = [];
  const first = await orchestrate(
    options(runId, host, store, { ...throughAdapter(store, adapterOptions, seen), ...extra }),
  );
  const resumed = await orchestrate(
    options(runId, host, store, {
      signals: { capabilities: ["csm-scan"], inputs: ["repository"] },
    }),
  );
  return { first, resumed, host, seen };
}

const bound = { bindings: { "csm-scan": scanBinding } };
const sandboxed = (runtime) => ({
  ...bound,
  isolationReporters: { "csm-scan": () => "verified-sandbox" },
  ...(runtime ? { sandboxRuntime: runtime } : {}),
});

for (const [name, adapterOptions, extra, code] of [
  ["missing approval", bound, { approvals: async () => undefined }, "missing-approval"],
  [
    "missing approval on the sandbox route",
    sandboxed({
      async invoke() {
        throw new Error("the sandbox must not start without approval");
      },
    }),
    { approvals: async () => undefined },
    "missing-approval",
  ],
  ["unbound handler", { bindings: {} }, {}, "stale-handler"],
  ["isolation gate refusal", sandboxed(null), {}, "isolation-unavailable"],
])
  test(`A-12: an adapter refusal for ${name} is dispatched once on resume`, async () => {
    const runId = `run-g1-a12-${name.replaceAll(" ", "-")}`;
    const { first, resumed, host } = await refusedThenResumed(runId, adapterOptions, extra);
    assert.equal(first.reason, code);
    assert.equal(resumed.outcome.status, "REQUIRES_REVIEW", resumed.reason);
    assert.equal(host.calls, 1);
  });

test("A-12: a failure after the sandbox started stays ambiguous", async () => {
  let started = 0;
  const { first, resumed, host } = await refusedThenResumed(
    "run-g1-a12-started",
    sandboxed({
      async invoke() {
        started += 1;
        throw new Error("worker died");
      },
    }),
  );
  assert.equal(started, 1);
  assert.equal(first.reason, "isolation-unavailable");
  assert.equal(resumed.outcome.status, "BLOCKED");
  assert.match(resumed.reason, /^(ambiguous-side-effecting-checkpoint|reconciliation-required)$/);
  assert.equal(host.calls, 0);
});

test("A-12: a node refused for a held worker lease is dispatched once on resume", async () => {
  const runId = "run-g1-a12-lease";
  const store = newStore();
  const host = hostFixture({ ideaSlug: "exp" });
  const lease = await store.claimWorker({
    workerId: `worker-run-${runId}-phase-exp-p1-node-p1-csm-build-0`,
    runId,
    taskId: "task-held",
    attempt: 0,
    leaseMs: 60_000,
  });
  const first = await orchestrate(options(runId, host, store));
  assert.equal(first.reason, "worker-lease-held");
  await store.releaseWorker({ workerId: lease.workerId, leaseToken: lease.leaseToken });
  const resumed = await orchestrate(options(runId, host, store));
  assert.equal(resumed.outcome.status, "REQUIRES_REVIEW", resumed.reason);
  assert.equal(host.calls, 1);
});

// The manifest schema requires an isolation tier, so this is the only weak pair
// a capability can declare.
test("J-06: host dispatch with required attestation is refused without an opt-out", async () => {
  const runId = "run-g1-j06";
  const caps = structuredClone(capabilities);
  const build = caps.skills.find((item) => item.skill === "csm-build");
  build.execution = {
    ...build.execution,
    isolation: "trusted-in-process",
    attestation: "required",
  };
  caps.contentDigest = digest(caps.skills);
  const host = hostFixture({ ideaSlug: "exp" });
  const refused = await orchestrate(options(runId, host, newStore(), { capabilities: caps }));
  assert.equal(refused.reason, "isolation-unavailable");
  assert.equal(host.calls, 0);

  const optOut = {
    status: "approved",
    approvalId: "approval-opt-out",
    scope: ["isolation-opt-out"],
    binding: { runId, skill: "csm-build" },
  };
  const optedOut = await orchestrate(
    options(runId, host, newStore(), { capabilities: caps, hostIsolationOptOut: optOut }),
  );
  assert.equal(optedOut.outcome.status, "REQUIRES_REVIEW", optedOut.reason);
  assert.equal(host.calls, 1);
});

for (const [name, scope] of [
  ["a null entry", { scope: [null] }],
  ["a null scope", { scope: null }],
  ["no scope", {}],
  ["an undefined entry", { scope: [undefined] }],
  ["only the weak tier", { scope: ["trusted-in-process"] }],
]) {
  test(`J-06: an opt-out with ${name} does not waive required attestation`, async () => {
    const runId = "run-g1-j06-scope";
    const caps = structuredClone(capabilities);
    const build = caps.skills.find((item) => item.skill === "csm-build");
    build.execution = { ...build.execution, attestation: "required" };
    caps.contentDigest = digest(caps.skills);
    const host = hostFixture({ ideaSlug: "exp" });
    const hostIsolationOptOut = {
      status: "approved",
      approvalId: "approval-opt-out",
      ...scope,
      binding: { runId, skill: "csm-build" },
    };
    const result = await orchestrate(
      options(runId, host, newStore(), { capabilities: caps, hostIsolationOptOut }),
    );
    assert.equal(result.reason, "isolation-unavailable");
    assert.equal(host.calls, 0);
  });
}

test("X-A-2: a node that succeeds on resume does not stay blocked", async () => {
  for (const [runId, extra] of [
    ["run-g1-xa2-approval", { approvals: async () => undefined }],
    ["run-g1-xa2-steps", { maxSteps: 0 }],
  ]) {
    const host = hostFixture({ ideaSlug: "exp" });
    const store = newStore();
    await orchestrate(options(runId, host, store, extra));
    const resumed = await orchestrate(options(runId, host, store));
    assert.deepEqual(itemStates(resumed), ["verified"], runId);
    assert.equal(resumed.progress.items[0].blocker, null);
  }
});

test("X-A-2: the reopened item ends as the resumed receipt implies", async () => {
  const runId = "run-g1-xa2-implied";
  const host = switchableHost();
  const store = newStore();
  host.missing = true;
  await orchestrate(options(runId, host, store, { approvals: async () => undefined }));
  const dispatched = await orchestrate(options(runId, host, store));
  assert.equal(dispatched.outcome.status, "INCOMPLETE");
  assert.deepEqual(itemStates(dispatched), ["incomplete"]);
  host.missing = false;
  const accepted = await orchestrate(options(runId, host, store));
  assert.equal(accepted.outcome.status, "REQUIRES_REVIEW");
  assert.deepEqual(itemStates(accepted), ["verified"]);
  assert.equal(host.calls, 1);
});

test("X-A-2: a verified progress item never reopens", () => {
  const item = itemForNode({
    runId: "run-g1-xa2-unit",
    graphRevision: 1,
    phase: { phaseId: "phase-exp-p1" },
    node: { nodeId: "node-p1-csm-build", skill: "csm-build" },
  });
  const document = createProgressDocument({
    runId: "run-g1-xa2-unit",
    items: [{ ...item, state: "verified", verifiedFraction: 1 }],
  });
  assert.throws(
    () => updateProgress(document, item.itemId, { state: "active" }, { reopen: true }),
    /terminal progress state/,
  );
});

test("X-A-1: a live 'missing' answer on resume ends INCOMPLETE", async () => {
  const runId = "run-g1-xa1";
  const host = switchableHost();
  const store = newStore();
  const first = await orchestrate(options(runId, host, store));
  assert.equal(first.outcome.status, "REQUIRES_REVIEW");
  host.missing = true;
  const resumed = await orchestrate(options(runId, host, store));
  assert.equal(resumed.outcome.status, "INCOMPLETE");
  assert.equal(resumed.reason, "missing");
});

test("X-A-1: a resolver that declares itself process-local falls back on resume", async () => {
  const runId = "run-g1-xa1-local";
  const host = switchableHost();
  host.artifactResolver.processLocal = true;
  const store = newStore();
  await orchestrate(options(runId, host, store));
  host.missing = true;
  const resumed = await orchestrate(options(runId, host, store));
  assert.equal(resumed.outcome.status, "REQUIRES_REVIEW", resumed.reason);
});

test("FU-002: a node refused by the orchestrator's isolation gate is dispatched once on resume", async () => {
  const runId = "run-g1-fu002";
  const caps = structuredClone(capabilities);
  const build = caps.skills.find((item) => item.skill === "csm-build");
  build.execution = { ...build.execution, attestation: "required" };
  caps.contentDigest = digest(caps.skills);
  const host = hostFixture({ ideaSlug: "exp" });
  const store = newStore();

  const first = await orchestrate(options(runId, host, store, { capabilities: caps }));
  assert.equal(first.reason, "isolation-unavailable");
  assert.equal(host.calls, 0);

  const resumed = await orchestrate(options(runId, host, store));
  assert.equal(resumed.outcome.status, "REQUIRES_REVIEW", resumed.reason);
  assert.equal(host.calls, 1);
});

test("FU-004: a node that failed before its first cursor reads completed after a killed run", async () => {
  const stream = workerStream("run-g1-fu004");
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
  let missing = true;
  const resolver = {
    async resolve(path, expected) {
      if (path !== input.path) return base.artifactResolver.resolve(path, expected);
      return missing
        ? { status: "missing", code: "missing" }
        : {
            status: "resolved",
            owner: expected.expectedOwner,
            fileDigest: expected.expectedFileDigest,
            value: {
              artifactId: expected.expectedArtifactId,
              sourceRunId: expected.expectedSourceRunId,
            },
          };
    },
  };
  const extra = {
    inputArtifactRefs: [input],
    childArtifactResolver: resolver,
    artifactResolver: resolver,
  };
  const store = newStore();
  // A process killed before its receipt leaves no terminal record behind.
  const saveTerminalReceipt = store.saveTerminalReceipt;
  store.saveTerminalReceipt = async () => true;
  const blocked = await stream.run(base, store, extra);
  assert.equal(blocked.reason, "invalid-upstream-handoff");
  assert.equal(stream.row().state, "failed");
  store.saveTerminalReceipt = saveTerminalReceipt;
  missing = false;
  const resumed = await stream.run(base, store, extra);
  assert.equal(resumed.outcome.status, "REQUIRES_REVIEW", resumed.reason);
  assert.equal(base.calls, 1);
  assert.equal(stream.row().state, "completed");
});

for (const [name, times] of [
  ["a date-only expiresAt", { expiresAt: "2099-09-01" }],
  ["a date-only approvedAt", { approvedAt: "2026-09-01" }],
  ["a Date object", { expiresAt: new Date("2099-09-01T00:00:00.000Z") }],
  ["a day the month does not have", { expiresAt: "2099-02-30T00:00:00.000Z" }],
]) {
  test(`X3-G202-2: an approval with ${name} ends BLOCKED instead of throwing`, async () => {
    const runId = "run-g1-x3";
    const granted = approvalsFor(runId);
    const host = hostFixture({ ideaSlug: "exp" });
    const result = await orchestrate(
      options(runId, host, newStore(), {
        approvals: async (context) => ({ ...(await granted(context)), ...times }),
      }),
    );
    assert.equal(result.outcome.status, "BLOCKED");
    assert.equal(result.reason, "invalid-invocation");
    assert.equal(host.calls, 0);
  });
}

// Forms that both the invocation check and the receipt schema accept.
for (const [name, times] of [
  ["a colon-less offset", { expiresAt: "2099-09-01T00:00:00+0100" }],
  ["a space separator", { approvedAt: "2026-09-01 00:00:00Z", expiresAt: "2099-09-01 00:00:00Z" }],
  // Date.parse cannot read it, and the invocation check does not parse approvedAt.
  ["an hour-only approvedAt offset", { approvedAt: "2026-09-01T00:00:00+01" }],
]) {
  test(`X3-G202-2: a dispatched approval with ${name} is recorded in the receipt`, async () => {
    const runId = "run-g1-x3-recorded";
    const granted = approvalsFor(runId);
    const host = hostFixture({ ideaSlug: "exp" });
    let approval;
    const result = await orchestrate(
      options(runId, host, newStore(), {
        approvals: async (context) => (approval = { ...(await granted(context)), ...times }),
      }),
    );
    assert.equal(result.outcome.status, "REQUIRES_REVIEW", result.reason);
    assert.equal(host.calls, 1);
    const { approvalId, approvedAt, expiresAt } = result.receipt.approval;
    assert.deepEqual(
      { approvalId, approvedAt, expiresAt },
      {
        approvalId: approval.approvalId,
        approvedAt: approval.approvedAt,
        expiresAt: approval.expiresAt,
      },
    );
  });
}

test("CO-18: a sandbox runtime's failure message is redacted", async () => {
  const credential = ["gh", "p_", "x".repeat(36)].join("");
  const store = newStore();
  const result = await orchestrate(
    options("run-g1-co18-sandbox", hostFixture({ ideaSlug: "exp" }), store, {
      signals: { capabilities: ["csm-scan"], inputs: ["repository"] },
      executorRegistry: registry,
      executorBindings: { "csm-scan": scanBinding },
      executorAdapter: {
        effectiveIsolation: async () => ({ isolation: "verified-sandbox" }),
        async invoke() {
          throw new Error("the sandbox runtime runs this node");
        },
      },
      verifiedSandboxRuntime: {
        async invoke() {
          throw new Error(`worker said ${credential}`);
        },
      },
    }),
  );
  assert.equal(result.reason, "isolation-unavailable");
  assert.match(result.supersession.failure.failure.message, /verified-sandbox runtime failed/);
  assert.equal(JSON.stringify(result).includes(credential.slice(0, 8)), false);
});

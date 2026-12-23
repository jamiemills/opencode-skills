"use strict";

// B-17: the default sandbox executor can succeed through orchestrate() when the
// host publishes the worker's output (`publishOutput`). Without a publisher the
// sandbox produces no artifacts and the run stays unaccepted.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { digest, loadSchemaRegistry } from "../lib/schema-runtime/index.mjs";
import { createArtifactResolver } from "../lib/artifact-resolver/index.mjs";
import { orchestrate } from "../csm-orchestrate/lib/index.mjs";
import { loadCapabilities } from "../csm-orchestrate/lib/capabilities.mjs";
import {
  createExecutorDescriptors,
  createExecutorHandlers,
} from "../csm-orchestrate/lib/skill-executor-handlers.mjs";
import { createHostInvocationAdapter } from "../csm-orchestrate/lib/invocation.mjs";
import { createSkillExecutorRegistry } from "../csm-orchestrate/lib/skill-executor-registry.mjs";
import { createInProcessExecutorAdapter } from "../csm-orchestrate/lib/skill-executor-adapter.mjs";
import { createSandboxOutputPublisher } from "../csm-orchestrate/lib/sandbox-output-publisher.mjs";
import { createSqliteStore } from "../lib/orchestration-store/index.mjs";

const NOW = () => new Date("2026-09-13T00:00:00Z");

function cursorStore(consumed = []) {
  const attempts = new Map();
  return {
    async recordIdempotency() {},
    async consumeApproval(approvalId) {
      if (consumed.includes(approvalId)) throw new Error("approval already consumed");
      consumed.push(approvalId);
    },
    async loadChildAttemptByKey(key) {
      return [...attempts.values()].find((item) => item.logicalKey === key) ?? null;
    },
    async beginChildAttempt(record) {
      const saved = { ...record, state: "dispatched", response: null };
      attempts.set(record.attemptId, saved);
      return saved;
    },
    async saveChildAttemptResult(attemptId, response, state = "terminal") {
      return Object.assign(attempts.get(attemptId), { response, state });
    },
    async saveCursor() {},
    async loadCursor() {
      return null;
    },
  };
}

// The explicit grant for one node. csm-autoresearch is not auto-approvable.
const grant = async ({ phase, node, childRunId }) => ({
  schema: "csm-orchestrate-approval/2",
  approvalId: `approval-${childRunId}`,
  binding: {
    parentRunId: phase.runId,
    childRunId,
    phaseId: phase.phaseId,
    edgeId: `edge-${node.nodeId}`,
  },
  scope: node.approvalScope.length ? [...node.approvalScope] : ["read"],
  approvedDigest: node.capabilityDigest,
  approvedAt: "2026-09-13T00:00:00.000Z",
  expiresAt: "2026-09-14T00:00:00.000Z",
  status: "approved",
});

const hostAdapter = { execute: async () => assert.fail("must not run in process") };

async function runSandboxed(
  t,
  skill,
  {
    sandbox = {},
    extra = () => ({}),
    output,
    approve = (policy) => policy,
    store,
    starts = [],
  } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "rr-sandbox-orch-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const capabilities = await loadCapabilities();
  const schemaRegistry = await loadSchemaRegistry();
  const runId = "run-rr-sandbox-orchestrate";
  // csm-autoresearch only has a descriptor when its host adapter is bound.
  const descriptor = createExecutorDescriptors({
    handlers: createExecutorHandlers({ csmAutoresearchAdapter: hostAdapter }),
    csmAutoresearchAdapter: hostAdapter,
  }).find((item) => item.skill === skill);
  const binding = { ...descriptor, handler: async () => assert.fail("must not run in process") };
  const executorRegistry = await createSkillExecutorRegistry({ descriptors: [binding] });
  const events = [];
  const provider = {
    start: async () => {
      starts.push(skill);
      return { id: "cid-rr", egress: null };
    },
    session: async ({ onResponse }) => {
      await onResponse({ type: "done", output: output ?? { ok: true } });
      return { exitCode: 0 };
    },
    stop: async () => {},
  };
  const result = await orchestrate({
    ...extra({ root, runId }),
    approach: {
      schema: "csm-approach/1",
      schemaRevision: 1,
      status: "agreed",
      runId,
      ideaSlug: "rr-sandbox",
      signals: { capabilities: [skill], inputs: ["repository", "run contract"] },
      phases: [
        {
          phaseId: "P1",
          title: "Work",
          goal: "run in a verified sandbox",
          deliverables: ["result"],
          scope: ["repository"],
          outOfScope: ["production"],
          constraints: [],
          acceptanceHints: ["done"],
          context: [],
          dependencies: [],
        },
      ],
    },
    runId,
    capabilities,
    signals: { capabilities: [skill], inputs: ["repository", "run contract"] },
    approvals: approve(grant),
    now: NOW,
    cursorStore: store ?? cursorStore(),
    schemaRegistry,
    artifactResolver: createArtifactResolver({ root, schemaRegistry }),
    executorAdapter: {
      effectiveIsolation: async () => ({
        isolation: "verified-sandbox",
        required: "verified-sandbox",
      }),
      invoke: async () => {
        throw new Error("must not run in process");
      },
    },
    verifiedSandboxRuntime: {
      enabled: true,
      provider,
      workerSource: "export {};\n",
      ...(typeof sandbox === "function" ? sandbox({ root }) : sandbox),
    },
    executorRegistry,
    executorBindings: { [skill]: binding },
    telemetryEmitter: { emit: (event) => events.push(event.eventType), flush: async () => {} },
    maxAttempts: 1,
  });
  return { result, events };
}

// The host writes the artifact; the worker only supplies data.
const publishLedger =
  ({ root }) =>
  async ({ request, output }) => {
    const artifact = {
      artifactId: "art-rr-sandbox-ledger",
      kind: "artifact",
      owner: request.skill,
      runId: request.childRunId,
      digest: digest(output),
      createdAt: "2026-09-13T00:00:00Z",
      revision: 1,
    };
    const body = {
      schema: "csm-artifact/1",
      artifact,
      contentType: "application/json",
      location: "ledger.json",
      lifecycleStatus: "active",
      sourceArtifactIds: [artifact.artifactId],
      sourceRunId: request.childRunId,
      sourceDigest: digest(output),
    };
    body.payloadDigest = digest(body);
    body.descriptorDigest = digest(body);
    const record = JSON.stringify(body);
    await writeFile(join(root, "ledger.json"), record);
    return {
      outputArtifactRefs: [
        {
          name: "ledger",
          kind: "artifact",
          schema: "csm-artifact/1",
          schemaRevision: 1,
          evidenceId: "ev-rr-sandbox",
          artifactId: artifact.artifactId,
          owner: request.skill,
          sourceOwner: request.skill,
          sourceRunId: request.childRunId,
          sourceDigest: digest(output),
          sourceArtifactId: artifact.artifactId,
          path: "ledger.json",
          resolution: "host-published",
          digest: `sha256:${createHash("sha256").update(record).digest("hex")}`,
        },
      ],
    };
  };

const passGate = async () => [{ status: "pass", evidenceRefs: ["ev-rr-sandbox"] }];

async function invokeReview(request, evidenceId = "ev-rr-sandbox") {
  const owner = "csm-test-host";
  const reviewerChildRunId = "run-review-rr-sandbox";
  const ref = (artifactId, schema, hex) => ({
    artifactId,
    runId: reviewerChildRunId,
    digest: `sha256:${hex.repeat(64)}`,
    owner,
    schema,
    path: `${artifactId}.json`,
    resolution: "fixture",
  });
  const artifact = ref("art-review", "csm-orchestrate-adversarial-review/2", "d");
  const receipt = ref("art-review-receipt", "csm-review-receipt/1", "c");
  const review = {
    schema: "csm-orchestrate-adversarial-review/2",
    reviewId: "review-rr-sandbox",
    runId: request.parentRunId,
    phaseId: request.phaseId,
    status: "ACCEPTED",
    independent: true,
    provenance: {
      mode: "host-backed",
      reviewer: owner,
      owner,
      reviewerChildRunId,
      receipt,
      artifact,
      approval: {
        approvalId: "approval-review-rr-sandbox",
        parentRunId: "run-rr-sandbox-orchestrate",
        reviewerChildRunId,
        phaseId: request.phaseId,
        edgeId: request.edgeId,
        approvedDigest: artifact.digest,
      },
    },
    requirementCoverage: (request.phaseResults ?? []).flatMap(({ phase }) =>
      phase.requirementIds.map((requirementId) => ({
        requirementId,
        evidenceRefs: [evidenceId],
      })),
    ),
    evidenceEntailment: "supported",
    technical: [{ status: "pass" }],
    functional: [{ status: "pass" }],
    findings: [],
  };
  return { review, reviewReceipt: receipt, reviewArtifact: artifact };
}

test("B-17: the default sandbox run is accepted once the host publishes its output", async (t) => {
  const { result, events } = await runSandboxed(t, "csm-autoresearch", {
    output: { title: "Fixture" },
    sandbox: ({ root }) => ({ publishOutput: publishLedger({ root }) }),
    extra: ({ root }) => ({
      technicalGate: passGate,
      functionalGate: passGate,
      reviewArtifactRoot: root,
      // The independent review goes through the real persisting host adapter.
      producerExecutorId: "rr-sandbox-producer",
      finalReviewExecutor: createHostInvocationAdapter({ host: { invokeReview } }),
    }),
  });
  assert.equal(result.outcome?.accepted, true, `${result.reason} ${events.join(",")}`);
});

test("B-17: the shipped publisher makes the sandbox run accepted", async (t) => {
  // The gates and the review name the evidence the publisher returned.
  let evidenceId = null;
  let artifactRoot = null;
  let published = null;
  const gate = async () => [{ status: "pass", evidenceRefs: [evidenceId] }];
  const { result, events } = await runSandboxed(t, "csm-autoresearch", {
    output: { title: "Fixture" },
    sandbox: ({ root }) => {
      artifactRoot = root;
      const publish = createSandboxOutputPublisher({ artifactRoot: root });
      return {
        publishOutput: async (input) => {
          published = await publish(input);
          evidenceId = published.outputArtifactRefs[0].evidenceId;
          return published;
        },
      };
    },
    extra: ({ root }) => ({
      technicalGate: gate,
      functionalGate: gate,
      reviewArtifactRoot: root,
      producerExecutorId: "rr-sandbox-producer",
      finalReviewExecutor: createHostInvocationAdapter({
        host: { invokeReview: (request) => invokeReview(request, evidenceId) },
      }),
    }),
  });
  assert.equal(result.outcome?.accepted, true, `${result.reason} ${events.join(",")}`);
  const [ref] = published.outputArtifactRefs;
  const bytes = await readFile(join(artifactRoot, ref.path));
  assert.equal(ref.digest, `sha256:${createHash("sha256").update(bytes).digest("hex")}`);
  const record = JSON.parse(bytes);
  assert.equal(record.schema, "csm-artifact/1");
  const data = await readFile(join(artifactRoot, `sandbox-output-${ref.sourceRunId}.json`));
  assert.deepEqual(JSON.parse(data), { title: "Fixture" });
  assert.equal(record.sourceDigest, `sha256:${createHash("sha256").update(data).digest("hex")}`);
});

const publication = (output, childRunId = "run-rr-publisher") => ({
  request: { childRunId, skill: "csm-scan" },
  output,
});

async function artifactRootFor(t) {
  const root = await mkdtemp(join(tmpdir(), "rr-sandbox-publish-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("B-17: a second publish for a child run overwrites nothing", async (t) => {
  const artifactRoot = await artifactRootFor(t);
  const publish = createSandboxOutputPublisher({ artifactRoot });
  await publish(publication({ n: 1 }));
  const contents = async () =>
    Promise.all(
      (await readdir(artifactRoot))
        .toSorted()
        .map(async (name) => [name, await readFile(join(artifactRoot, name), "utf8")]),
    );
  const before = await contents();
  assert.equal(before.length, 2);
  await assert.rejects(publish(publication({ n: 2 })), { code: "EEXIST" });
  assert.deepEqual(await contents(), before);
});

test("B-17: the publisher writes nothing for input it cannot publish", async (t) => {
  const artifactRoot = await artifactRootFor(t);
  const publish = createSandboxOutputPublisher({ artifactRoot });
  await assert.rejects(publish(publication({}, "run-../../escape")), /childRunId/);
  await assert.rejects(publish(publication(null)), /no output/);
  await assert.rejects(publish({ ...publication({}), signal: AbortSignal.abort() }), /abort/i);
  assert.deepEqual(await readdir(artifactRoot), []);
  assert.throws(() => createSandboxOutputPublisher({ artifactRoot: "relative" }), /absolute/);
  assert.throws(() => createSandboxOutputPublisher(), /absolute/);
  assert.throws(() => createSandboxOutputPublisher({ artifactRoot, outputName: "" }), /outputName/);
  const named = createSandboxOutputPublisher({ artifactRoot, outputName: "report" });
  const { outputArtifactRefs } = await named(publication({}));
  assert.equal(outputArtifactRefs[0].name, "report");
});

test("B-17: the publisher leaves no output behind when the descriptor cannot be written", async (t) => {
  const artifactRoot = await artifactRootFor(t);
  await writeFile(join(artifactRoot, "sandbox-artifact-run-rr-publisher.json"), "kept");
  const publish = createSandboxOutputPublisher({ artifactRoot });
  await assert.rejects(publish(publication({ n: 1 })), { code: "EEXIST" });
  assert.deepEqual(await readdir(artifactRoot), ["sandbox-artifact-run-rr-publisher.json"]);
});

test("B-17: a failing host publisher fails the run with a typed code", async (t) => {
  const { result } = await runSandboxed(t, "csm-autoresearch", {
    sandbox: {
      publishOutput: async () => {
        throw new Error("disk full");
      },
    },
  });
  assert.equal(result.outcome.accepted, false);
  assert.equal(result.reason, "sandbox-publication-failed");
});

// Characterisation: the default sandbox produces no artifacts of its own.
test("B-17: without a host publisher the sandbox run is not accepted", async (t) => {
  const { result, events } = await runSandboxed(t, "csm-scan");
  assert.equal(result.outcome.accepted, false);
  // Not child-identity-mismatch: the run reaches artifact reconciliation.
  assert.equal(result.reason, "no-artifacts", events.join(","));
  // The run says why, to API callers as well as to the driver.
  assert.match(
    JSON.stringify(result),
    /publishOutput\(\{ request, output, signal \}\).*\.mjs config.*\.json config cannot supply it/,
  );
});

const altered = (change) => (policy) => async (node) => {
  const approval = await policy(node);
  return { ...approval, ...change(approval) };
};
const REFUSALS = [
  ["no answer from the approvals callback", () => async () => undefined, "missing-approval"],
  [
    "an expired approval",
    altered(() => ({ expiresAt: "2000-01-01T00:00:00Z" })),
    "approval-expired",
  ],
  ["an unparseable expiry", altered(() => ({ expiresAt: "never" })), "approval-expired"],
  ["a rejected approval", altered(() => ({ status: "rejected" })), "approval-not-approved"],
  ["a revoked approval", altered(() => ({ status: "revoked" })), "approval-revoked"],
  ["a consumed status", altered(() => ({ status: "consumed" })), "approval-consumed"],
  ["an approval with no id", altered(() => ({ approvalId: undefined })), "approval-invalid"],
  [
    "an approval with no approval time",
    altered(() => ({ approvedAt: undefined })),
    "approval-invalid",
  ],
  [
    "another skill digest",
    altered(() => ({ approvedDigest: `sha256:${"0".repeat(64)}` })),
    "approval-digest-mismatch",
  ],
  [
    "another run's binding",
    altered((a) => ({ binding: { ...a.binding, parentRunId: "run-other-x" } })),
    "approval-binding-mismatch",
  ],
  ["a narrower scope", altered(() => ({ scope: [] })), "approval-scope-mismatch"],
];

for (const [name, approve, code] of REFUSALS)
  test(`X-A-1: the sandbox does not start on ${name}`, async (t) => {
    const starts = [];
    const consumed = [];
    const { result } = await runSandboxed(t, "csm-scan", {
      approve,
      starts,
      store: cursorStore(consumed),
    });
    assert.deepEqual(starts, []);
    assert.deepEqual(consumed, []);
    assert.equal(result.outcome.status, "BLOCKED");
    assert.equal(result.reason, code);
  });

test("X-A-1: a valid approval starts the sandbox once and cannot be used again", async (t) => {
  const starts = [];
  const consumed = [];
  const run = () => runSandboxed(t, "csm-scan", { starts, store: cursorStore(consumed) });

  await run();
  assert.equal(starts.length, 1);
  assert.equal(consumed.length, 1);
  const { result } = await run();
  assert.equal(starts.length, 1);
  assert.equal(result.outcome.status, "BLOCKED");
  assert.equal(result.reason, "approval-consumed");
});

test("X-A-1: a sandbox node refused for its approval is dispatched on resume", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "rr-sandbox-resume-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = createSqliteStore({ mode: "wal", databasePath: join(directory, "store.db") });
  const starts = [];

  const first = await runSandboxed(t, "csm-scan", {
    starts,
    store,
    approve: altered(() => ({ status: "rejected" })),
  });
  assert.equal(first.result.reason, "approval-not-approved");
  await runSandboxed(t, "csm-scan", { starts, store });
  assert.equal(starts.length, 1);
});

test("X-A-1: the executor adapter's sandbox route checks and consumes the approval", async () => {
  const capabilities = await loadCapabilities();
  const descriptor = createExecutorDescriptors({
    handlers: createExecutorHandlers({ csmAutoresearchAdapter: hostAdapter }),
    csmAutoresearchAdapter: hostAdapter,
  }).find((item) => item.skill === "csm-scan");
  let started = 0;
  const consumed = [];
  const adapter = createInProcessExecutorAdapter({
    registry: await createSkillExecutorRegistry({ descriptors: [descriptor] }),
    bindings: { "csm-scan": descriptor },
    capabilities,
    cursorStore: cursorStore(consumed),
    now: NOW,
    isolationReporters: { "csm-scan": () => "verified-sandbox" },
    sandboxRuntime: {
      async invoke() {
        started += 1;
        return { status: "completed" };
      },
    },
  });
  const capability = capabilities.skills.find((item) => item.skill === "csm-scan");
  const request = (approval = {}) => ({
    parentRunId: "run-rr-adapter-parent",
    childRunId: "run-rr-adapter-child",
    phaseId: "phase-rr",
    edgeId: "edge-rr",
    skill: "csm-scan",
    skillDigest: capability.digest,
    permissions: ["read"],
    approval: {
      schema: "csm-orchestrate-approval/2",
      approvalId: "approval-rr-adapter",
      binding: {
        parentRunId: "run-rr-adapter-parent",
        childRunId: "run-rr-adapter-child",
        phaseId: "phase-rr",
        edgeId: "edge-rr",
      },
      scope: ["read"],
      approvedDigest: capability.digest,
      approvedAt: "2026-09-13T00:00:00Z",
      expiresAt: "2099-01-01T00:00:00Z",
      status: "approved",
      ...approval,
    },
    cancellation: { requested: false },
    retry: { attempt: 1, idempotencyKey: "rr-adapter" },
  });

  for (const [approval, code] of [
    [{ expiresAt: "2000-01-01T00:00:00Z" }, "approval-expired"],
    [{ status: "rejected" }, "approval-not-approved"],
    [{ scope: ["write"] }, "approval-scope-mismatch"],
  ]) {
    const refused = await adapter.invoke(request(approval));
    assert.equal(refused.failure?.code, code);
  }
  assert.equal(started, 0);
  assert.equal((await adapter.invoke(request())).status, "completed");
  assert.equal((await adapter.invoke(request())).failure.code, "approval-consumed");
  assert.equal(started, 1);
  assert.deepEqual(consumed, ["approval-rr-adapter"]);
});

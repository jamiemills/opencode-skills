"use strict";

// B-17: the default sandbox executor can succeed through orchestrate() when the
// host publishes the worker's output (`publishOutput`). Without a publisher the
// sandbox produces no artifacts and the run stays unaccepted.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { digest, loadSchemaRegistry } from "../lib/schema-runtime/index.mjs";
import { createArtifactResolver } from "../lib/artifact-resolver/index.mjs";
import { orchestrate } from "../csm-orchestrate/lib/index.mjs";
import { loadCapabilities } from "../csm-orchestrate/lib/capabilities.mjs";
import { createAutonomyPolicy } from "../csm-orchestrate/lib/autonomy.mjs";
import {
  createExecutorDescriptors,
  createExecutorHandlers,
} from "../csm-orchestrate/lib/skill-executor-handlers.mjs";
import { createHostInvocationAdapter } from "../csm-orchestrate/lib/invocation.mjs";
import { createSkillExecutorRegistry } from "../csm-orchestrate/lib/skill-executor-registry.mjs";

const NOW = () => new Date("2026-09-13T00:00:00Z");

function cursorStore() {
  const attempts = new Map();
  return {
    async recordIdempotency() {},
    async consumeApproval() {},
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

const hostAdapter = { execute: async () => assert.fail("must not run in process") };

async function runSandboxed(t, skill, { sandbox = {}, extra = () => ({}), output } = {}) {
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
    start: async () => ({ id: "cid-rr", egress: null }),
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
    approvals: createAutonomyPolicy(capabilities, { now: NOW }),
    now: NOW,
    cursorStore: cursorStore(),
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

async function invokeReview(request) {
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
        evidenceRefs: ["ev-rr-sandbox"],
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

"use strict";

// B-17: the default sandbox executor can succeed through orchestrate().
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadSchemaRegistry } from "../lib/schema-runtime/index.mjs";
import { createArtifactResolver } from "../lib/artifact-resolver/index.mjs";
import { orchestrate } from "../csm-orchestrate/lib/index.mjs";
import { loadCapabilities } from "../csm-orchestrate/lib/capabilities.mjs";
import { createAutonomyPolicy } from "../csm-orchestrate/lib/autonomy.mjs";
import { createExecutorDescriptors } from "../csm-orchestrate/lib/skill-executor-handlers.mjs";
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

test("B-17: orchestrate() accepts the default sandbox result as the child receipt", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "rr-sandbox-orch-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const capabilities = await loadCapabilities();
  const schemaRegistry = await loadSchemaRegistry();
  const runId = "run-rr-sandbox-orchestrate";
  const descriptor = createExecutorDescriptors().find((item) => item.skill === "csm-scan");
  const binding = { ...descriptor, handler: async () => assert.fail("must not run in process") };
  const executorRegistry = await createSkillExecutorRegistry({ descriptors: [binding] });
  const events = [];
  const provider = {
    start: async () => ({ id: "cid-rr", egress: null }),
    session: async ({ onResponse }) => {
      await onResponse({ type: "done", output: { ok: true } });
      return { exitCode: 0 };
    },
    stop: async () => {},
  };
  const result = await orchestrate({
    approach: {
      schema: "csm-approach/1",
      schemaRevision: 1,
      status: "agreed",
      runId,
      ideaSlug: "rr-sandbox",
      signals: { capabilities: ["csm-scan"], inputs: ["repository"] },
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
    signals: { capabilities: ["csm-scan"] },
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
    executorRegistry,
    executorBindings: { "csm-scan": binding },
    verifiedSandboxRuntime: { enabled: true, provider, workerSource: "export {};\n" },
    telemetryEmitter: { emit: (event) => events.push(event.eventType), flush: async () => {} },
    maxAttempts: 1,
  });
  // The child identity is accepted (no child-identity-mismatch), so the run
  // reaches artifact reconciliation. The sandbox worker publishes no artifacts,
  // hence that later verdict.
  assert.equal(result.reason, "no-artifacts", events.join(","));
});

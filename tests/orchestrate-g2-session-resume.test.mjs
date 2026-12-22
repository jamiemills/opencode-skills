"use strict";

// A run blocked with agent-session-required by the suite's default handler
// started nothing, so the same runId can be resumed.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { loadCapabilities } from "../csm-orchestrate/lib/capabilities.mjs";
import {
  createAllBuildHandoffs,
  createCsmBuildHandoff,
} from "../csm-orchestrate/lib/csm-build-handoff.mjs";
import { orchestrate } from "../csm-orchestrate/lib/index.mjs";
import { createInProcessExecutorAdapter } from "../csm-orchestrate/lib/skill-executor-adapter.mjs";
import {
  createExecutorDescriptors,
  createExecutorHandlers,
} from "../csm-orchestrate/lib/skill-executor-handlers.mjs";
import { createSkillExecutorRegistry } from "../csm-orchestrate/lib/skill-executor-registry.mjs";
import { createSqliteStore } from "../lib/orchestration-store/index.mjs";
import { approachFor, hostFixture } from "./helpers-final-review.mjs";

const capabilities = await loadCapabilities();
const directory = mkdtempSync(join(tmpdir(), "g2-session-"));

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

// Wired as scripts/run-orchestrator.mjs wires it.
async function runner(runId, approvals = approvalsFor(runId)) {
  const store = createSqliteStore({ mode: "wal", databasePath: join(directory, `${runId}.db`) });
  const host = hostFixture({ ideaSlug: "exp" });
  return async (handoffs = createAllBuildHandoffs()) => {
    const handlers = createExecutorHandlers({ csmBuildHandoffs: handoffs });
    const descriptors = createExecutorDescriptors({ handlers, csmBuildHandoffs: handoffs });
    const bindings = Object.fromEntries(descriptors.map((item) => [item.skill, item]));
    const registry = await createSkillExecutorRegistry({ descriptors });
    return orchestrate({
      approach: approachFor(runId, "exp"),
      runId,
      capabilities,
      signals: { capabilities: ["csm-build"], inputs: ["plan"] },
      approvals,
      cursorStore: store,
      retryBackoffMs: 0,
      artifactResolver: host.artifactResolver,
      childArtifactResolver: host.artifactResolver,
      schemaRegistry: { resolve() {}, validate: () => ({ valid: true, errors: [] }) },
      executorRegistry: registry,
      executorBindings: bindings,
      executorAdapter: createInProcessExecutorAdapter({
        registry,
        bindings,
        capabilities,
        cursorStore: store,
      }),
    });
  };
}

// A handler that can run a session; it ends as the test says.
const session = (status, code, calls) =>
  createCsmBuildHandoff({
    skill: "csm-build",
    execute: async (request) => {
      calls.push(request.childRunId);
      return { status, failure: { class: "policy", code, message: code } };
    },
  });

test("X-A-3: an agent-session-required run resumes under the same runId", async () => {
  const run = await runner("run-g2-session-resume");
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const blocked = await run();
    assert.equal(blocked.outcome.status, "BLOCKED");
    assert.equal(blocked.reason, "agent-session-required");
  }
  const calls = [];
  const real = await run([session("blocked", "session-blocked", calls)]);
  assert.equal(real.reason, "session-blocked");
  assert.equal(calls.length, 1);
  // It really ran, so it stays terminal.
  const again = await run([session("blocked", "session-blocked", calls)]);
  assert.equal(again.reason, "durable-terminal-child");
  assert.equal(calls.length, 1);
});

for (const [status, code] of [
  ["failed", "tests-failed"],
  ["blocked", "agent-session-required"],
])
  test(`X-A-3: a session that ran and ended ${status}/${code} stays terminal`, async () => {
    const calls = [];
    const run = await runner(`run-g2-session-${status}`);
    await run();
    assert.equal((await run([session(status, code, calls)])).reason, code);
    const ran = calls.length;
    assert.ok(ran > 0);
    const resumed = await run([session(status, code, calls)]);
    assert.equal(resumed.reason, "durable-terminal-child");
    assert.equal(calls.length, ran);
    // The default handler cannot reopen what another handler ran.
    assert.equal((await run()).reason, "durable-terminal-child");
  });

test("X-A-3: a missing approval is still reported before the missing session", async () => {
  const run = await runner("run-g2-session-approval", async () => undefined);
  assert.equal((await run()).reason, "missing-approval");
});

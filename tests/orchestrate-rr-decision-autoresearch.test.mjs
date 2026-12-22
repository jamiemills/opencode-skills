import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { loadCapabilities } from "../csm-orchestrate/lib/capabilities.mjs";
import { createCsmAutoresearchAdapter } from "../csm-orchestrate/lib/csm-autoresearch-adapter.mjs";
import { orchestrate } from "../csm-orchestrate/lib/index.mjs";
import { createInProcessExecutorAdapter } from "../csm-orchestrate/lib/skill-executor-adapter.mjs";
import {
  createExecutorDescriptors,
  createExecutorHandlers,
  executeSkill,
} from "../csm-orchestrate/lib/skill-executor-handlers.mjs";
import { createSkillExecutorRegistry } from "../csm-orchestrate/lib/skill-executor-registry.mjs";
import { sharedRunId } from "../csm-autoresearch/lib/artifacts/index.mjs";
import { hash } from "../csm-autoresearch/lib/ledger/index.mjs";
import { createSqliteStore } from "../lib/orchestration-store/index.mjs";
import { loadSchemaRegistry } from "../lib/schema-runtime/index.mjs";

const limits = { timeoutMs: 1000, maxOutputBytes: 10000, maxWorkspaceBytes: 10000 };

function contractFor(runId, hardGates = [{ id: "valid", kind: "valid" }]) {
  return {
    format: "csm-autoresearch-contract/1",
    runId,
    source: { mode: "registered", id: "fixture", sourceHash: hash("fixture") },
    metric: { name: "score", unit: "points", direction: "maximize", aggregation: "max" },
    mutation: { mode: "diff", allowedPaths: ["src/target.mjs"], maxChangedBytes: 1000 },
    budget: { maxTrials: 4, maxProposals: 4, timeoutMs: 1000 },
    policy: {
      format: "csm-autoresearch-policy/1",
      mode: "hill-climb",
      hardGates,
      population: { enabled: false, activateAfterStagnantTrials: 2, maxArchive: 2 },
      execution: {
        network: "disabled",
        credentials: "none",
        evaluatorAssets: "isolated",
        isolation: "trusted-in-process",
        limits,
      },
    },
  };
}

function providerWith(evaluate) {
  const requests = [];
  return {
    requests,
    mode: "registered",
    evaluatorHash: hash("evaluator"),
    environmentHash: hash("environment"),
    async evaluate(request) {
      requests.push(request);
      return {
        format: "csm-autoresearch-evaluator-response/1",
        requestId: request.requestId,
        runId: request.runId,
        status: "ok",
        valid: true,
        metrics: { score: 1 },
        diagnostics: [],
        provenance: {
          evaluatorHash: hash("evaluator"),
          environmentHash: hash("environment"),
          limits,
          redacted: true,
        },
        ...evaluate?.(request),
      };
    },
  };
}

const context = (native) => ({
  runId: sharedRunId(native),
  owner: "csm-autoresearch",
  attempt: 1,
});

const candidate = (id) => ({
  id,
  parentId: "baseline",
  sourceHash: hash(id),
  patchHash: hash(`patch-${id}`),
});

async function withRoot(run) {
  const root = await mkdtemp(join(tmpdir(), "rr-decision-ar-"));
  try {
    return await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const execute = (provider, native, input, contract = contractFor(native)) =>
  createCsmAutoresearchAdapter({ providers: { registered: provider } }).execute({
    context: context(native),
    input: { contract, ...input },
  });

test("L-07c artifacts under the default TMPDIR are accepted", async () => {
  await withRoot(async (artifactRoot) => {
    const result = await execute(providerWith(), "rr-tmpdir-run", { artifactRoot });
    assert.equal(result.status, "completed");
    assert.equal(result.artifacts.length, 3);
  });
});

test("L-07c a relative artifactRoot is accepted", async () => {
  await withRoot(async (root) => {
    const cwd = process.cwd();
    process.chdir(root);
    try {
      const result = await execute(providerWith(), "rr-relative-run", { artifactRoot: "store" });
      assert.equal(result.status, "completed");
      assert.equal(result.artifacts.length, 3);
    } finally {
      process.chdir(cwd);
    }
  });
});

const unavailable = () => ({
  status: "sandbox_unavailable",
  valid: false,
  metrics: {},
  diagnostics: ["nothing ran"],
});

test("I-03 a blocked report is not reported as completed or passing", async () => {
  await withRoot(async (artifactRoot) => {
    const result = await execute(providerWith(unavailable), "rr-blocked-run", {
      artifactRoot,
      candidates: [candidate("a")],
    });
    assert.equal(result.output.report.status, "blocked");
    assert.equal(result.status, "failed");
    assert.equal(result.receipt.status, "blocked");
    assert.equal(result.failure.code, "autoresearch-blocked");
    for (const gate of [...result.technical, ...result.functional]) {
      assert.equal(gate.status, "fail");
      assert.notEqual(gate.scenarioId, "docker-attestation");
    }
  });
});

test("I-03 a blocked run survives executor normalisation without becoming completed", async () => {
  await withRoot(async (artifactRoot) => {
    const adapter = createCsmAutoresearchAdapter({
      providers: { registered: providerWith(unavailable) },
    });
    const handlers = createExecutorHandlers({ csmAutoresearchAdapter: adapter });
    const descriptor = createExecutorDescriptors({
      handlers,
      csmAutoresearchAdapter: adapter,
    }).find((item) => item.skill === "csm-autoresearch");
    const native = "rr-blocked-executor-run";
    const result = await executeSkill(
      "csm-autoresearch",
      { context: context(native), input: { contract: contractFor(native), artifactRoot } },
      { handlers, descriptor },
    );
    assert.equal(result.status, "failed");
    assert.equal(result.failure.code, "autoresearch-blocked");
  });
});

// A blocked verdict (here a policy violation) must never be retried: the
// invocation adapter rewrites an "incomplete" child to a retryable class.
async function orchestrateBlocked(artifactRoot) {
  const runId = "run-rr-blocked-dispatch";
  const provider = providerWith(() => ({
    status: "policy_violation",
    valid: false,
    metrics: {},
    diagnostics: ["nothing ran"],
  }));
  const autoresearch = createCsmAutoresearchAdapter({ providers: { registered: provider } });
  const handlers = createExecutorHandlers({ csmAutoresearchAdapter: autoresearch });
  const descriptor = createExecutorDescriptors({
    handlers,
    csmAutoresearchAdapter: autoresearch,
  }).find((item) => item.skill === "csm-autoresearch");
  const registry = await createSkillExecutorRegistry({ descriptors: [descriptor] });
  const bindings = { "csm-autoresearch": descriptor };
  const capabilities = await loadCapabilities();
  const schemaRegistry = await loadSchemaRegistry();
  const store = createSqliteStore({ mode: "memory", now: () => new Date().toISOString() });
  const artifactResolver = { resolve: async () => ({ status: "unresolved" }) };
  const inProcess = createInProcessExecutorAdapter({
    registry,
    bindings,
    capabilities,
    cursorStore: store,
    schemaRegistry,
    artifactResolver,
    inputForRequest: async (request) => {
      const contract = contractFor(request.childRunId);
      contract.sharedRunId = request.childRunId;
      return { contract, artifactRoot, candidates: [] };
    },
  });
  const responses = [];
  await orchestrate({
    approach: {
      schema: "csm-approach/1",
      schemaRevision: 1,
      status: "agreed",
      runId,
      ideaSlug: "rr-blocked",
      phases: [
        {
          phaseId: "P1",
          title: "Evaluate",
          goal: "run autoresearch",
          deliverables: ["report"],
          scope: ["evaluation"],
          outOfScope: ["deployment"],
          constraints: ["offline"],
          acceptanceHints: ["report"],
          context: [],
          dependencies: [],
        },
      ],
    },
    runId,
    capabilities,
    signals: { capabilities: ["csm-autoresearch"], inputs: ["run contract"] },
    executorRegistry: registry,
    executorBindings: bindings,
    executorAdapter: {
      async invoke(request, options) {
        const response = await inProcess.invoke(request, options);
        responses.push(response);
        return response;
      },
    },
    cursorStore: store,
    schemaRegistry,
    childArtifactResolver: artifactResolver,
    artifactResolver,
    approvals: async ({ phase, node, childRunId }) => ({
      schema: "csm-orchestrate-approval/1",
      approvalId: `approval-${childRunId}`,
      binding: {
        parentRunId: runId,
        childRunId,
        phaseId: phase.phaseId,
        edgeId: `edge-${node.nodeId}`,
      },
      scope: node.approvalScope,
      approvedDigest: node.capabilityDigest,
      approvedAt: "2026-01-01T00:00:00.000Z",
      expiresAt: "2099-01-01T00:00:00.000Z",
      status: "approved",
    }),
  });
  return { provider, responses };
}

test("I-03 a blocked run is dispatched once and keeps its failure code", async () => {
  await withRoot(async (artifactRoot) => {
    const { provider, responses } = await orchestrateBlocked(artifactRoot);
    assert.equal(responses.length, 1);
    assert.equal(provider.requests.length, 1);
    const [response] = responses;
    assert.equal(response.status, "failed");
    assert.equal(response.failure.class, "policy");
    assert.equal(response.failure.code, "autoresearch-blocked");
  });
});

test("I-18 each candidate can be given its own evaluator input", async () => {
  await withRoot(async (artifactRoot) => {
    const provider = providerWith();
    await execute(provider, "rr-inputs-run", {
      artifactRoot,
      candidates: [candidate("a"), candidate("b")],
      evaluatorInput: { value: "shared" },
      candidateInputs: { a: { source: "A" }, b: { source: "B" } },
    });
    const byId = Object.fromEntries(provider.requests.map((r) => [r.candidate.id, r.input]));
    assert.deepEqual(byId, {
      baseline: { value: "shared" },
      a: { value: "shared", source: "A" },
      b: { value: "shared", source: "B" },
    });
  });
});

const hidden = [
  { id: "valid", kind: "valid" },
  { id: "h", kind: "hidden-validation" },
];

test("I-18 a hidden-validation gate evaluates the held-out input", async () => {
  await withRoot(async (artifactRoot) => {
    const provider = providerWith((request) => ({
      metrics: { score: request.candidate.id === "a" ? 2 : 1 },
    }));
    const native = "rr-hidden-run";
    const result = await execute(
      provider,
      native,
      {
        artifactRoot,
        candidates: [candidate("a")],
        candidateInputs: { a: { source: "A" } },
        evaluatorInput: { value: "train" },
        validationInput: { value: "held-out" },
      },
      contractFor(native, hidden),
    );
    assert.equal(result.status, "completed");
    assert.equal(result.output.report.trials[0].decision, "keep");
    assert.deepEqual(
      provider.requests.filter((r) => r.candidate.id === "a").map((r) => r.input),
      [
        { value: "train", source: "A" },
        { value: "held-out", source: "A" },
      ],
    );
    assert.equal(new Set(provider.requests.map((r) => r.requestId)).size, 3);
  });
});

test("I-18 a hidden-validation gate without held-out input fails before any evaluation", async () => {
  await withRoot(async (artifactRoot) => {
    const provider = providerWith();
    const native = "rr-hidden-missing-run";
    await assert.rejects(
      execute(
        provider,
        native,
        { artifactRoot, candidates: [candidate("a")] },
        contractFor(native, hidden),
      ),
      /validationInput/,
    );
    assert.equal(provider.requests.length, 0);
  });
});

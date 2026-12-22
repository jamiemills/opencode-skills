import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createCsmAutoresearchAdapter } from "../csm-orchestrate/lib/csm-autoresearch-adapter.mjs";
import {
  createExecutorDescriptors,
  createExecutorHandlers,
  executeSkill,
} from "../csm-orchestrate/lib/skill-executor-handlers.mjs";
import { sharedRunId } from "../csm-autoresearch/lib/artifacts/index.mjs";
import { hash } from "../csm-autoresearch/lib/ledger/index.mjs";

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
    assert.equal(result.status, "incomplete");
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
    assert.equal(result.status, "incomplete");
    assert.equal(result.failure.code, "autoresearch-blocked");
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

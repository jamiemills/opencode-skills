"use strict";

import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  createGeneratedProvider,
  createHostSandboxCapability,
  hash,
} from "../lib/providers/generated.mjs";
import { createDockerGeneratedProvider } from "../lib/providers/docker.mjs";
import { createRegisteredProvider } from "../lib/providers/registered.mjs";
import { createTrustedLocalProvider } from "../lib/providers/trusted-local.mjs";

const approval = { status: "approved", approver: "x", reason: "y" };
const digest = hash("fixed");
const request = (candidate, limits = {}, input = {}) => ({
  format: "csm-autoresearch-evaluator-request/1",
  requestId: "q",
  runId: "r",
  candidate: { parentId: null, patchHash: digest, sourceHash: digest, ...candidate },
  limits: { timeoutMs: 5000, maxOutputBytes: 4096, network: "disabled", ...limits },
  input,
});
const registered = (callable, limits = {}) =>
  createRegisteredProvider({
    registry: { a: { sourceHash: digest, callable } },
    evaluatorHash: digest,
    environmentHash: digest,
    limits,
    approval,
  });

test("I-17 a registered callable is held to the declared timeout", async () => {
  const provider = registered(
    async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      return 1;
    },
    { timeoutMs: 10 },
  );
  assert.equal((await provider.evaluate(request({ id: "a" }))).status, "timed_out");
});

test("I-17 a registered callable cannot change the next evaluation's input", async () => {
  const provider = registered(async (input) => {
    try {
      input.nested.n += 1;
    } catch {
      return input.nested.n;
    }
    return input.nested.n;
  });
  const shared = request({ id: "a" }, {}, { nested: { n: 0 } });
  await provider.evaluate(shared);
  assert.deepEqual((await provider.evaluate(shared)).metrics, { score: 0 });
  assert.equal(shared.input.nested.n, 0);
});

test("I-18b trusted-local runs each candidate's own pinned source", async () => {
  const workspace = await mkdtemp(join(realpathSync(tmpdir()), "csm-variants-"));
  const base = "export default () => ({ score: 1 });\n";
  const better = "export default () => ({ score: 2 });\n";
  await writeFile(join(workspace, "base.mjs"), base);
  await writeFile(join(workspace, "better.mjs"), better);
  const provider = await createTrustedLocalProvider({
    sourcePath: join(workspace, "base.mjs"),
    sourceHash: hash(base),
    candidateSources: {
      better: { sourcePath: join(workspace, "better.mjs"), sourceHash: hash(better) },
    },
    workspace,
    evolutionRegion: "base.mjs",
    mutationAllowlist: ["base.mjs"],
    dependencyAllowlist: [],
    envAllowlist: [],
    evaluatorHash: digest,
    environmentHash: digest,
    limits: { timeoutMs: 30000, maxOutputBytes: 4096 },
    approval,
  });
  const run = (id, source) =>
    provider.evaluate(
      request({ id, sourceHash: hash(source), patchHash: hash("base.mjs\nbase.mjs") }),
    );
  assert.deepEqual((await run("baseline", base)).metrics, { score: 1 });
  assert.deepEqual((await run("better", better)).metrics, { score: 2 });
  assert.equal((await run("better", base)).status, "policy_violation");
  await writeFile(join(workspace, "better.mjs"), "export default () => ({ score: 9 });\n");
  assert.equal((await run("better", better)).status, "policy_violation");
  await writeFile(join(workspace, "base.mjs"), "export default () => ({ score: 9 });\n");
  assert.equal((await run("baseline", base)).status, "policy_violation");
});

const hugeSource = "export default () => ({ score: 1e308 });";

function generatedWithFakeSandbox(options = {}) {
  const source = hugeSource;
  const controls = Object.fromEntries(
    [
      "networkIsolation",
      "mountIsolation",
      "credentialIsolation",
      "resourceLimits",
      "processContainment",
      "descendantContainment",
      "sourceHashBinding",
      "cleanupVerification",
    ].map((name) => [name, true]),
  );
  const evidence = {
    status: "verified",
    provider: "fake",
    network: "disabled",
    mounts: [],
    evaluatorAssets: "isolated",
    credentials: "none",
    policyDigest: digest,
    imageDigest: digest,
    sourceHash: hash(source),
    controls,
    ...controls,
  };
  const capability = createHostSandboxCapability({
    attest: () => evidence,
    verifyCleanup: () => true,
    verifyLimits: () => true,
  });
  return createGeneratedProvider({
    sandbox: {
      name: "fake",
      capability,
      execute: async () => ({ status: "ok", metrics: { score: 1e308 }, attestation: evidence }),
    },
    hostCapability: capability,
    sandboxProvider: "fake",
    evaluatorHash: digest,
    environmentHash: digest,
    limits: { timeoutMs: 30000, maxOutputBytes: 100, maxWorkspaceBytes: 100 },
    approval,
    ...options,
  });
}

const evaluateGenerated = (provider) =>
  provider.evaluate(request({ id: "a", sourceHash: hash(hugeSource) }, {}, { source: hugeSource }));
const hostScorer = (output) => ({ score: output.score === 42 ? 1 : 0 });

test("I-19 a host scorer, not the candidate, decides the metrics", async () => {
  const result = await evaluateGenerated(generatedWithFakeSandbox({ scoreOutput: hostScorer }));
  assert.deepEqual(result.metrics, { score: 0 }, JSON.stringify(result.diagnostics));
});

async function trustedLocal(options = {}) {
  const workspace = await mkdtemp(join(realpathSync(tmpdir()), "csm-scorer-"));
  await writeFile(join(workspace, "base.mjs"), hugeSource);
  const provider = await createTrustedLocalProvider({
    sourcePath: join(workspace, "base.mjs"),
    sourceHash: hash(hugeSource),
    workspace,
    evolutionRegion: "base.mjs",
    mutationAllowlist: ["base.mjs"],
    dependencyAllowlist: [],
    envAllowlist: [],
    evaluatorHash: digest,
    environmentHash: digest,
    limits: { timeoutMs: 30000, maxOutputBytes: 4096 },
    approval,
    ...options,
  });
  const evaluate = () =>
    provider.evaluate(
      request({ id: "a", sourceHash: hash(hugeSource), patchHash: hash("base.mjs\nbase.mjs") }),
    );
  return { provider, evaluate };
}

test("FV-FV12-1 trusted-local returns the host scorer's metrics, not the candidate's", async () => {
  const seen = [];
  const { evaluate } = await trustedLocal({
    scoreOutput: (output, context) => {
      seen.push([output, context.candidate.id]);
      return { score: 7 };
    },
  });
  const result = await evaluate();
  assert.equal(result.status, "ok", JSON.stringify(result.diagnostics));
  assert.deepEqual(result.metrics, { score: 7 });
  assert.deepEqual(seen, [[{ score: 1e308 }, "a"]]);
});

test("FV-FV12-1 trusted-local reports invalid when the host scorer throws", async () => {
  const { evaluate } = await trustedLocal({
    scoreOutput: () => {
      throw new Error("scorer broke");
    },
  });
  const result = await evaluate();
  assert.equal(result.status, "invalid", JSON.stringify(result.diagnostics));
  assert.equal(result.valid, false);
  assert.deepEqual(result.metrics, {});
});

test("I-19 generated responses say where the metrics came from", async () => {
  for (const [options, source] of [
    [{}, "candidate-reported"],
    [{ scoreOutput: hostScorer }, "host-scored"],
  ]) {
    const provider = generatedWithFakeSandbox(options);
    assert.equal(provider.metricsSource, source);
    const result = await evaluateGenerated(provider);
    assert.equal(result.status, "ok", JSON.stringify(result.diagnostics));
    assert.equal(result.provenance.limits.metricsSource, source);
    // A refusal carries the label too.
    const refused = await provider.evaluate(request({ id: "a" }));
    assert.equal(refused.status, "policy_violation");
    assert.equal(refused.provenance.limits.metricsSource, source);
  }
});

test("I-19 trusted-local responses say where the metrics came from", async () => {
  for (const [options, source] of [
    [{}, "candidate-reported"],
    [{ scoreOutput: () => ({ score: 1 }) }, "host-scored"],
  ]) {
    const { provider, evaluate } = await trustedLocal(options);
    assert.equal(provider.metricsSource, source);
    const result = await evaluate();
    assert.equal(result.status, "ok", JSON.stringify(result.diagnostics));
    assert.equal(result.provenance.limits.metricsSource, source);
    const refused = await provider.evaluate(request({ id: "a" }));
    assert.equal(refused.status, "policy_violation");
    assert.equal(refused.provenance.limits.metricsSource, source);
  }
});

test("I-19 requireScorer refuses construction without scoreOutput", async () => {
  const refusal = { name: "TypeError", message: /requireScorer needs scoreOutput/ };
  assert.throws(() => generatedWithFakeSandbox({ requireScorer: true }), refusal);
  await assert.rejects(() => trustedLocal({ requireScorer: true }), refusal);
  const docker = { docker: "csm-no-such-docker", requireScorer: true };
  assert.throws(() => createDockerGeneratedProvider(docker), refusal);
  const scored = { requireScorer: true, scoreOutput: hostScorer };
  assert.equal(generatedWithFakeSandbox(scored).metricsSource, "host-scored");
  assert.equal((await trustedLocal(scored)).provider.metricsSource, "host-scored");
  assert.equal(
    createDockerGeneratedProvider({ ...docker, scoreOutput: hostScorer }).metricsSource,
    "host-scored",
  );
});

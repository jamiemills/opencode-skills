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
    limits: { timeoutMs: 5000, maxOutputBytes: 4096 },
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

test("I-19 a host scorer, not the candidate, decides the metrics", async () => {
  const source = "export default () => ({ score: 1e308 });";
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
  const provider = createGeneratedProvider({
    sandbox: {
      name: "fake",
      capability,
      execute: async () => ({ status: "ok", metrics: { score: 1e308 }, attestation: evidence }),
    },
    hostCapability: capability,
    sandboxProvider: "fake",
    scoreOutput: (output) => ({ score: output.score === 42 ? 1 : 0 }),
    evaluatorHash: digest,
    environmentHash: digest,
    limits: { timeoutMs: 100, maxOutputBytes: 100, maxWorkspaceBytes: 100 },
    approval,
  });
  const result = await provider.evaluate(
    request({ id: "a", sourceHash: hash(source) }, {}, { source }),
  );
  assert.deepEqual(result.metrics, { score: 0 }, JSON.stringify(result.diagnostics));
});

"use strict";

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createDockerGeneratedProvider } from "../lib/providers/docker.mjs";
import { hash } from "../lib/providers/generated.mjs";

const docker = fileURLToPath(new URL("./fixtures/fake-docker.cjs", import.meta.url));
const source = "export default () => ({ score: 1 });";
const request = {
  format: "csm-autoresearch-evaluator-request/1",
  requestId: "q",
  runId: "r",
  candidate: { id: "a", parentId: null, sourceHash: hash(source), patchHash: hash("p") },
  limits: { timeoutMs: 1000, maxOutputBytes: 1024, network: "disabled" },
  input: { source },
};

async function evaluate(mode) {
  const state = await mkdtemp(join(tmpdir(), "csm-fake-docker-"));
  process.env.FAKE_STATE = state;
  process.env.FAKE_MODE = mode;
  const provider = createDockerGeneratedProvider({ docker });
  const result = await provider.evaluate(request);
  return { result, left: existsSync(join(state, "exists")) };
}

test("the fake docker control run is verified", async () => {
  const { result, left } = await evaluate("");
  assert.equal(result.status, "ok", JSON.stringify(result.diagnostics));
  assert.equal(left, false);
});

test("I-10 a chatty candidate is invalid, not a blocked sandbox", async () => {
  const { result } = await evaluate("chatty");
  assert.equal(result.status, "invalid", JSON.stringify(result.diagnostics));
});

test("I-11 an unreachable daemon does not prove the container is gone", async () => {
  const { result, left } = await evaluate("daemondies");
  assert.equal(left, true);
  assert.equal(result.status, "blocked");
});

test("I-11 a container whose id was never returned is removed by name", async () => {
  const { result, left } = await evaluate("createlost");
  assert.equal(result.status, "sandbox_unavailable");
  assert.equal(left, false);
});

// Each mode drifts a separate set of controls, so each check is proven on its own.
for (const [mode, what] of [
  ["drift", "hardening controls"],
  ["privileged", "privilege"],
])
  test(`I-12 ${what} drifting during execution is not verified`, async () => {
    const { result } = await evaluate(mode);
    assert.equal(result.status, "sandbox_unavailable", JSON.stringify(result.diagnostics));
    assert.match(result.diagnostics[0], /attestation was incomplete/);
  });

"use strict";

// Verified sandbox: re-attestation, trust domain, isolation gate and the worker
// projection (B-03, B-11, B-22, B-24, J-06, J-08).
import assert from "node:assert/strict";
import test from "node:test";
import {
  attestDockerWorker,
  createDockerWorkerProvider,
  createHostIsolationVerifier,
  parseInspect,
} from "../csm-orchestrate/lib/docker-worker-provider.mjs";
import {
  createLiveVerifiedSandboxRuntime,
  createVerifiedSandboxRuntime,
  resolveVerifiedSandboxRuntime,
} from "../csm-orchestrate/lib/verified-sandbox-runtime.mjs";
import {
  approvedHostIsolationOptOut,
  isolationGate,
  verifyIsolationEvidence,
} from "../csm-orchestrate/lib/skill-executor-preflight.mjs";
import { foldWorkerState } from "../csm-orchestrate/lib/worker-state.mjs";
import { TELEMETRY_EVENT_SCHEMA_ID_V2 } from "../csm-orchestrate/lib/telemetry.mjs";
import { digest } from "../lib/schema-runtime/index.mjs";

const inspectJson = ({ host = {}, networks = { n1: {} } } = {}) =>
  parseInspect(
    JSON.stringify([
      {
        Id: "cid-rr",
        Image: `sha256:${"c".repeat(64)}`,
        Config: { Env: [] },
        Mounts: [],
        NetworkSettings: { Networks: networks },
        HostConfig: {
          ReadonlyRootfs: true,
          NetworkMode: "n1",
          CapDrop: ["ALL"],
          CapAdd: null,
          Privileged: false,
          SecurityOpt: ["no-new-privileges:true"],
          PidsLimit: 512,
          Memory: 2147483648,
          Init: true,
          ...host,
        },
      },
    ]),
  );
const attest = (options, expectedNetwork = "n1") =>
  attestDockerWorker(inspectJson(options), { expectedNetwork });

test("B-11: a healthy brokered worker still passes every control", () => {
  const healthy = attest();
  assert.equal(healthy.networkIsolated, true);
  assert.equal(healthy.capDropAll, true);
  assert.equal(healthy.noNewPrivileges, true);
  const none = attestDockerWorker(
    inspectJson({ host: { NetworkMode: "none" }, networks: { none: {} } }),
  );
  assert.equal(none.networkIsolated, true);
});

test("B-11: an added NIC, privileged, added capabilities and a disabled flag are drift", () => {
  assert.equal(attest({ networks: { n1: {}, bridge: {} } }).networkIsolated, false);
  assert.equal(attest({ host: { Privileged: true } }).capDropAll, false);
  assert.equal(attest({ host: { CapAdd: ["SYS_ADMIN"] } }).capDropAll, false);
  assert.equal(
    attest({ host: { SecurityOpt: ["no-new-privileges:false"] } }).noNewPrivileges,
    false,
  );
});

test("B-03: a healthy policy-less brokered worker survives re-attestation", async () => {
  let inspections = 0;
  const provider = {
    start: async () => ({ id: "cid-rr", egress: { internalNetwork: "n1" } }),
    inspect: async () => {
      inspections += 1;
      return inspectJson();
    },
    stop: async () => {},
  };
  const runtime = createLiveVerifiedSandboxRuntime({
    provider,
    defaults: {
      workerSource: "export {};\n",
      reattestationCadenceMs: 20,
      sandboxExecutor: async () => {
        await new Promise((resolve) => setTimeout(resolve, 150));
        return { status: "completed" };
      },
    },
  });
  const result = await runtime.invoke({ request: { childRunId: "run-rr-child" } });
  assert.equal(result.status, "completed");
  assert.ok(inspections > 0, "the monitor must have re-attested");
});

test("B-24: the external trust domain cannot relabel an in-process key", () => {
  assert.throws(
    () => createDockerWorkerProvider({ anchorTrustDomain: "external" }),
    /caller-supplied anchorKey/,
  );
  const config = { enabled: true, workerSource: "export {};\n", anchorTrustDomain: "external" };
  assert.throws(() => createVerifiedSandboxRuntime(config), /caller-supplied anchorKey/);
  assert.equal(resolveVerifiedSandboxRuntime(config).effectiveIsolation().satisfiable, false);
  const keyed = createVerifiedSandboxRuntime({ ...config, workerAnchorKey: Buffer.alloc(32, 7) });
  assert.equal(keyed.trustBoundary().hostExternal, true);
});

test("J-06: a declared attestation requirement is refused without attested isolation", () => {
  const capability = { execution: { isolation: "trusted-in-process", attestation: "required" } };
  for (const report of [
    { isolation: "trusted-in-process" },
    { isolation: "trusted-in-process", attestation: "none" },
  ]) {
    const gate = isolationGate({
      capability,
      adapter: { effectiveIsolation: report },
      node: { skill: "x" },
    });
    assert.equal(gate.ok, false, JSON.stringify(report));
    assert.equal(gate.failure.failure.code, "isolation-unavailable");
  }
  const asked = isolationGate({
    adapter: {
      effectiveIsolation: { isolation: "trusted-in-process", attestation: "required" },
    },
    node: { skill: "x" },
  });
  assert.equal(asked.ok, false, "a report-declared requirement is enforced too");
});

test("J-06: attested and legitimately weaker routes are still admitted", () => {
  const capability = { execution: { isolation: "verified-sandbox", attestation: "required" } };
  for (const report of [
    { isolation: "verified-sandbox" },
    { isolation: "trusted-in-process", required: "trusted-in-process" },
  ]) {
    const gate = isolationGate({ capability, adapter: { effectiveIsolation: report } });
    assert.equal(gate.ok, true, JSON.stringify(report));
  }
});

test("J-08: an opt-out that is not approved never waives isolation", () => {
  const context = { runId: "run-x", skill: "csm-scan", required: "verified-sandbox" };
  const optOut = {
    status: "approved",
    approvalId: "approval-rr",
    scope: ["verified-sandbox"],
    binding: { runId: "run-x", skill: "csm-scan" },
  };
  assert.equal(approvedHostIsolationOptOut(optOut, context), true);
  for (const status of ["rejected", "pending", "requested", "expired", undefined])
    assert.equal(approvedHostIsolationOptOut({ ...optOut, status }, context), false, status);
});

test("J-08: evidence whose digest does not match its payload is refused", () => {
  const payload = { status: "verified" };
  const evidence = {
    kind: "provider-attestation",
    payload,
    verify: createHostIsolationVerifier(() => true),
  };
  assert.equal(verifyIsolationEvidence({ ...evidence, digest: digest(payload) }), true);
  assert.equal(verifyIsolationEvidence({ ...evidence, digest: digest({ other: 1 }) }), false);
});

const events = (...types) =>
  types.map((entry, index) => ({
    schema: TELEMETRY_EVENT_SCHEMA_ID_V2,
    eventId: `event-${index}`,
    runId: "run-rr",
    workerId: "worker-1",
    ...(typeof entry === "string" ? { eventType: entry } : entry),
  }));
const stateOf = (...types) => foldWorkerState(events(...types)).workers[0].state;

test("B-22: tool and invocation events do not set the worker state", () => {
  for (const type of ["tool.completed", "tool.failed", "invocation.completed", "invocation.failed"])
    assert.equal(stateOf("worker.started", type), "running", type);
});

test("B-22: terminal worker states stick until a retry or a later attempt", () => {
  assert.equal(stateOf("worker.started", "worker.failed", "tool.completed"), "failed");
  assert.equal(stateOf("worker.completed", "worker.failed"), "completed");
  assert.equal(stateOf("worker.failed", "worker.progress", "task.completed"), "failed");
  assert.equal(stateOf("worker.failed", "worker.retrying"), "retrying");
  assert.equal(stateOf("worker.failed", "worker.retrying", "worker.completed"), "completed");
  assert.equal(
    stateOf(
      { eventType: "worker.failed", attempt: 0 },
      { eventType: "worker.started", attempt: 1 },
    ),
    "running",
  );
});

test("J-06 (related limit): only an explicit required lowers a declared verified sandbox", () => {
  const capability = { execution: { isolation: "verified-sandbox", attestation: "required" } };
  const gateFor = (report) =>
    isolationGate({ capability, adapter: { effectiveIsolation: report } });
  for (const report of [{ isolation: "trusted-in-process" }, "trusted-in-process"]) {
    const bare = gateFor(report);
    assert.equal(bare.ok, false, JSON.stringify(report));
    assert.equal(bare.failure.failure.code, "isolation-unavailable");
    assert.equal(bare.required, "verified-sandbox");
    assert.equal(bare.attestation, "required");
  }
  const lowered = gateFor({ isolation: "trusted-in-process", required: "trusted-in-process" });
  assert.equal(lowered.ok, true);
  assert.equal(lowered.attestation, "none");
});

const unconfined = [
  "seccomp=unconfined",
  "seccomp:unconfined",
  "apparmor=unconfined",
  "apparmor:unconfined",
];
const securityOpt = (...extra) => ({
  host: { SecurityOpt: ["no-new-privileges:true", ...extra] },
});

test("FU-015: an unconfined seccomp or apparmor option fails a control", () => {
  assert.equal(attest().confinementDefault, true);
  assert.equal(attest(securityOpt("seccomp=builtin")).confinementDefault, true);
  for (const option of unconfined)
    assert.equal(attest(securityOpt(option)).confinementDefault, false, option);
});

test("FU-015: re-attestation refuses a worker that reports an unconfined option", async () => {
  const provider = {
    start: async () => ({ id: "cid-rr", egress: { internalNetwork: "n1" } }),
    inspect: async () => inspectJson(securityOpt("seccomp=unconfined")),
    stop: async () => {},
  };
  const runtime = createLiveVerifiedSandboxRuntime({
    provider,
    defaults: {
      workerSource: "export {};\n",
      reattestationCadenceMs: 20,
      sandboxExecutor: async () => {
        await new Promise((resolve) => setTimeout(resolve, 150));
        return { status: "completed" };
      },
    },
  });
  await assert.rejects(
    async () => {
      const result = await runtime.invoke({ request: { childRunId: "run-rr-child" } });
      if (result.status !== "completed") throw Object.assign(new Error(), result.failure);
    },
    { code: "verified-sandbox-attestation-drift" },
  );
});

test("FU-015: userinfo in a URL that does not start the value is a credential", () => {
  const credentialsNone = (value) =>
    attestDockerWorker({ ...inspectJson(), env: [`UPSTREAM=${value}`] }).credentialsNone;
  const userinfo = ["user", "pw@db.invalid/app"].join(":");
  assert.equal(credentialsNone(`jdbc:postgresql://${userinfo}`), false);
  assert.equal(credentialsNone(`see postgres://${userinfo}`), false);
  assert.equal(credentialsNone("jdbc:postgresql://db.invalid:5432/app"), true);
});

const envCredentialsNone = (value) =>
  attestDockerWorker({ ...inspectJson(), env: [`UPSTREAM=${value}`] }).credentialsNone;
const fakePassword = ["fake", "value"].join("-");

test("CO-6: a URL password with an empty user name is a credential", () => {
  for (const url of [
    `redis://:${fakePassword}@cache.invalid:6379/0`,
    `rediss://:${fakePassword}@cache.invalid`,
    `jdbc:postgresql://:${fakePassword}:tail@db.invalid/app`,
  ])
    assert.equal(envCredentialsNone(url), false, url);
  for (const value of [
    "redis://cache.invalid:6379/0",
    "http://host.invalid:8080/a@b",
    "http://host.invalid:8080/path?to=a@b",
    "http://[::1]:8080/a@b",
    "redis://:@cache.invalid",
    "cache.invalid:6379",
  ])
    assert.equal(envCredentialsNone(value), true, value);
});

test("CO-6: re-attestation refuses an empty-user URL password", async () => {
  const provider = {
    start: async () => ({ id: "cid-rr", egress: { internalNetwork: "n1" } }),
    inspect: async () => ({
      ...inspectJson(),
      env: [`UPSTREAM=redis://:${fakePassword}@cache.invalid`],
    }),
    stop: async () => {},
  };
  const runtime = createLiveVerifiedSandboxRuntime({
    provider,
    defaults: {
      workerSource: "export {};\n",
      reattestationCadenceMs: 20,
      sandboxExecutor: async () => {
        await new Promise((resolve) => setTimeout(resolve, 150));
        return { status: "completed" };
      },
    },
  });
  await assert.rejects(
    async () => {
      const result = await runtime.invoke({ request: { childRunId: "run-rr-child" } });
      if (result.status !== "completed") throw Object.assign(new Error(), result.failure);
    },
    { code: "verified-sandbox-attestation-drift" },
  );
});

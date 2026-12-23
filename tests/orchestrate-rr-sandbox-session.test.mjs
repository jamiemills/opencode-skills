"use strict";

// Verified sandbox: session outcome, child receipt, limits, teardown and ledger
// (B-01b, B-02, B-12, B-13, B-15, B-17, B-23). Docker is stubbed throughout.
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createDockerWorkerProvider } from "../csm-orchestrate/lib/docker-worker-provider.mjs";
import {
  createLiveVerifiedSandboxRuntime,
  createVerifiedSandboxRuntime,
} from "../csm-orchestrate/lib/verified-sandbox-runtime.mjs";
import { childReceipt } from "../csm-orchestrate/lib/run-helpers.mjs";

const POLICY_FILE = new URL(
  "../csm-orchestrate/policies/docker-worker-policy.json",
  import.meta.url,
);
const EGRESS_POLICY = {
  schema: "csm-orchestrate-egress-policy/1",
  schemaRevision: 1,
  defaultAction: "deny",
  failMode: "blocked",
  entries: [{ host: "h.example", port: 443 }],
  credentialInjections: [],
};
const request = {
  parentRunId: "run-rr-parent",
  childRunId: "run-rr-child",
  invocationId: "invocation-rr",
  skill: "csm-scan",
  input: {},
};

// Stands in for `docker exec -i`: the session is a real child process.
async function fakeDocker(t, body) {
  const dir = await mkdtemp(join(tmpdir(), "rr-sandbox-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "docker");
  await writeFile(path, `#!/bin/sh\n${body}\n`);
  await chmod(path, 0o755);
  return path;
}

function fakeRun({ network = "n1", rm: rmResult = { code: 0, stderr: "" }, inspect = {} } = {}) {
  const calls = [];
  const run = async (_docker, args) => {
    calls.push(args);
    if (args[0] === "create") return { code: 0, stdout: "cid-rr\n", stderr: "" };
    if (args[0] === "rm") return { stdout: "", ...rmResult };
    if (args[0] === "inspect")
      return {
        code: 0,
        stderr: "",
        stdout: JSON.stringify([
          {
            Id: "cid-rr",
            Image: `sha256:${"c".repeat(64)}`,
            Config: { Env: [] },
            Mounts: [],
            HostConfig: {
              ReadonlyRootfs: true,
              NetworkMode: network,
              CapDrop: ["ALL"],
              SecurityOpt: ["no-new-privileges:true"],
              PidsLimit: 512,
              Memory: 2147483648,
              Init: true,
            },
            ...inspect,
          },
        ]),
      };
    return { code: 0, stdout: "", stderr: "" };
  };
  return { run, calls };
}

function fakeEnforcer({ degraded = false } = {}) {
  const calls = [];
  return {
    calls,
    async provision() {
      return { network: "n1", internalNetwork: "n1", egressNetwork: "e1", brokerName: "b1" };
    },
    async provisionDropLogging() {},
    async removeDropLogging() {},
    async teardown() {
      calls.push("teardown");
    },
    async collectDrops() {
      return { count: 0, drops: [], degraded, reason: degraded ? "reader-not-running" : null };
    },
  };
}

function runtimeFor(docker, config = {}) {
  return createVerifiedSandboxRuntime({
    enabled: true,
    workerSource: "export {};\n",
    provider: createDockerWorkerProvider({
      docker,
      run: fakeRun().run,
      egressEnforcer: fakeEnforcer(),
    }),
    dropCapturePoll: { attempts: 1 },
    ...config,
  });
}

const DONE = `echo '{"type":"done","output":"ok"}'`;

test("B-02: a crashed worker is a failed run, not a completed one", async (t) => {
  const docker = await fakeDocker(t, "echo boom >&2\nexit 1");
  const result = await runtimeFor(docker).invoke({ request });
  assert.equal(result.status, "failed");
  assert.equal(result.failure.code, "sandbox-worker-exit");
  assert.equal(result.childReceipt, undefined);
});

test("B-02: a worker that exits non-zero after done is a failed run", async (t) => {
  const docker = await fakeDocker(t, `${DONE}\nexit 3`);
  const result = await runtimeFor(docker).invoke({ request });
  assert.equal(result.failure?.code, "sandbox-worker-exit");
});

test("B-02: a clean exit without done is a failed run", async (t) => {
  const docker = await fakeDocker(t, "exit 0");
  const result = await runtimeFor(docker).invoke({ request });
  assert.equal(result.failure?.code, "sandbox-worker-no-result");
});

test("B-02: a timed-out session is a failed run", async (t) => {
  const docker = await fakeDocker(t, "exec sleep 30");
  const result = await runtimeFor(docker).invoke({ request: { ...request, timeoutMs: 200 } });
  assert.equal(result.status, "failed");
  assert.equal(result.failure.code, "sandbox-session-timeout");
});

test("B-02: an aborted session is a failed run", async (t) => {
  const docker = await fakeDocker(t, "exec sleep 30");
  const result = await runtimeFor(docker).invoke({ request }, { signal: AbortSignal.timeout(200) });
  assert.equal(result.status, "failed");
  assert.equal(result.failure.code, "aborted");
});

test("B-02: a mediation error is a failed run, even after the worker exited", async (t) => {
  const egress = `{"type":"egress","id":1,"target":{"host":"h.example","port":443}}`;
  const docker = await fakeDocker(t, `echo '${egress}'\n${DONE}\nexit 0`);
  const result = await runtimeFor(docker, {
    brokerFactory: async () => ({
      listener: {
        async handle() {
          await new Promise((resolve) => setTimeout(resolve, 300));
          throw new Error("ledger append failed");
        },
      },
    }),
  }).invoke({ request });
  assert.equal(result.status, "failed");
  assert.equal(result.failure.code, "sandbox-broker-error");
  assert.match(result.failure.message, /ledger append failed/);
});

const egressLine = (port) =>
  `echo '{"type":"egress","id":1,"target":{"host":"h.example","port":${port}}}'`;

test("B-01b: a string port is ledgered as an integer and an invalid port is not forwarded", async (t) => {
  const docker = await fakeDocker(
    t,
    [egressLine('"443"'), egressLine("[443]"), "sleep 1", DONE].join("\n"),
  );
  const forwarded = [];
  const result = await runtimeFor(docker, {
    policy: EGRESS_POLICY,
    forward: async ({ target }) => {
      forwarded.push(target.port);
      return { status: 200 };
    },
  }).invoke({ request });
  assert.equal(result.status, "completed", JSON.stringify(result));
  assert.deepEqual(forwarded, [443]);
  assert.deepEqual(
    result.egress.records.map((record) => [record.decision, record.targetPort]).toSorted(),
    [
      ["allowed", 443],
      ["denied", 65535],
    ],
  );
  assert.ok(result.egress.decisions.some((item) => item.reasonCode === "invalid-target"));
});

test("B-17: the default sandbox result carries a receipt orchestrate() accepts", async (t) => {
  const docker = await fakeDocker(t, DONE);
  const result = await runtimeFor(docker).invoke({ request });
  assert.equal(result.status, "completed");
  const receipt = childReceipt(result, { skill: "csm-scan" }, request.childRunId);
  assert.ok(receipt, "childReceipt() must accept the sandbox receipt");
  assert.equal(receipt.status, "completed");
});

test("B-23: the policy session limit bounds the session", async (t) => {
  const policy = JSON.parse(await readFile(POLICY_FILE, "utf8"));
  policy.network = "none";
  policy.limits.sessionTimeoutMs = 1000;
  const docker = await fakeDocker(t, "exec sleep 8");
  const provider = createDockerWorkerProvider({ docker, run: fakeRun({ network: "none" }).run });
  const started = await provider.start({ workerSource: "export {};\n", policy });
  for (const timeoutMs of [undefined, 60_000]) {
    const before = Date.now();
    const session = await provider.session({ id: started.id, timeoutMs });
    assert.equal(session.timedOut, true);
    assert.ok(Date.now() - before < 6000, "the policy limit must end the session");
  }
});

test("B-12: a failed docker rm is reported and the egress path is still released", async () => {
  const enforcer = fakeEnforcer();
  const { run } = fakeRun({ rm: { code: 1, stderr: "daemon unreachable" } });
  const provider = createDockerWorkerProvider({ run, egressEnforcer: enforcer });
  const started = await provider.start({ workerSource: "export {};\n", egress: {} });
  await assert.rejects(() => provider.stop({ id: started.id }), { code: "worker-removal-failed" });
  assert.deepEqual(enforcer.calls, ["teardown"]);
});

test("B-12: removing an already-removed container is not an error", async () => {
  const { run } = fakeRun({ rm: { code: 1, stderr: "Error: No such container: cid-rr" } });
  await createDockerWorkerProvider({ run }).stop({ id: "cid-rr" });
});

test("B-12: a drift kill that fails aborts the session and is reported", async () => {
  let aborted = false;
  const provider = {
    start: async () => ({ id: "cid-rr", egress: null }),
    inspect: async () => {
      throw new Error("gone");
    },
    stop: async () => {
      throw new Error("daemon unreachable");
    },
  };
  const runtime = createLiveVerifiedSandboxRuntime({
    provider,
    defaults: {
      workerSource: "export {};\n",
      reattestationCadenceMs: 20,
      sandboxExecutor: ({ signal }) =>
        new Promise((resolve) => {
          const fallback = setTimeout(() => resolve({ status: "completed" }), 3000);
          signal?.addEventListener("abort", () => {
            aborted = true;
            clearTimeout(fallback);
            resolve({ status: "failed" });
          });
        }),
    },
  });
  await assert.rejects(
    () => runtime.invoke({ request }),
    (error) => {
      assert.equal(error.code, "verified-sandbox-attestation-drift");
      assert.equal(error.teardown?.removed, false);
      return true;
    },
  );
  assert.equal(aborted, true, "drift must abort the executor");
});

test("B-13: a sandbox policy that requires drop capture fails closed when it degrades", async () => {
  const policy = JSON.parse(await readFile(POLICY_FILE, "utf8"));
  policy.dropCapture.required = true;
  const runtime = createVerifiedSandboxRuntime({
    enabled: true,
    workerSource: "export {};\n",
    sandboxPolicy: policy,
    requireDropCapture: false,
    dropCapturePoll: { attempts: 1 },
    provider: createDockerWorkerProvider({
      run: fakeRun().run,
      egressEnforcer: fakeEnforcer({ degraded: true }),
    }),
    sandboxExecutor: async () => ({ status: "completed" }),
  });
  await assert.rejects(() => runtime.invoke({ request }), { code: "drop-capture-degraded" });
});

test("B-15: a persisted chain uses the configured key across invocations", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "rr-sandbox-ledger-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const egress = `{"type":"egress","id":1,"target":{"host":"h.example","port":443}}`;
  const docker = await fakeDocker(t, `echo '${egress}'\nsleep 1\n${DONE}`);
  const config = {
    policy: EGRESS_POLICY,
    ledgerKey: ["rr", "ledger", "key", "for", "tests"].join("-"),
    ledgerFilePath: join(dir, "chain.jsonl"),
    forward: async () => ({ status: 200 }),
  };
  await runtimeFor(docker, config).invoke({ request });
  // A second runtime (a later process) re-verifies and extends the same chain.
  const second = await runtimeFor(docker, config).invoke({ request });
  assert.equal(second.egress.records.length, 2);
  assert.equal(second.egress.verify.valid, true);
});

test("B-15: a persisted chain without a configured key is refused up front", () => {
  assert.throws(
    () =>
      createVerifiedSandboxRuntime({
        enabled: true,
        workerSource: "export {};\n",
        ledgerFilePath: join(tmpdir(), "rr-never-written.jsonl"),
      }),
    { code: "verified-sandbox-config" },
  );
});

test("B-12: a completed run records a worker that could not be removed", async () => {
  const runtime = createLiveVerifiedSandboxRuntime({
    provider: {
      start: async () => ({ id: "cid-rr", egress: null }),
      inspect: async () => ({}),
      stop: async () => {
        throw new Error("daemon unreachable");
      },
    },
    defaults: { sandboxExecutor: async () => ({ status: "completed" }), workerSource: "x" },
  });
  const result = await runtime.invoke({ request });
  assert.equal(result.status, "completed");
  assert.deepEqual(result.teardown, { removed: false, reason: "daemon unreachable" });
});

const doneProvider = (exitCode) => ({
  start: async () => ({ id: "cid-rr", egress: null }),
  session: async ({ onResponse }) => {
    await onResponse({ type: "done", output: { ok: true } });
    return { exitCode };
  },
  stop: async () => {},
});

test("B-17: publishOutput is not called for a failed session", async () => {
  let published = 0;
  const runtime = createVerifiedSandboxRuntime({
    enabled: true,
    provider: doneProvider(1),
    workerSource: "x",
    publishOutput: async () => {
      published += 1;
      return {};
    },
  });
  const result = await runtime.invoke({ request });
  assert.equal(result.status, "failed");
  assert.equal(published, 0);
});

test("B-17: an invalid publishOutput is refused", async () => {
  const config = { enabled: true, provider: doneProvider(0), workerSource: "x" };
  assert.throws(() => createVerifiedSandboxRuntime({ ...config, publishOutput: "out.json" }), {
    code: "verified-sandbox-config",
  });
  const runtime = createVerifiedSandboxRuntime({ ...config, publishOutput: async () => null });
  const result = await runtime.invoke({ request });
  assert.equal(result.failure.code, "sandbox-publication-failed");
  assert.equal(result.childReceipt, undefined);
});

test("FU-013: a null publishOutput means no publisher", () => {
  const config = { enabled: true, provider: doneProvider(0), workerSource: "x" };
  assert.doesNotThrow(() => createVerifiedSandboxRuntime({ ...config, publishOutput: null }));
  assert.throws(() => createVerifiedSandboxRuntime({ ...config, publishOutput: "out.json" }), {
    code: "verified-sandbox-config",
  });
});

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createCsmBrowseAdapter, sessionIdFor } from "../csm-orchestrate/index.mjs";
import {
  createExecutorHandlers,
  executeSkill,
} from "../csm-orchestrate/lib/skill-executor-handlers.mjs";
import { SESSIONS_ROOT } from "../csm-browse/lib/constants.mjs";
import { createArtifactResolver } from "../lib/artifact-resolver/index.mjs";
import { digest, loadSchemaRegistry } from "../lib/schema-runtime/index.mjs";
import { persistJsonEvidence } from "./orchestrate-browse-live-harness.mjs";

const context = { runId: "run-browse-adapter", owner: "csm-browse", attempt: 1 };
const request = {
  approval: { status: "approved" },
  permissions: ["read", "browser", "browser-sensitive"],
};

function state(sid, port = 9225) {
  const token = "a".repeat(16);
  return {
    sid,
    sessionDir: `${SESSIONS_ROOT}/${sid}`,
    publicPort: port,
    internalPort: port - 1,
    wsUrl: `ws://127.0.0.1:${port}/devtools/browser/test?token=${token}`,
    cdpUrl: `http://127.0.0.1:${port}/?token=${token}`,
    token,
    profileDir: `/config/csm-browse/sessions/${sid}`,
  };
}

function nativeEvidence(sourceDigest) {
  const body = {
    schema: "csm-browse-evidence/1",
    evidenceId: "evidence-capture-test",
    runId: "run-native-browse",
    owner: "csm-browse",
    kind: "screenshot",
    path: "artifacts/capture.png",
    digest: digest("bytes"),
    bytes: 5,
    contentType: "image/png",
    capturedAt: "2026-08-31T00:00:00.000Z",
    metadata: {},
    binaryAcknowledged: true,
    ...(sourceDigest ? { sourceDigest } : {}),
  };
  return { ...body, descriptorDigest: digest(body) };
}

test("browse derives an owned session and translates resolver-validated evidence", async () => {
  let ensured = 0;
  let cleaned = 0;
  const resolveCalls = [];
  const native = nativeEvidence(digest("bytes"));
  const adapter = createCsmBrowseAdapter({
    ensureSession: async ({ sid }) => {
      ensured++;
      return state(sid);
    },
    cleanupSession: async () => {
      cleaned++;
    },
    capture: async () => native,
    artifactResolver: {
      resolve: async (path, expected) => {
        resolveCalls.push(expected);
        return { status: "resolved", fileDigest: native.digest };
      },
    },
  });
  const result = await executeSkill(
    "csm-browse",
    { input: { operation: "capture", binaryAcknowledged: true }, context, request },
    {
      handlers: createExecutorHandlers({ csmBrowseAdapter: adapter }),
      descriptor: { effects: ["browser-session", "workspace-write"] },
    },
  );
  assert.equal(result.status, "completed", JSON.stringify(result));
  assert.equal(ensured, 1);
  assert.equal(cleaned, 1);
  assert.equal(result.evidence[0].source.nativeArtifactId, native.evidenceId);
  assert.deepEqual(result.artifacts, []);
  assert.equal(resolveCalls[0].expectedSourceDigest, digest("bytes"));
});

test("browse cleanup failure preserves UNKNOWN reconciliation authority after cancellation", async () => {
  const controller = new AbortController();
  let startedResolve;
  const started = new Promise((resolve) => {
    startedResolve = resolve;
  });
  const adapter = createCsmBrowseAdapter({
    ensureSession: async ({ sid }) => state(sid),
    cleanupSession: async () => {
      throw new Error("cleanup unavailable");
    },
    capture: async () => {
      startedResolve();
      return new Promise(() => {});
    },
    artifactResolver: { resolve: async () => ({ status: "resolved" }) },
  });
  const pending = adapter.execute({
    input: { operation: "capture", binaryAcknowledged: true },
    signal: controller.signal,
    context: { runId: "run-browse-cleanup-failure", owner: "csm-browse", attempt: 1 },
    request,
  });
  await started;
  controller.abort();
  const result = await pending;
  assert.equal(result.status, "incomplete");
  assert.equal(result.failure.code, "reconciliation-required");
  assert.match(result.failure.message, /cleanup unavailable/);
});

test("browse rejects unsafe ports, sensitive operations, and binary output before dispatch", async () => {
  let ensured = 0;
  const adapter = createCsmBrowseAdapter({
    ensureSession: async ({ sid }) => {
      ensured++;
      return state(sid, 9222);
    },
    cleanupSession: async () => {},
    capture: async () => nativeEvidence(),
    artifactResolver: {
      resolve: async () => ({ status: "resolved", fileDigest: digest("bytes") }),
    },
  });
  const handlers = createExecutorHandlers({ csmBrowseAdapter: adapter });
  const blocked = await executeSkill(
    "csm-browse",
    { input: { operation: "capture", binaryAcknowledged: true }, context, request },
    { handlers, descriptor: { effects: ["browser-session", "workspace-write"] } },
  );
  assert.equal(blocked.status, "failed");
  assert.equal(blocked.failure.code, "shared-port-forbidden");
  assert.equal(ensured, 1);

  let called = false;
  const sensitive = createCsmBrowseAdapter({
    ensureSession: async ({ sid }) => {
      called = true;
      return state(sid);
    },
    cleanupSession: async () => {},
  });
  await assert.rejects(
    () => sensitive.execute({ input: { operation: "eval", expression: "1" }, context, request }),
    /browser-sensitive/,
  );
  assert.equal(called, false);
  await assert.rejects(
    () =>
      sensitive.execute({
        input: { operation: "capture", binaryAcknowledged: false },
        context,
        request,
      }),
    /binary/,
  );
});

test("browse pre-dispatch cancellation provisions no session and identity is deterministic", async () => {
  const controller = new AbortController();
  controller.abort();
  let called = false;
  const adapter = createCsmBrowseAdapter({
    ensureSession: async () => {
      called = true;
    },
    cleanupSession: async () => {},
  });
  const result = await adapter.execute({
    input: { operation: "navigate", url: "https://example.test" },
    signal: controller.signal,
    context,
    request,
  });
  assert.equal(result.status, "cancelled");
  assert.equal(called, false);
  assert.match(sessionIdFor(context), /^orch-[a-f0-9]{32}$/);
});

test("browse evidence without a native source digest fails closed", async () => {
  const native = nativeEvidence();
  const adapter = createCsmBrowseAdapter({
    ensureSession: async ({ sid }) => state(sid),
    cleanupSession: async () => {},
    capture: async () => native,
    artifactResolver: { resolve: async () => ({ status: "resolved", fileDigest: native.digest }) },
  });
  const result = await executeSkill(
    "csm-browse",
    { input: { operation: "capture", binaryAcknowledged: true }, context, request },
    {
      handlers: createExecutorHandlers({ csmBrowseAdapter: adapter }),
      descriptor: { effects: ["browser-session", "workspace-write"] },
    },
  );
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.match(result.failure?.code ?? "", /invalid-artifact/);
  assert.match(result.failure?.message ?? "", /source digest/);
});

test("browse evidence source-digest divergence fails closed", async () => {
  const native = nativeEvidence(digest("bytes"));
  const adapter = createCsmBrowseAdapter({
    ensureSession: async ({ sid }) => state(sid),
    cleanupSession: async () => {},
    capture: async () => native,
    artifactResolver: {
      resolve: async () => ({
        status: "rejected",
        code: "source-digest-mismatch",
        errors: [{ message: "artifact sourceDigest does not match upstream identity" }],
      }),
    },
  });
  const result = await executeSkill(
    "csm-browse",
    { input: { operation: "capture", binaryAcknowledged: true }, context, request },
    {
      handlers: createExecutorHandlers({ csmBrowseAdapter: adapter }),
      descriptor: { effects: ["browser-session", "workspace-write"] },
    },
  );
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.match(result.failure?.message ?? "", /not resolver-validated/);
});

// The real resolver: a stub cannot show what a binding has to return.
async function captureThroughResolver(t, wrap, wrappedAs = {}) {
  const dir = await mkdtemp(join(tmpdir(), "csm-browse-resolver-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = await realpath(dir);
  await mkdir(join(root, "artifacts"));
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2]);
  await writeFile(join(root, "artifacts", "capture.png"), bytes);
  const fileDigest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  const body = {
    ...nativeEvidence(fileDigest),
    digest: fileDigest,
    bytes: bytes.length,
  };
  delete body.descriptorDigest;
  const raw = { ...body, descriptorDigest: digest(body) };
  let native = raw;
  if (wrap) {
    // `wrappedAs` changes what the wrapper is built from, not what the binding reports.
    const wrapped = await persistJsonEvidence({
      root,
      path: "artifacts/capture.json",
      native: { ...raw, ...wrappedAs },
    });
    const descriptor = { ...wrapped, evidenceId: raw.evidenceId };
    delete descriptor.descriptorDigest;
    native = { ...descriptor, descriptorDigest: digest(descriptor) };
  }
  const adapter = createCsmBrowseAdapter({
    ensureSession: async ({ sid }) => state(sid),
    cleanupSession: async () => {},
    capture: async () => native,
    artifactResolver: createArtifactResolver({
      root,
      schemaRegistry: await loadSchemaRegistry(),
    }),
  });
  return executeSkill(
    "csm-browse",
    { input: { operation: "capture", binaryAcknowledged: true }, context, request },
    {
      handlers: createExecutorHandlers({ csmBrowseAdapter: adapter }),
      descriptor: { effects: ["browser-session", "workspace-write"] },
    },
  );
}

test("G107/browse-adapter-raw-file: a raw file descriptor is refused and says why", async (t) => {
  const result = await captureThroughResolver(t, false);
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.equal(result.failure.code, "invalid-artifact");
  assert.match(result.failure.message, /unsupported-format/);
  assert.match(result.failure.message, /binding must return[^.]*JSON artifact wrapper/);
});

test("G107/browse-adapter-raw-file: a wrapped capture completes", async (t) => {
  const result = await captureThroughResolver(t, true);
  assert.equal(result.status, "completed", JSON.stringify(result));
  assert.equal(result.evidence[0].source.path, "artifacts/capture.json");
});

test("X3-G201-1: a wrapper with a different artifactId is refused and told the rule", async (t) => {
  const result = await captureThroughResolver(t, true, { evidenceId: "evidence-other" });
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.equal(result.failure.code, "invalid-artifact");
  assert.match(result.failure.message, /identity-mismatch/);
  assert.ok(
    result.failure.message.includes(
      "artifactId must be art-<native runId without 'run-'>-<evidenceId without 'evidence-'> cut to 140 characters",
    ),
    result.failure.message,
  );
  assert.ok(
    result.failure.message.includes("sourceRunId the descriptor's runId"),
    result.failure.message,
  );
});

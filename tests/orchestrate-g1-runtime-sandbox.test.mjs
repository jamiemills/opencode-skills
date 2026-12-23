"use strict";

// Verified-sandbox runtime edges: mediated requests still in flight when the
// session ends, transport replies that are not responses, the response cap, the
// ledger row for a bad port, and a publisher that never settles. Docker is
// stubbed throughout.
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import test from "node:test";
import {
  createHttpForward,
  createVerifiedSandboxRuntime,
} from "../csm-orchestrate/lib/verified-sandbox-runtime.mjs";

const request = {
  parentRunId: "run-g1-parent",
  childRunId: "run-g1-child",
  invocationId: "invocation-g1",
  skill: "csm-scan",
  input: {},
};
const CREDENTIAL = ["cred", "value", "g1"].join("-");

const policyFor = (port, extra = {}) => ({
  schema: "csm-orchestrate-egress-policy/1",
  schemaRevision: 1,
  defaultAction: "deny",
  failMode: "blocked",
  entries: [{ host: "127.0.0.1", port, ...extra }],
  credentialInjections: [
    { host: "127.0.0.1", header: "Authorization", credentialRef: "credref-g1" },
  ],
});

const target = (port) => ({ host: "127.0.0.1", port, scheme: "http", method: "GET", path: "/" });

async function upstream(t, onRequest) {
  const seen = [];
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    seen.push(req.headers.authorization);
    onRequest(req, res);
  });
  server.on("connection", (socket) => sockets.add(socket));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  return { port: server.address().port, seen };
}

const switching = (_req, res) =>
  res.socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n");

async function until(condition) {
  for (let i = 0; i < 500 && !condition(); i += 1)
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(condition(), "condition not reached");
}

// A provider whose session is the given script; counts container stops.
function providerFor(session) {
  const state = { stops: 0, brokerScript: null };
  return {
    state,
    provider: {
      start: async ({ egress }) => {
        state.brokerScript = egress?.brokerScript ?? null;
        return { id: "cid-g1", egress: null };
      },
      session,
      stop: async () => {
        state.stops += 1;
      },
    },
  };
}

function runtimeFor(t, port, session, config = {}) {
  const stub = providerFor((options) => session(options, stub.state));
  const runtime = createVerifiedSandboxRuntime({
    enabled: true,
    workerSource: "export {};\n",
    provider: stub.provider,
    policy: policyFor(port),
    credentials: { "credref-g1": CREDENTIAL },
    dropCapturePoll: { attempts: 1 },
    ...config,
  });
  return { runtime, state: stub.state };
}

const relayConfig = { egressRelay: true, relayGateway: "127.0.0.1" };

// The worker writes a relay frame and reports done without reading the reply.
const relaySession = (port, seen) => {
  return async ({ onResponse }, state) => {
    const relayPort = Number(/127\.0\.0\.1[^0-9]+(\d{4,5})/.exec(state.brokerScript)?.[1]);
    const socket = net.connect(relayPort, "127.0.0.1");
    socket.on("error", () => undefined);
    socket.write(`${JSON.stringify({ id: 1, target: target(port) })}\n`);
    await until(() => seen.length === 1);
    await onResponse({ type: "done", output: "fin" });
    // The worker exits: its connection goes, the host's request does not.
    socket.destroy();
    return { exitCode: 0 };
  };
};

const rows = (result) => result.egress.records.map((r) => [r.decision, r.reasonCode]);

test("B-01b: a relayed request in flight at done is ledgered before the run completes", async (t) => {
  const { port, seen } = await upstream(t, (_req, res) => setTimeout(() => res.end("ok"), 300));
  const { runtime } = runtimeFor(t, port, relaySession(port, seen), relayConfig);
  const result = await runtime.invoke({ request });
  assert.equal(result.status, "completed", JSON.stringify(result));
  assert.deepEqual(seen, [CREDENTIAL]);
  assert.deepEqual(rows(result), [["allowed", "allowlist-match"]]);
  assert.equal(result.trust.reason, "anchored");
});

test("B-01b: a relayed request slower than the drain bound is aborted and ledgered", async (t) => {
  const { port, seen } = await upstream(t, () => {});
  const { runtime } = runtimeFor(t, port, relaySession(port, seen), {
    ...relayConfig,
    egressDrainTimeoutMs: 100,
  });
  const result = await runtime.invoke({ request });
  assert.equal(result.status, "completed", JSON.stringify(result));
  assert.deepEqual(rows(result), [["denied", "session-closed"]]);
});

test("B-01b: a session that times out with a request in flight still ledgers it", async (t) => {
  const { port, seen } = await upstream(t, () => {});
  const { runtime } = runtimeFor(
    t,
    port,
    async ({ onResponse }) => {
      void onResponse({ type: "egress", id: 1, target: target(port) });
      await until(() => seen.length === 1);
      return { timedOut: true };
    },
    { egressDrainTimeoutMs: 100 },
  );
  const result = await runtime.invoke({ request });
  assert.equal(result.failure.code, "sandbox-session-timeout");
  assert.deepEqual(rows(result), [["denied", "session-closed"]]);
});

for (const route of ["relay", "session"])
  test(
    `B-01b: a 101 reply on the ${route} route is refused and ledgered`,
    { timeout: 10_000 },
    async (t) => {
      const { port, seen } = await upstream(t, switching);
      const direct = async ({ onResponse }) => {
        await onResponse({ type: "egress", id: 1, target: target(port) });
        await onResponse({ type: "done", output: "fin" });
        return { exitCode: 0 };
      };
      const { runtime } =
        route === "relay"
          ? runtimeFor(t, port, relaySession(port, seen), relayConfig)
          : runtimeFor(t, port, direct);
      const started = Date.now();
      const result = await runtime.invoke({ request });
      assert.ok(Date.now() - started < 4000, "settled by the reply, not by the drain bound");
      assert.deepEqual(rows(result), [["denied", "forward-error"]]);
    },
  );

test(
  "B-01b: the forward transport rejects upgrade and CONNECT replies",
  { timeout: 10_000 },
  async (t) => {
    const { port } = await upstream(t, switching);
    const tunnel = net.createServer((socket) =>
      socket.once("data", () => socket.write("HTTP/1.1 200 Connection Established\r\n\r\n")),
    );
    await new Promise((resolve) => tunnel.listen(0, "127.0.0.1", resolve));
    t.after(() => tunnel.close());
    const forward = createHttpForward();
    for (const [method, to] of [
      ["GET", port],
      ["CONNECT", tunnel.address().port],
    ]) {
      const signal = AbortSignal.timeout(3000);
      await assert.rejects(forward({ target: target(to), method, signal }), /refused an HTTP/);
    }
  },
);

test(
  "FU-018: the forward transport rejects a 101 reply that carries no Upgrade header",
  { timeout: 10_000 },
  async (t) => {
    const { port } = await upstream(t, (_req, res) =>
      res.socket.write("HTTP/1.1 101 Switching Protocols\r\nContent-Length: 0\r\n\r\n"),
    );
    const signal = AbortSignal.timeout(3000);
    await assert.rejects(
      createHttpForward()({ target: target(port), signal }),
      /refused an HTTP 101 reply/,
    );
  },
);

test("B-01b: a relayed request that cannot be recorded fails the run", async (t) => {
  const seen = [];
  const { runtime } = runtimeFor(t, 9, relaySession(9, seen), {
    ...relayConfig,
    brokerFactory: undefined,
    ledger: {
      append() {
        throw new Error("ledger append failed");
      },
    },
    forward: async () => {
      seen.push(1);
      await new Promise((resolve) => setTimeout(resolve, 200));
      return { status: 200 };
    },
  });
  const result = await runtime.invoke({ request });
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.equal(result.failure.code, "sandbox-broker-error");
  assert.equal(result.childReceipt, undefined);
});

test("B-01b: closing the relay does not wait for a peer that stays connected", async (t) => {
  const { createEgressBrokerRelayServer } =
    await import("../csm-orchestrate/lib/egress-broker.mjs");
  const relay = await createEgressBrokerRelayServer({ listener: { handle: async () => ({}) } });
  const socket = net.connect(relay.port, relay.host);
  socket.on("error", () => undefined);
  t.after(() => socket.destroy());
  await until(() => relay.connections.length === 1);
  const closed = await Promise.race([
    relay.close().then(() => true),
    new Promise((resolve) => setTimeout(resolve, 2000, false).unref()),
  ]);
  assert.equal(closed, true);
});

test("W05: the response cap is the smaller of the factory and request limits", async (t) => {
  let written = 0;
  const { port } = await upstream(t, (_req, res) => {
    const write = () => {
      if (res.destroyed) return;
      written += 1;
      res.write("x".repeat(64), () => setTimeout(write, 5));
    };
    write();
  });
  const signal = AbortSignal.timeout(3000);
  for (const [factory, perRequest] of [
    [1_000_000, 100],
    [100, 1_000_000],
    [null, 0],
  ]) {
    const forward = createHttpForward({ maxBytes: factory });
    await assert.rejects(forward({ target: target(port), maxResponseBytes: perRequest, signal }), {
      code: "max-bytes-exceeded",
    });
  }
  assert.ok(written > 0);
});

test("W05: a response cap hit is ledgered as max-bytes-exceeded", async (t) => {
  const { port } = await upstream(t, (_req, res) => res.end("x".repeat(4096)));
  for (const config of [{ policy: policyFor(port, { maxBytes: 100 }) }, { forwardMaxBytes: 100 }]) {
    const { runtime } = runtimeFor(
      t,
      port,
      async ({ onResponse }) => {
        await onResponse({ type: "egress", id: 1, target: target(port) });
        await onResponse({ type: "done" });
        return { exitCode: 0 };
      },
      config,
    );
    const result = await runtime.invoke({ request });
    assert.deepEqual(rows(result), [["denied", "max-bytes-exceeded"]]);
  }
});

test("X-Ba-3: a bad port on the session path leaves one invalid-target row", async (t) => {
  const forwarded = [];
  const { runtime } = runtimeFor(
    t,
    443,
    async ({ onResponse }) => {
      await onResponse({ type: "egress", id: 1, target: { host: "127.0.0.1", port: "44x" } });
      await onResponse({ type: "done" });
      return { exitCode: 0 };
    },
    { forward: async (sent) => forwarded.push(sent) },
  );
  const result = await runtime.invoke({ request });
  assert.deepEqual(forwarded, []);
  assert.deepEqual(rows(result), [["denied", "invalid-target"]]);
  assert.equal(result.egress.decisions[0].reasonCode, "invalid-target");
});

const published = async (t, config, options) => {
  const { runtime, state } = runtimeFor(
    t,
    443,
    async ({ onResponse }) => {
      await onResponse({ type: "done", output: { ok: true } });
      return { exitCode: 0 };
    },
    config,
  );
  let timer = null;
  const hung = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ status: "still-pending" }), 4000);
  });
  const result = await Promise.race([runtime.invoke({ request }, options), hung]);
  clearTimeout(timer);
  return { result, state };
};

for (const [name, config, options] of [
  ["abort", {}, () => ({ signal: AbortSignal.timeout(200) })],
  ["time limit", { publishTimeoutMs: 200 }, () => ({})],
])
  test(`X-Bb-2: a publisher that never settles is ended by the ${name}`, async (t) => {
    let given = null;
    const publishOutput = ({ signal }) => {
      given = signal;
      return new Promise(() => {});
    };
    const { result, state } = await published(t, { ...config, publishOutput }, options());
    assert.equal(result.status, "failed", JSON.stringify(result));
    assert.equal(result.failure.code, "sandbox-publication-failed");
    assert.equal(result.childReceipt, undefined);
    assert.equal(given?.aborted, true);
    assert.equal(state.stops, 1, "the worker is stopped");
  });

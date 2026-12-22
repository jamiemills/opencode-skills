"use strict";

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadSchemaRegistry } from "../lib/schema-runtime/index.mjs";
import {
  createEgressBroker,
  createEgressBrokerListener,
  createEgressBrokerRelayServer,
  createEgressLedger,
  verifyEgressChain,
} from "../csm-orchestrate/lib/egress-broker.mjs";
import {
  createEgressNetworkEnforcer,
  generateRelayBrokerScript,
} from "../csm-orchestrate/lib/egress-network.mjs";
import { createHttpForward } from "../csm-orchestrate/lib/verified-sandbox-runtime.mjs";

const registry = await loadSchemaRegistry();
const KEY = "rr-egress-host-key";
const RUN_ID = "run-rr-egress";
const newLedger = (options = {}) => createEgressLedger({ runId: RUN_ID, key: KEY, ...options });

const policyFor = (entry) => ({
  defaultAction: "deny",
  failMode: "blocked",
  entries: [entry],
  credentialInjections: [
    { host: entry.host, header: "Authorization", credentialRef: "credref-rr" },
  ],
});

function setup({ entry = {}, forward } = {}) {
  const forwarded = [];
  const ledger = newLedger();
  const listener = createEgressBrokerListener({
    policy: policyFor({ host: "api.example", port: 443, ...entry }),
    ledger,
    credentials: { "credref-rr": "opaque-value" },
    forward: async (request) => {
      forwarded.push(request);
      return forward ? forward(request) : { status: 200, body: "ok" };
    },
  });
  return { listener, ledger, forwarded };
}

const assertSchema = (record) => {
  const result = registry.validate("csm-orchestrate-egress-event/1", record);
  assert.equal(result.valid, true, JSON.stringify(result.errors));
};

test("B-01: a string port is normalised and the forwarded request is ledgered", async () => {
  const { listener, ledger, forwarded } = setup();
  const result = await listener.handle({ target: { host: "api.example", port: "443" } });
  assert.equal(result.decision, "allowed");
  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0].target.port, 443);
  assert.equal(ledger.length(), 1);
  assert.equal(ledger.records()[0].targetPort, 443);
  assertSchema(ledger.records()[0]);
});

test("B-01: an untypable target is denied before forwarding and still ledgered", async () => {
  const bad = [
    { host: "api.example", port: [443] },
    { host: "api.example", port: "0x1bb" },
    { host: "api.example", port: " 443" },
    { host: "api.example", port: 443.5 },
    { host: ["api.example"], port: 443 },
    { host: "api.example", port: 443, path: Number.POSITIVE_INFINITY },
    { host: "api.example", port: 443, method: ["GET"] },
    { host: "api.example", port: 443, scheme: { toString: () => "https" } },
  ];
  for (const target of bad) {
    const { listener, ledger, forwarded } = setup();
    const result = await listener.handle({ target });
    const label = JSON.stringify(target);
    assert.equal(result.decision, "denied", label);
    assert.equal(result.reasonCode, "invalid-target", label);
    assert.equal(forwarded.length, 0, label);
    assert.equal(ledger.length(), 1, label);
    assertSchema(ledger.records()[0]);
  }
});

test("B-04: maxBytes is enforced on the real request body, not the declared size", async () => {
  const { listener, ledger, forwarded } = setup({ entry: { maxBytes: 10 } });
  const result = await listener.handle({
    target: { host: "api.example", port: 443, method: "POST", bytesIn: 0, bytesOut: 0 },
    body: "A".repeat(100000),
  });
  assert.equal(result.decision, "denied");
  assert.equal(result.reasonCode, "max-bytes-exceeded");
  assert.equal(forwarded.length, 0);
  assert.equal(ledger.records()[0].bytesOut, 100000);
});

test("B-04: an oversized response is withheld and both directions are measured", async () => {
  const { listener, ledger } = setup({
    entry: { maxBytes: 10 },
    forward: () => ({ status: 200, body: "R".repeat(20) }),
  });
  const result = await listener.handle({
    target: { host: "api.example", port: 443, method: "POST" },
    body: "abc",
  });
  assert.equal(result.decision, "denied");
  assert.equal(result.reasonCode, "max-bytes-exceeded");
  assert.equal(result.upstream, null);
  assert.equal(ledger.records()[0].bytesOut, 3);
  assert.equal(ledger.records()[0].bytesIn, 20);
});

test("B-04: a body that cannot be measured is refused", async () => {
  const { listener, forwarded } = setup({ entry: { maxBytes: 10 } });
  const result = await listener.handle({
    target: { host: "api.example", port: 443 },
    body: { blob: "A".repeat(100) },
  });
  assert.equal(result.decision, "denied");
  assert.equal(forwarded.length, 0);
});

async function withUpstream(run) {
  const seen = [];
  const server = http.createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      seen.push({ url: request.url, headers: request.headers, body });
      response.end("ok");
    });
  });
  server.on("clientError", (_error, socket) => socket.destroy());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const ledger = newLedger();
  const listener = createEgressBrokerListener({
    policy: policyFor({ host: "127.0.0.1", port, scheme: "http" }),
    ledger,
    credentials: { "credref-rr": "opaque-value" },
    forward: createHttpForward(),
  });
  try {
    await run({ listener, port, seen });
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

test("B-05: a worker cannot choose the upstream virtual host", async () => {
  await withUpstream(async ({ listener, port, seen }) => {
    const target = { host: "127.0.0.1", port, scheme: "http" };
    await listener.handle({
      target,
      headers: {
        HoSt: "attacker-tenant.example.net",
        authorization: "worker-value",
        accept: "a/b",
      },
    });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].headers.host, `127.0.0.1:${port}`);
    assert.equal(seen[0].headers.authorization, "opaque-value");
    assert.equal(seen[0].headers.accept, "a/b");

    // absolute-form request targets override Host at the upstream.
    const absolute = await listener.handle({
      target: { ...target, path: "http://attacker-tenant.example.net/x" },
    });
    assert.equal(absolute.decision, "denied");
    assert.equal(seen.length, 1);
  });
});

test("B-05: a worker cannot smuggle a second request through body framing", async () => {
  await withUpstream(async ({ listener, port, seen }) => {
    const smuggled = "GET /x HTTP/1.1\r\nHost: attacker-tenant.example.net\r\n\r\n";
    for (const [method, headers] of [
      ["POST", { "Content-Length": "0" }],
      ["GET", {}],
    ]) {
      await listener.handle({
        target: { host: "127.0.0.1", port, scheme: "http", method },
        headers,
        body: smuggled,
      });
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(
      seen.map((request) => request.url),
      ["/", "/"],
    );
    for (const request of seen) assert.equal(request.body, smuggled);
  });
});

function fakeDocker({ workers }) {
  const removed = [];
  const run = async (_docker, args) => {
    if (args[0] === "rm") removed.push(args.at(-1));
    if (args[0] === "inspect") {
      const worker = args.at(-1);
      if (worker.startsWith("csm-drop-reader-")) return { code: 0, stdout: "true\n", stderr: "" };
      const networks = workers[worker];
      if (!networks) return { code: 1, stdout: "", stderr: `Error: No such object: ${worker}` };
      return { code: 0, stdout: `true ${networks.join(" ")} \n`, stderr: "" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  return { run, removed };
}

test("B-14: teardown of one invocation keeps another worker's drop capture", async () => {
  const workers = { A: ["net-A"], B: ["net-B"], C: ["net-C"] };
  const docker = fakeDocker({ workers });
  const enforcer = createEgressNetworkEnforcer({ run: docker.run });
  const readers = {};
  for (const workerId of ["A", "B", "C"])
    readers[workerId] = (await enforcer.provisionDropLogging({ workerId })).readerName;

  delete workers.C; // removed without removeDropLogging: still reaped
  await enforcer.teardown({ network: "net-A", egressNetwork: "egr-A", brokerName: "broker-A" });

  const collected = await enforcer.collectDrops({ workerId: "B" });
  assert.equal(collected.degraded, false, collected.reason);
  assert.ok(docker.removed.includes(readers.A), "the torn-down worker's reader is reaped");
  assert.ok(docker.removed.includes(readers.C), "an orphaned reader is reaped");
  assert.ok(!docker.removed.includes(readers.B));

  await enforcer.teardown();
  assert.ok(docker.removed.includes(readers.B), "a full teardown reaps every reader");
});

test("B-16: a torn ledger tail is repaired so later appends stay loadable", () => {
  const dir = mkdtempSync(join(tmpdir(), "rr-egress-"));
  try {
    const filePath = join(dir, "chain.jsonl");
    const row = { decision: "denied", targetHost: "a.example", targetPort: 1 };
    newLedger({ filePath }).append(row);
    appendFileSync(filePath, '{"schema":"csm-orch');
    newLedger({ filePath }).append(row);
    const reloaded = newLedger({ filePath });
    assert.equal(reloaded.length(), 2);
    assert.equal(reloaded.verify().valid, true);

    // A complete record that only lost its newline is evidence: keep it.
    writeFileSync(filePath, readFileSync(filePath, "utf8").slice(0, -1));
    newLedger({ filePath }).append(row);
    assert.equal(newLedger({ filePath }).length(), 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const exchange = (port, payload) =>
  new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1");
    let buffer = "";
    socket.setTimeout(5000, () => {
      socket.destroy();
      reject(new Error("no relay response"));
    });
    socket.on("connect", () => socket.write(payload));
    socket.on("data", (chunk) => {
      buffer += chunk;
      if (!buffer.includes("\n")) return;
      socket.destroy();
      resolve(JSON.parse(buffer.slice(0, buffer.indexOf("\n"))));
    });
    socket.on("error", reject);
    socket.on("close", () => resolve(null));
  });

const freePort = () =>
  new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

async function connectWhenListening(port, payload) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await exchange(port, payload);
    } catch (error) {
      if (error.code !== "ECONNREFUSED" || attempt > 100) throw error;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
}

test("B-18: a non-loopback relay only serves the generated broker relay", async () => {
  const { listener, forwarded } = setup();
  const relay = await createEgressBrokerRelayServer({ listener, host: "0.0.0.0" });
  const frame = `${JSON.stringify({ id: "1", target: { host: "api.example", port: 443 } })}\n`;
  let child = null;
  try {
    const stranger = await exchange(relay.port, frame);
    assert.notEqual(stranger?.decision, "allowed");
    const guesser = await exchange(relay.port, `CSM_EGRESS_RELAY_AUTH guess\n${frame}`);
    assert.notEqual(guesser?.decision, "allowed");
    assert.equal(forwarded.length, 0);

    const listenPort = await freePort();
    child = spawn(process.execPath, [
      "-e",
      generateRelayBrokerScript({ relayHost: relay.host, relayPort: relay.port, listenPort }),
    ]);
    const mediated = await connectWhenListening(listenPort, frame);
    assert.equal(mediated.decision, "allowed");
    assert.equal(forwarded.length, 1);
  } finally {
    child?.kill("SIGKILL");
    await relay.close();
  }
});

test("J-07: deleting or reordering a middle record breaks the chain", () => {
  const ledger = newLedger();
  for (const targetHost of ["a.example", "b.example", "c.example", "d.example"])
    ledger.append({ decision: "allowed", targetHost, targetPort: 443 });
  const records = ledger.records();
  assert.equal(verifyEgressChain(records, KEY).valid, true);
  const deleted = records.toSpliced(1, 1);
  assert.deepEqual(verifyEgressChain(deleted, KEY), { valid: false, at: 2, why: "previousHash" });
  const reordered = [records[0], records[2], records[1], records[3]];
  assert.deepEqual(verifyEgressChain(reordered, KEY), { valid: false, at: 2, why: "previousHash" });
});

test("B-01: the broker's own decide/record path normalises a string port", () => {
  const ledger = newLedger();
  const broker = createEgressBroker({
    policy: { ...policyFor({ host: "api.example", port: 443 }), credentialInjections: [] },
    ledger,
  });
  const target = { host: "api.example", port: "443" };
  broker.record(broker.decide(target), target);
  assert.equal(ledger.records()[0].targetPort, 443);
});

// Node answers a CONNECT with a 'connect' event, never 'response', so a forwarded
// CONNECT would carry the credential and never be ledgered.
test("B-01: CONNECT is denied before forwarding and still ledgered", async () => {
  for (const method of ["CONNECT", "connect", "CoNnEcT"]) {
    const { listener, ledger, forwarded } = setup();
    const result = await listener.handle({
      target: { host: "api.example", port: 443, method, path: "/x" },
    });
    assert.equal(result.decision, "denied", method);
    assert.equal(result.reasonCode, "invalid-target", method);
    assert.equal(forwarded.length, 0, method);
    assert.equal(ledger.length(), 1, method);
    assertSchema(ledger.records()[0]);
  }
});

test("B-01: the timeout budget holds against a transport that ignores the abort", async () => {
  const { listener, ledger } = setup({
    entry: { timeoutMs: 50 },
    forward: () => new Promise(() => {}),
  });
  let guard = null;
  const result = await Promise.race([
    listener.handle({ target: { host: "api.example", port: 443 } }),
    new Promise((resolve) => {
      guard = setTimeout(() => resolve({ decision: "never settled" }), 2000);
    }),
  ]);
  clearTimeout(guard);
  assert.equal(result.decision, "denied");
  assert.equal(result.reasonCode, "timeout-exceeded");
  assert.equal(ledger.length(), 1);
  assertSchema(ledger.records()[0]);
});

// latencyMs, bytes and attempt come from the worker; every row must still validate.
for (const [label, sent, recorded] of [
  ["a fraction", 1.5, 2],
  ["a negative number", -1, null],
  ["NaN", Number.NaN, null],
  ["Infinity", Number.POSITIVE_INFINITY, null],
  ["a string", "7", null],
])
  test(`X-XREQ1-3: ${label} from the worker leaves a valid row`, async () => {
    for (const [host, decision] of [
      ["no.example", "denied"],
      ["api.example", "allowed"],
    ]) {
      const { listener, ledger } = setup();
      const numbers = { latencyMs: sent, bytesIn: sent, bytesOut: sent };
      await listener.handle({ target: { host, port: 443, ...numbers }, ...numbers }, {});
      const [row] = ledger.records();
      assert.equal(row.decision, decision);
      assert.equal(row.latencyMs === null || Number.isInteger(row.latencyMs), true);
      assertSchema(row);
    }
    const ledger = newLedger();
    const broker = createEgressBroker({
      policy: { ...policyFor({ host: "api.example", port: 443 }), credentialInjections: [] },
      ledger,
    });
    for (const host of ["no.example", "api.example"]) {
      const target = { host, port: 443, latencyMs: sent, bytesIn: sent };
      broker.record(broker.decide(target), target, { attempt: sent, taskId: 3 });
    }
    for (const row of ledger.records()) {
      assert.equal(row.latencyMs, recorded);
      assert.equal(row.bytesIn, recorded);
      assert.equal(row.attempt, recorded ?? 0);
      assertSchema(row);
    }
  });

test("X-XREQ1-3: rounding the row does not loosen the latency budget", () => {
  const ledger = newLedger();
  const broker = createEgressBroker({
    policy: {
      ...policyFor({ host: "api.example", port: 443, timeoutMs: 1 }),
      credentialInjections: [],
    },
    ledger,
  });
  const target = { host: "api.example", port: 443, latencyMs: 1.2 };
  broker.record(broker.decide(target), target);
  const [row] = ledger.records();
  assert.equal(row.decision, "denied");
  assert.equal(row.latencyMs, 2);
  assertSchema(row);
});

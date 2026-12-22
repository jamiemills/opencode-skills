import assert from "node:assert/strict";
import test from "node:test";

import { createDecisionAdapter } from "../csm-orchestrate/lib/decision-adapter/index.mjs";
import { createConsultSeam } from "../csm-orchestrate/lib/decision-adapter/consult.mjs";
import { createDecisionService } from "../csm-orchestrate/lib/decision-adapter/service.mjs";
import { listDecisionPoints } from "../csm-orchestrate/lib/decision-adapter/points.mjs";
import { guardRouteDecision } from "../csm-orchestrate/lib/phase-compiler.mjs";

// Secret-shaped fixtures are assembled at runtime so no literal is committed.
const KEY = ["sk", "live", "abcdef0123456789"].join("-");
const OTHER = ["sk", "live", "zzzzzzzzzzzzzzzz"].join("-");
const OPAQUE = "opaque-value-" + "q".repeat(12);

function recorder({ cost } = {}) {
  const sent = [];
  const usage = cost === undefined ? {} : { cost };
  const transport = {
    providerId: "stub",
    send: async (input) => {
      sent.push(input);
      const answers = Object.fromEntries(
        Object.keys(input.questions).map((id) => [id, { answer: "x" }]),
      );
      return { ok: true, decision: { answer: "x", usage, answers } };
    },
  };
  return { sent, transport };
}

const adapterFor = (transport, extra = {}) =>
  createDecisionAdapter({ mode: "live", transport, env: {}, ...extra });

const pointIds = (count) =>
  listDecisionPoints()
    .slice(0, count)
    .map((point) => point.id ?? point);

test("B-19 route-classification offers candidate skills and a conforming answer applies", async () => {
  const sent = [];
  const transport = {
    providerId: "stub",
    send: async (input) => {
      sent.push(input);
      const options = Object.keys(input.questions["route-classification"].criteria);
      return { ok: true, decision: { answer: options[0], usage: {} } };
    },
  };
  const candidates = ["csm-build", "csm-scan"];
  const decision = await adapterFor(transport).decide("route-classification", {
    request: "route this",
    deterministicRoutes: [],
    candidates,
  });
  const options = Object.keys(sent[0].questions["route-classification"].criteria);
  assert.deepEqual(options, [...candidates, "none"]);
  const guard = guardRouteDecision([], decision, { selectableSkills: new Set(candidates) });
  assert.equal(guard.applied, true);
  assert.deepEqual(guard.routes, ["csm-build"]);
  assert.equal(
    guardRouteDecision([], { answer: "none" }, { selectableSkills: new Set(candidates) }).applied,
    false,
  );

  await adapterFor(transport).decideBatch(["route-classification"], { candidates });
  assert.deepEqual(Object.keys(sent[1].questions["route-classification"].criteria), options);
});

const secretState = () => ({
  note: `curl -H "Authorization: Bearer ${KEY}"`,
  prompt: `use key ${KEY}`,
  auth: OPAQUE,
  apiKey: OTHER,
  accessToken: OPAQUE,
});

function assertClean(value) {
  const wire = JSON.stringify(value);
  for (const secret of [KEY, OTHER, OPAQUE]) assert.equal(wire.includes(secret), false, wire);
}

test("B-20 consult redacts secrets inside strings and under auth keys", async () => {
  const seen = [];
  const seam = createConsultSeam({
    adapter: {
      decideBatch: async (_ids, state) => {
        seen.push(state);
        return {};
      },
    },
  });
  await seam.consultPoints(["trace-emission-verdict"], secretState());
  assertClean(seen[0]);
});

test("B-20 the adapter redacts state on decide, shadow and decideBatch", async () => {
  const { sent, transport } = recorder();
  const adapter = adapterFor(transport);
  const state = secretState();
  await adapter.decide("route-classification", state);
  await adapter.shadow("spike-candidacy", state);
  await adapter.decideBatch(["trace-emission-verdict"], state);
  assert.equal(sent.length, 3);
  for (const input of sent) assertClean(input);
  assert.equal(state.apiKey, OTHER, "caller state is not mutated");
});

test("B-20 AWS key ids and Basic authorization inside strings are redacted", async () => {
  const { sent, transport } = recorder();
  const awsId = ["AK", "IA", "Q7".repeat(8)].join("");
  const basic = Buffer.from(`user:${"p".repeat(16)}`).toString("base64");
  await adapterFor(transport).decide("route-classification", {
    log: `aws_access_key_id=${awsId}`,
    header: `Authorization: Basic ${basic}`,
    json: `{"authorization": "Basic ${basic}"}`,
    prose: "Basic understanding of authorization",
    pair: ["Authorization", `Basic ${basic}`],
    escaped: JSON.stringify(JSON.stringify({ Authorization: `Basic ${basic}` })),
  });
  const wire = JSON.stringify(sent[0]);
  assert.equal(wire.includes(awsId), false, wire);
  assert.equal(wire.includes(basic), false, wire);
  assert.ok(wire.includes("Basic understanding of authorization"), wire);
});

test("B-20 environment secret literals never reach the provider", async () => {
  const { sent, transport } = recorder();
  const adapter = createDecisionAdapter({
    mode: "live",
    transport,
    env: { SOME_SERVICE_TOKEN: OPAQUE },
  });
  await adapter.decide("route-classification", `echo ${OPAQUE}`);
  assertClean(sent[0]);
});

test("B-21 decideBatch enforces maxStateBytes like decide", async () => {
  const { sent, transport } = recorder();
  const adapter = adapterFor(transport, { maxStateBytes: 100 });
  const advice = await adapter.decideBatch(pointIds(2), { big: "A".repeat(10_000) });
  assert.equal(sent.length, 0);
  assert.deepEqual(Object.values(advice), [null, null]);
  assert.equal(adapter.stats().failures[0].class, "payload_too_large");
});

test("B-21 decideBatch discards a result whose cost exceeds maxCost", async () => {
  const { transport } = recorder({ cost: 50 });
  const adapter = adapterFor(transport, { maxCost: 1 });
  const advice = await adapter.decideBatch(pointIds(2), {});
  assert.deepEqual(Object.values(advice), [null, null]);
  assert.equal(adapter.stats().succeeded, 0);
});

test("B-21 the budget guard caps calls within one consult and counts a batch cost once", async () => {
  const capped = createDecisionService({
    adapter: adapterFor(recorder({ cost: 0.1 }).transport),
    budget: { maxCalls: 1 },
    env: {},
  });
  const advice = await capped.consult(pointIds(4), {});
  assert.equal(Object.keys(advice).length, 1);
  assert.equal(capped.budget().calls, 1);

  const open = createDecisionService({
    adapter: adapterFor(recorder({ cost: 0.1 }).transport),
    env: {},
  });
  await open.consult(pointIds(4), {});
  assert.equal(open.budget().cost, 0.1);
});

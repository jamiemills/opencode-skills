"use strict";

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BudgetError,
  LiveModeRefusedError,
  createProposer,
  screenProposals,
  stable,
} from "../lib/llm/index.mjs";
import { proposalRequest } from "./fixtures/llm-stub.mjs";

test("stub proposer is deterministic, bounded, diverse, redacted, and deduplicated", async () => {
  const proposer = createProposer();
  const first = await proposer.propose(proposalRequest());
  const second = await proposer.propose(proposalRequest());
  assert.deepEqual(first, second);
  assert.equal(first.proposals.length, 5);
  assert.equal(new Set(first.proposals.map((item) => item.family)).size, 5);
  assert.equal(
    first.proposals.every((item) => item.provenance.redacted),
    true,
  );
  assert.equal(first.advisory, true);
});

test("proposal ceiling, screening hooks, and live refusal are fail-closed", async () => {
  await assert.rejects(
    () => createProposer().propose({ ...proposalRequest(), maxProposals: 51 }),
    RangeError,
  );
  const result = screenProposals(
    [
      { id: "ok", content: "x" },
      { id: "bad", content: "x" },
    ],
    [(item) => item.id === "ok" || "policy"],
  );
  assert.equal(result.accepted.length, 1);
  assert.equal(result.rejected[0].reason, "policy");
  assert.throws(() => createProposer({ mode: "live" }), LiveModeRefusedError);
  await assert.rejects(
    () =>
      createProposer({
        transport: () => {
          throw new Error("retry");
        },
        limits: { maxRetries: 1 },
      }).propose(proposalRequest()),
    /retry/,
  );
  await assert.rejects(
    () => createProposer({ limits: { maxInputBytes: 1 } }).propose(proposalRequest()),
    BudgetError,
  );
});

const propose = async (contents) => {
  const proposer = createProposer({ transport: () => contents.map((content) => ({ content })) });
  const { proposals } = await proposer.propose({ id: "q", content: "c", maxProposals: 50 });
  return proposals.map((item) => item.content);
};

test("I-32 only absolute paths are redacted, so proposals stay distinct", async () => {
  const relative = [
    "use a/b split",
    "use a/c split",
    "use ratio 1/2",
    "use ratio 1/3",
    "divide (a+b)/2",
    "divide (a+b)/3",
    "edit ./src/x.mjs",
    "edit ../src/y.mjs",
    "see https://example.com/one",
  ];
  assert.deepEqual(await propose(relative), relative);
  const redacted = "[PATH_REDACTED]";
  for (const [input, expected] of [
    ["read /Users/jane/key", `read ${redacted}`],
    ["read /home/jane/key", `read ${redacted}`],
    ["path=/data/x", `path=${redacted}`],
    ["(see:/opt/x/y", `(see:${redacted}`],
    ['"/srv/a/b"', `"${redacted}`],
    ["log-/Users/jane/key", `log-${redacted}`],
    ["a)/home/jane/key", `a)${redacted}`],
    ["file:///Users/jane/key", `file://${redacted}`],
    ["gcc -I/home/jane/include", `gcc -I${redacted}`],
    ["open C:\\Users\\jane\\key", `open ${redacted}`],
    ["open C:/Users/jane/key", `open ${redacted}`],
    ["open \\\\host\\share\\key", `open ${redacted}`],
    ["open //host/share/key", `open ${redacted}`],
    ["~/notes/key", `~${redacted}`],
  ])
    assert.deepEqual(await propose([input]), [expected], input);
  // FU-088: the mark that glues an unknown root to a word decides which it is.
  const left = Array.from("%)-./<\\]_}", (mark) => `tag${mark}/data/k`);
  assert.deepEqual(await propose(left), left);
  for (const mark of "!\"#$&'(*+,:;=>?@[^`{|~")
    assert.deepEqual(await propose([`tag${mark}/data/k`]), [`tag${mark}${redacted}`], mark);
});

test("X-Ib-2 proposals that differ only in a redacted part are both kept", async () => {
  const routes = ["cache GET /api/users", "cache GET /api/orders"];
  const proposer = createProposer({
    transport: () =>
      [...routes, `  ${routes[0].toUpperCase()} `, routes[1]].map((content) => ({ content })),
  });
  const result = await proposer.propose({ id: "q", content: "c" });
  assert.deepEqual(
    result.proposals.map((item) => item.content),
    ["cache GET [PATH_REDACTED]", "cache GET [PATH_REDACTED]"],
  );
  assert.equal(new Set(result.proposals.map((item) => item.id)).size, 2);
  const emitted = JSON.stringify(result);
  for (const route of routes)
    for (const secret of ["/api/", stable(route), stable(route.toLowerCase())])
      assert.equal(emitted.includes(secret), false, secret);
});

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  parseSignalCommand,
  reconcilePlan,
  splitCommand,
} from "../../scripts/completion/reconcile.mjs";

test("parseSignalCommand extracts the backticked command", () => {
  assert.equal(
    parseSignalCommand("`node --test tests/x.test.mjs` exits 0."),
    "node --test tests/x.test.mjs",
  );
});

test("reconcilePlan marks complete only when the signal exits 0", () => {
  const plan = {
    planId: "demo",
    tasks: [
      { taskId: "T001", title: "a", acceptanceSignal: "`cmd-a` exits 0." },
      { taskId: "T002", title: "b", acceptanceSignal: "`cmd-b` exits 0." },
      { taskId: "T003", title: "c", acceptanceSignal: "`cmd-c` exits 0." },
    ],
  };
  const results = { "cmd-a": { ok: true, code: 0 }, "cmd-b": { ok: false, code: 1 } };
  const ledger = reconcilePlan({
    plan,
    runSignal: (command) => results[command] ?? { ok: false, code: null },
    sampledAt: "2026-09-27T00:00:00.000Z",
  });
  assert.equal(ledger.total, 3);
  assert.equal(ledger.complete, 1);
  assert.equal(ledger.pending, 2);
  assert.deepEqual(
    ledger.tasks.map((task) => task.status),
    ["complete", "pending", "pending"],
  );
  assert.equal(ledger.tasks[0].exitCode, 0);
});

test("splitCommand parses argv without a shell and rejects metacharacters", () => {
  assert.deepEqual(splitCommand("node --test a.test.mjs").args, ["--test", "a.test.mjs"]);
  assert.equal(splitCommand("CSM_X=1 node --test a").env.CSM_X, "1");
  assert.throws(() => splitCommand("node --test a; rm -rf /"), /unsafe/);
});

test("a passing signal whose dependencies are incomplete is blocked-deps", () => {
  const plan = {
    planId: "dep",
    tasks: [
      { taskId: "T001", ordinal: 1, acceptanceSignal: "`cmd-a` exits 0.", dependsOn: [] },
      { taskId: "T002", ordinal: 2, acceptanceSignal: "`cmd-b` exits 0.", dependsOn: ["T001"] },
    ],
  };
  const ledger = reconcilePlan({
    plan,
    runSignal: (command) => (command === "cmd-b" ? { ok: true, code: 0 } : { ok: false, code: 1 }),
    sampledAt: "2026-09-27T00:00:00.000Z",
  });
  assert.equal(ledger.tasks[0].status, "pending");
  assert.equal(ledger.tasks[1].status, "blocked-deps");
});

test("a skipped test is partial, not complete", () => {
  const plan = {
    planId: "skip",
    tasks: [{ taskId: "T001", ordinal: 1, acceptanceSignal: "`cmd-a` exits 0.", dependsOn: [] }],
  };
  const ledger = reconcilePlan({ plan, runSignal: () => ({ ok: true, code: 0, skipped: true }) });
  assert.equal(ledger.tasks[0].status, "partial");
});

test("E-18b: a plan signal cannot choose an arbitrary binary or inline code", () => {
  for (const command of [
    "rm -rf /some/dir",
    "sh script.sh",
    "curl http://example.test",
    "node -e process.exit",
    "node --import ./evil.mjs a.mjs",
    "node --test --require ./evil.cjs a.test.mjs",
    "node /tmp/evil.mjs",
    "node ../evil.mjs",
    "make -f /tmp/evil.mk",
    "make test SHELL=/tmp/evil",
    "rg --pre ./evil pattern",
    "NODE_OPTIONS=--require=./evil.cjs node --test a.test.mjs",
  ])
    assert.throws(() => splitCommand(command), /refused|unsafe/, command);
  for (const command of [
    "node --test --test-concurrency=1 tests/a.test.mjs tests/b.test.mjs",
    "node scripts/verify-completion.mjs --ci-green --sha HEAD",
    "CSM_DECISION_LIVE_PARITY=1 node --test tests/a.test.mjs",
    "make test-contracts",
    "test -f docs/context-management.md",
    'rg -q "16k tokens" csm-review/SKILL.md',
  ])
    assert.doesNotThrow(() => splitCommand(command), command);
});

test("E-18b: the with-node22 wrapper cannot launch what a signal may not name", () => {
  const wrap = "node scripts/with-node22.mjs --exec";
  for (const command of [
    `${wrap} rm /some/file`,
    `${wrap} sh script.sh`,
    `${wrap} node -e process.exit`,
    `${wrap} env NODE_OPTIONS=--require=./evil.cjs node --test a.test.mjs`,
    `${wrap} env rm file`,
    `${wrap} env`,
    `${wrap}`,
    `${wrap} node scripts/with-node22.mjs --exec rm file`,
    "node ./scripts/with-node22.mjs --exec rm file",
    "node scripts//With-Node22.mjs --exec rm file",
  ])
    assert.throws(() => splitCommand(command), /refused/, command);
  for (const command of [
    `${wrap} node --test --test-concurrency=1 tests/a.test.mjs`,
    `${wrap} make test-contracts`,
    `${wrap} env CSM_BROWSE_E2E_REQUIRE=1 make test-e2e-required`,
    "node scripts/with-node22.mjs --print",
  ])
    assert.doesNotThrow(() => splitCommand(command), command);
});

const task = (taskId, ordinal, dependsOn) => ({
  taskId,
  ordinal,
  dependsOn,
  acceptanceSignal: "`cmd-a` exits 0.",
});

test("E-18b: tasks in or behind a dependency cycle are never complete", () => {
  const ledger = reconcilePlan({
    plan: {
      planId: "loop",
      tasks: [
        task("T001", 1, ["T002"]),
        task("T002", 2, ["T001"]),
        task("T003", 3, ["T003"]),
        task("T004", 4, ["T002"]),
        task("T005", 5, []),
        task("T006", 6, ["T005"]),
      ],
    },
    runSignal: () => ({ ok: true, code: 0 }),
  });
  assert.deepEqual(
    ledger.tasks.map((entry) => entry.status),
    ["blocked-deps", "blocked-deps", "blocked-deps", "blocked-deps", "complete", "complete"],
  );
  assert.equal(ledger.complete, 2);
});

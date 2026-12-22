"use strict";

import assert from "node:assert/strict";
import test from "node:test";
import { createProgressTracker } from "../../csm-orchestrate/lib/progress.mjs";
import { CasMismatchError, createSqliteStore } from "../../lib/orchestration-store/index.mjs";

const PROGRESS_ID = "progress-run-rebase";
const phase = {
  phaseId: "phase-rebase",
  graphRevision: 1,
  routeNodes: [1, 2, 3, 4].map((i) => ({ nodeId: `node-${i}`, skill: "csm-plan", ordering: i })),
};

function wrap(store, save) {
  let calls = 0;
  return {
    saveProgress: (progress, options) => save(++calls, () => store.saveProgress(progress, options)),
    loadProgress: (id, options) => store.loadProgress(id, options),
  };
}

const outage = () => Promise.reject(new Error("SQLITE_BUSY"));

test("C-06: the tracker persists again after an outage that also fails the retry", async () => {
  const store = createSqliteStore({ driver: "memory-js" });
  const flaky = wrap(store, (n, save) => (n === 3 || n === 4 ? outage() : save()));
  const tracker = createProgressTracker({ runId: "run-rebase", store: flaky });
  await tracker.persist();
  await tracker.materialize([phase]);
  const ids = tracker.snapshot.items.map((item) => item.itemId);
  await assert.rejects(tracker.update(ids[0], { state: "active" }), /SQLITE_BUSY/);
  assert.equal(tracker.snapshot.revision, 2, "memory revision stays at the durable one");
  for (const id of ids.slice(1)) await tracker.update(id, { state: "active" });
  const stored = await store.loadProgress(PROGRESS_ID);
  assert.deepEqual(stored, tracker.snapshot);
  assert.equal(stored.revision, 5);
  assert.equal(stored.items[0].state, "active", "the failed change is carried forward");
  assert.equal(tracker.hasPersistFailures(), true);
  store.close();
});

test("C-06: queued writes stay ordered and consecutive across a failed write", async () => {
  const store = createSqliteStore({ driver: "memory-js" });
  const flaky = wrap(store, (n, save) => (n === 2 || n === 3 ? outage() : save()));
  const tracker = createProgressTracker({ runId: "run-rebase", store: flaky });
  await tracker.materialize([phase]);
  const ids = tracker.snapshot.items.map((item) => item.itemId);
  const results = await Promise.allSettled(
    ids.map((id) => tracker.update(id, { state: "active" })),
  );
  assert.deepEqual(
    results.map((result) => result.status),
    ["rejected", "fulfilled", "fulfilled", "fulfilled"],
  );
  assert.deepEqual(await store.loadProgress(PROGRESS_ID), tracker.snapshot);
  assert.equal(tracker.snapshot.revision, 4);
  store.close();
});

test("C-06: a write that committed but reported failure is recognised", async () => {
  const store = createSqliteStore({ driver: "memory-js" });
  let loadFails = true;
  const flaky = wrap(store, (n, save) => (n === 2 ? save().then(outage) : save()));
  const tracker = createProgressTracker({
    runId: "run-rebase",
    store: {
      ...flaky,
      loadProgress: (id, options) => (loadFails ? outage() : store.loadProgress(id, options)),
    },
  });
  await tracker.materialize([phase]);
  const ids = tracker.snapshot.items.map((item) => item.itemId);
  await assert.rejects(tracker.update(ids[0], { state: "active" }), /SQLITE_BUSY/);
  loadFails = false;
  await tracker.update(ids[1], { state: "active" });
  assert.deepEqual(await store.loadProgress(PROGRESS_ID), tracker.snapshot);
  assert.equal(tracker.snapshot.revision, 3);
  store.close();
});

test("C-06: rebasing never overwrites another writer's snapshot", async () => {
  const store = createSqliteStore({ driver: "memory-js" });
  const first = createProgressTracker({ runId: "run-rebase", store });
  await first.materialize([phase]);
  const second = createProgressTracker({ runId: "run-rebase", store });
  await second.reload();
  const [id] = first.snapshot.items.map((item) => item.itemId);
  await first.update(id, { state: "verified" });
  await assert.rejects(second.update(id, { state: "active" }), CasMismatchError);
  await assert.rejects(second.update(id, { state: "active" }), CasMismatchError);
  assert.equal((await store.loadProgress(PROGRESS_ID)).items[0].state, "verified");
  store.close();
});

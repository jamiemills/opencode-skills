"use strict";

import assert from "node:assert/strict";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
  createSqliteStore,
  IntentResolutionError,
  MonotonicTerminalError,
  ReconciliationRequiredError,
  WorkerLeaseError,
} from "../../lib/orchestration-store/index.mjs";
import { createProgressDocument } from "../../csm-orchestrate/lib/progress.mjs";
import { baseCursor, FIXED_NOW, SQLITE_AVAILABLE, withStore, withTempDir } from "./helpers.mjs";

const backends = [
  ["sqlite-wal", { driver: "node-sqlite" }, !SQLITE_AVAILABLE],
  ["memory-js", { driver: "memory-js" }, false],
];

const lease = (workerId) => ({ workerId, runId: "run-lease", leaseMs: 60_000 });

for (const [label, options, skip] of backends) {
  test(
    `[${label}] C-11: a reaped or released lease cannot be released again`,
    { skip },
    async () => {
      let clock = "2026-09-12T00:00:00.000Z";
      await withStore({ ...options, now: () => clock }, async (store) => {
        const first = await store.claimWorker(lease("worker-reaped"));
        clock = "2026-09-12T00:05:00.000Z";
        await store.reconcileStaleWorkers();
        const release = (state) =>
          store.releaseWorker({ workerId: "worker-reaped", leaseToken: first.leaseToken, state });
        await assert.rejects(release("completed"), WorkerLeaseError);
        assert.equal((await store.loadWorker("worker-reaped")).state, "stale");

        const second = await store.claimWorker(lease("worker-done"));
        const done = { workerId: "worker-done", leaseToken: second.leaseToken };
        await store.releaseWorker({ ...done, state: "completed" });
        await assert.rejects(store.releaseWorker({ ...done, state: "failed" }), WorkerLeaseError);
        assert.equal((await store.loadWorker("worker-done")).state, "completed");
      });
    },
  );

  test(`[${label}] C-11: an unparseable reconcile time reaps nothing`, { skip }, async () => {
    await withStore({ ...options, now: FIXED_NOW }, async (store) => {
      await store.claimWorker(lease("worker-live"));
      for (const at of ["garbage", "", "1", null, 0])
        await assert.rejects(store.reconcileStaleWorkers({ at }), /ISO-8601/);
      assert.equal((await store.loadWorker("worker-live")).state, "active");
    });
  });

  test(
    `[${label}] C-16: a new UNKNOWN after a resolution blocks dispatch again`,
    { skip },
    async () => {
      await withStore({ ...options, now: FIXED_NOW }, async (store) => {
        const claim = await store.claimCursor("cursor-again", 0, {
          runId: "run-again",
          phaseId: "phase-again",
        });
        const child = "run-again-child";
        const dispatch = () =>
          store.createDispatchIntent("cursor-again", child, claim.fencingToken);
        await store.recordReconciliation(child, "UNKNOWN");
        await store.recordReconciliation(child, "RESOLVED-COMPLETED", { n: 1 });
        // Ten further generations: ordering must be numeric, not lexical.
        for (let generation = 2; generation <= 11; generation += 1) {
          const reopened = await store.recordReconciliation(child, "UNKNOWN", { generation });
          assert.equal(reopened.outcome, "UNKNOWN");
          assert.equal(reopened.resolvedAt, null);
          await assert.rejects(dispatch(), ReconciliationRequiredError);
          assert.equal((await store.getReconciliation(child)).details.generation, generation);
          const late = await store.recordLateResult(child, { generation });
          assert.equal(late.reconciliationResolved, true);
          await assert.rejects(
            store.recordReconciliation(child, "RESOLVED-FAILED"),
            MonotonicTerminalError,
          );
        }
        assert.equal((await dispatch()).created, true);
      });
    },
  );

  test(
    `[${label}] C-19a: a string outcome is recorded under its own status`,
    { skip },
    async () => {
      await withStore({ ...options, now: FIXED_NOW }, async (store) => {
        for (const [receiptId, outcome] of [
          ["receipt-a", "VERIFIED"],
          ["receipt-b", "REJECTED"],
          ["receipt-c", { status: "VERIFIED" }],
        ])
          await store.saveTerminalReceipt({
            receiptId,
            runId: "run-outcome",
            phaseId: "phase-outcome",
            outcome,
          });
        assert.deepEqual(
          (await store.loadTerminalRecords("run-outcome")).map((record) => record.status),
          ["completed", "failed", "completed"],
        );
      });
    },
  );

  test(
    `[${label}] C-19a: a dispatched intent can still reach a terminal status`,
    { skip },
    async () => {
      await withStore({ ...options, now: FIXED_NOW }, async (store) => {
        const claim = await store.claimCursor("cursor-intent", 0, {
          runId: "run-intent",
          phaseId: "phase-intent",
        });
        const { intentId } = await store.createDispatchIntent(
          "cursor-intent",
          "run-intent-child",
          claim.fencingToken,
        );
        const sent = await store.resolveDispatchIntent(intentId, "dispatched");
        assert.deepEqual([sent.resolvedAt, sent.changed], [null, true]);
        assert.equal((await store.resolveDispatchIntent(intentId, "dispatched")).changed, false);
        const done = await store.resolveDispatchIntent(intentId, "completed");
        assert.equal(done.changed, true);
        assert.ok(done.resolvedAt);
        await assert.rejects(
          store.resolveDispatchIntent(intentId, "dispatched"),
          IntentResolutionError,
        );
      });
    },
  );

  test(`[${label}] C-19a: a rejected write leaves no partial state`, { skip }, async () => {
    await withStore({ ...options, now: FIXED_NOW }, async (store) => {
      const progress = createProgressDocument({ runId: "run-atomic", revision: 5 });
      await assert.rejects(
        store.saveProgress(progress, { expectedRevision: 0, fencingToken: 7 }),
        /advance exactly once/,
      );
      assert.equal(store.peekFencingToken("progress:progress-run-atomic"), null);
      // An update inside a failing transaction is undone too.
      await store.saveProgress({ ...progress, revision: 1 }, { fencingToken: 2 });
      await assert.rejects(
        store.saveProgress({ ...progress, revision: 9 }, { expectedRevision: 1, fencingToken: 8 }),
        /advance exactly once/,
      );
      assert.equal(store.peekFencingToken("progress:progress-run-atomic"), 2);
      await store.saveCursor(baseCursor());
    });
  });

  test(
    `[${label}] C-19a: backup refuses the live database and keeps the old snapshot`,
    { skip },
    async () => {
      await withTempDir(async (dir) => {
        const databasePath = join(dir, "live.db");
        const store = createSqliteStore({ ...options, databasePath, now: FIXED_NOW });
        try {
          if (store.databasePath) {
            for (const target of [databasePath, `${databasePath}-wal`, `${databasePath}-shm`])
              await assert.rejects(store.backup(target), /live database/);
            await store.saveCursor(baseCursor());
            const reopened = createSqliteStore({ ...options, databasePath });
            assert.ok(await reopened.loadCursor("cursor-cas-race"), "later writes survive reopen");
            reopened.close();
          }
          const target = join(dir, "snapshot");
          await store.backup(target);
          await store.backup(target);
          assert.deepEqual(
            (await readdir(dir)).filter((name) => name.includes(".tmp-")),
            [],
          );
        } finally {
          store.close();
        }
      });
    },
  );
}

test("[memory-js] C-19a: a backup that fails keeps the previous snapshot", async () => {
  await withTempDir(async (dir) => {
    const store = createSqliteStore({ driver: "memory-js", now: FIXED_NOW });
    const target = join(dir, "snapshot.json");
    const first = await store.backup(target);
    // A BigInt column makes the next export unserialisable.
    await store.claimCursor("cursor-big", 0, { runId: "run-big", phaseId: "phase-big", state: 1n });
    await assert.rejects(store.backup(target), TypeError);
    assert.equal((await stat(target)).size, first.bytes);
    assert.deepEqual(await readdir(dir), ["snapshot.json"]);
    store.close();
  });
});

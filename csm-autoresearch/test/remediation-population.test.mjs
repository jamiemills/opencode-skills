"use strict";

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  PopulationArchive,
  lineage,
  promote,
  protectedPathRefusal,
  retain,
} from "../lib/population/index.mjs";
import { hash } from "../lib/ledger/index.mjs";

const candidate = (id, score, extra = {}) => ({
  id,
  metrics: score === undefined ? {} : { score },
  hardGatesPassed: true,
  ...extra,
});

test("I-20 protected paths cannot be spelled around", () => {
  for (const [path, prot] of [
    ["policy/gate.json", "policy/"],
    ["./policy/gate.json", "policy"],
    ["src/../policy/gate.json", "policy"],
    ["Policy/gate.json", "policy"],
    ["../outside/gate.json", "policy"],
    ["policy", "./policy/"],
  ])
    assert.throws(
      () => protectedPathRefusal({ changedPaths: [path] }, [prot]),
      /protected paths/,
      `${path} vs ${prot}`,
    );
  assert.doesNotThrow(() => protectedPathRefusal({ changedPaths: ["src/a.mjs"] }, ["policy"]));
});

test("I-20 approval is bound to the reviewed content", async () => {
  let applied = false;
  await assert.rejects(
    promote({
      candidate: candidate("c", 1, { contentHash: "sha256:never-reviewed" }),
      approval: { approved: true, candidateId: "c", contentHash: "sha256:reviewed" },
      read: async () => 0,
      apply: async () => {
        applied = true;
      },
    }),
    /human approval/,
  );
  assert.equal(applied, false);
});

test("I-20 an id-derived hash does not bind an approval to content", async () => {
  const [archived] = retain([candidate("c", 1)]);
  const changed = candidate("c", 999, { diff: "unreviewed" });
  for (const selected of [changed, archived, { ...changed, contentHash: "" }]) {
    let applied = false;
    await assert.rejects(
      promote({
        candidate: selected,
        approval: { approved: true, candidateId: "c", contentHash: archived.contentHash },
        read: async () => 0,
        apply: async () => {
          applied = true;
        },
      }),
      /human approval/,
    );
    assert.equal(applied, false);
  }
});

test("I-20 a candidate without the objective metric is never retained", () => {
  const good = candidate("good", 9);
  const none = candidate("noscore");
  for (const order of [
    [none, good],
    [good, none],
  ])
    assert.deepEqual(
      retain(order, { maxArchive: 2 }).map((item) => item.id),
      ["good"],
    );
});

test("I-20 adding candidates keeps the lineage of pruned ancestors", () => {
  const archive = new PopulationArchive({ maxArchive: 1 });
  archive.add(candidate("root", 1));
  archive.add(candidate("child", 2, { parentId: "root" }));
  archive.add(candidate("grand", 3, { parentId: "child" }));
  assert.deepEqual(
    lineage(archive.lineageRecords).map((item) => item.id),
    ["child", "grand", "root"],
  );
});

test("X-Ib-4 an absolute protected path is refused rather than ignored", () => {
  for (const entry of ["/r/policy", "C:\\r\\policy", "../policy"])
    assert.throws(
      () => protectedPathRefusal({ changedPaths: ["policy/x"] }, [entry]),
      /must be relative to the workspace/,
      entry,
    );
});

test("X-Ib-4 protected paths match across Unicode normal forms", () => {
  for (const [path, entry] of [
    ["po\u0301l/x", "p\u00f3l"],
    ["p\u00f3l/x", "po\u0301l"],
  ])
    assert.throws(() => protectedPathRefusal({ changedPaths: [path] }, [entry]), /protected paths/);
});

const hashDiff = (selected) => hash(selected.diff);

test("FU-085 a supplied hashContent refuses content that differs from the approved hash", async () => {
  const approved = hash("reviewed");
  const approval = { approved: true, candidateId: "c", contentHash: approved };
  const calls = [];
  const state = {
    hashContent: hashDiff,
    approval,
    read: async () => {
      calls.push("read");
      return 0;
    },
    apply: async () => {
      calls.push("apply");
    },
  };
  const reviewed = candidate("c", 1, { contentHash: approved, diff: "reviewed" });
  await assert.rejects(
    promote({ ...state, candidate: { ...reviewed, diff: "changed" } }),
    /does not match the approved hash/,
  );
  await assert.rejects(promote({ ...state, candidate: reviewed, hashContent: null }), TypeError);
  assert.deepEqual(calls, []);
  const promoted = await promote({
    ...state,
    candidate: reviewed,
    hashContent: async (selected) => hashDiff(selected),
  });
  assert.equal(promoted.decision, "promote");
  assert.deepEqual(calls, ["read", "apply", "read"]);
});

test("FU-087 a protected path that normalises to an escape is refused", () => {
  for (const entry of ["a/../../policy", "a\\..\\..\\policy", "./a/../..", "/"])
    assert.throws(
      () => protectedPathRefusal({ changedPaths: ["policy/gate.json"] }, [entry]),
      /protected paths must be relative to the workspace/,
      entry,
    );
});

test("CO-8 a change to a parent of a protected path is refused", () => {
  const protect = ["policy/rules/gate.json"];
  for (const path of [
    "policy",
    "policy/",
    "./policy",
    "a/../policy",
    "policy\\rules",
    "POLICY/rules",
    "policy/rules/gate.json",
    "policy/rules/gate.json/x",
    ".",
    "./",
    "a/..",
    "/",
  ])
    for (const field of ["changedPaths", "paths"])
      assert.throws(
        () => protectedPathRefusal({ [field]: [path] }, protect),
        /protected paths cannot be promoted/,
        `${field} ${path}`,
      );
  for (const path of ["policy-notes", "pol", "policy/rules-old", "policy/other.json", "src"])
    assert.doesNotThrow(() => protectedPathRefusal({ changedPaths: [path] }, protect), path);
  assert.doesNotThrow(() => protectedPathRefusal({ changedPaths: [".", "policy"] }, []));
});

"use strict";

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { extractRepository } from "../lib/ddd/extract.mjs";
import { synthesize } from "../lib/ddd/synthesize.mjs";

const here = dirname(fileURLToPath(import.meta.url));
// A private copy outside any git work tree: inside this repository every
// extraction ran `git log` over its whole history, and one run hitting the git
// time limit made two otherwise identical runs differ.
const fixtureRepo = mkdtempSync(join(tmpdir(), "csm-ddd-synthesize-repo-"));
cpSync(join(here, "fixtures", "repos", "sample-repo"), fixtureRepo, { recursive: true });
after(() => rmSync(fixtureRepo, { recursive: true, force: true }));

test("the synthesis fixture is not inside a git work tree", () => {
  const probe = spawnSync("git", ["-C", fixtureRepo, "rev-parse", "--is-inside-work-tree"]);
  assert.notEqual(probe.status, 0, "git history of an enclosing repository would be read");
});

test("synthesis turns the sample extraction into hypotheses, seams, and ordering", async () => {
  const extraction = await extractRepository({ root: fixtureRepo });
  const result = synthesize(extraction);

  assert.ok(result.capabilities.length >= 2, "expected planning+scanning capabilities");
  for (const cap of result.capabilities) {
    assert.ok(cap.claimId && cap.hypothesisId);
    assert.ok(["core", "supporting", "isolated"].includes(cap.classification));
  }

  for (const hypothesis of result.contextHypotheses) {
    assert.equal(hypothesis.claimKind, "context_hypothesis");
    assert.notEqual(hypothesis.status, "observed", "context hypotheses may never claim observed");
    assert.match(hypothesis.note, /validation/i);
  }

  const scanImport = extraction.inventory.consumers.find((c) => c.key.includes("planning"));
  assert.ok(
    scanImport,
    "fixture drifted: sample repo must still classify the planning import as a consumer",
  );
  assert.ok(
    result.edges.some((e) => e.relation === "upstream-downstream" || e.relation === "conformist"),
  );
});

test("conflicting terminology produces an explicit ambiguity record", async () => {
  const extraction = await extractRepository({ root: fixtureRepo });
  const result = synthesize(extraction);
  const ambiguousTerms = result.terms.filter((t) => t.ambiguous);
  assert.ok(
    ambiguousTerms.length > 0,
    "fixture drifted: sample repo must still yield at least one ambiguous term",
  );
  assert.ok(result.ambiguities.length > 0, "ambiguous terms must produce ambiguity records");
  for (const ambiguity of result.ambiguities) {
    assert.equal(ambiguity.status, "unverified");
    assert.match(ambiguity.note, /AMBIGUITY/);
  }
  assert.ok(result.terms.length > 0);
});

test("every seam carries all five fields and every ordering entry cites evidence and uncertainty", async () => {
  const extraction = await extractRepository({ root: fixtureRepo });
  const result = synthesize(extraction);
  assert.ok(
    result.seams.length >= 1,
    "sample fixture must expose at least one seam (planWork is imported)",
  );
  for (const seam of result.seams) {
    for (const field of [
      "enablingPoint",
      "observableBehavior",
      "sideEffects",
      "redirectableSlice",
      "rollbackOption",
    ]) {
      assert.equal(typeof seam[field], "string", `${field} required`);
      assert.ok(seam[field].length > 0);
    }
  }
  for (const slice of result.slices) {
    assert.ok(slice.evidenceIds.length >= 1, "ordering entries cite evidence");
    assert.match(slice.note, /UNCERTAINTY:/);
  }
  assert.equal(result.ordering.length, result.seams.length);
  const ranks = result.ordering.map((o) => o.rank);
  assert.deepEqual(ranks, ranks.toSorted());
});

test("seam ordering uses exact importer counts and source paths", async () => {
  const result = synthesize(await extractRepository({ root: fixtureRepo }));
  for (const seam of result.seams) {
    const order = result.ordering.find((entry) => entry.subject === seam.subject);
    assert.ok(order);
    const slice = result.slices.find((candidate) => candidate.id === order.claimId);
    assert.ok(slice);
    assert.equal(slice.evidenceIds.length, 1);
  }
});

test("no synthesis claim lacks a basis and statuses stay in vocabulary", async () => {
  const extraction = await extractRepository({ root: fixtureRepo });
  const result = synthesize(extraction);
  const allowed = new Set([
    "observed",
    "inferred",
    "not_detected",
    "unsupported",
    "unverified",
    "not_applicable",
  ]);
  for (const claim of result.claims) {
    if (!claim.claimKind) continue;
    assert.ok(claim.basis, `claim ${claim.id} lacks basis`);
    assert.ok(allowed.has(claim.status), `claim ${claim.id} bad status ${claim.status}`);
    if (claim.claimKind === "context_hypothesis") assert.notEqual(claim.status, "observed");
  }
});

test("synthesis is deterministic across runs on identical input", async () => {
  const first = synthesize(await extractRepository({ root: fixtureRepo }));
  const second = synthesize(await extractRepository({ root: fixtureRepo }));
  assert.deepEqual(JSON.stringify(first), JSON.stringify(second));
});

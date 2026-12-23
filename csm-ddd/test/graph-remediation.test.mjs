"use strict";

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { validateGraphReferences } from "../lib/ddd/contracts.mjs";
import { extractRepository } from "../lib/ddd/extract.mjs";
import { analyzeRepository } from "../lib/ddd/pipeline.mjs";
import { tempRepo } from "./remediation-helpers.mjs";

const NOW = "2026-12-22T00:00:00Z";
const cli = join(import.meta.dirname, "..", "scripts", "ddd.mjs");
const analyze = (root, options = {}) =>
  analyzeRepository({ root, runId: "run-x", now: NOW, ...options });
const findings = (analysis) => analysis.reportObject.sections.flatMap((s) => s.findings);

for (const count of [101, 210]) {
  test(`I-05 a repository with ${count} code directories is analysed without truncation`, async (t) => {
    const files = {};
    for (let i = 0; i < count; i += 1) files[`m${i}/a.mjs`] = `export const x${i} = 1;`;
    const analysis = await analyze(tempRepo(t, files));
    assert.equal(analysis.graphObject.nodes.length, count);
    assert.equal(
      analysis.graphObject.claims.filter((c) => c.claimKind === "context_hypothesis").length,
      count,
    );
    assert.equal(analysis.graphObject.questions.length, Math.min(count, 200));
    const coverage = analysis.reportObject.sections.at(-1).data;
    assert.equal(coverage.omittedQuestions, Math.max(0, count - 200));
  });
}

test("I-22 only resolved imports create consumers and edges", async (t) => {
  const root = tempRepo(t, {
    "billing/index.mjs": "export const charge = 1;",
    "auth/index.mjs": "export const login = 1;",
    "app/main.mjs": 'import { charge } from "../billing/index.mjs";',
    "util/path.mjs": "export const slug = 1;",
    "srv/s.mjs": 'import p from "node/path";',
    "py/core/model.py": "class Model:\n    pass\n",
    "py/web/view.py": "from ..core.model import Model\n",
  });
  const analysis = await analyze(root);
  assert.deepEqual(analysis.synthesis.seams.map((s) => [s.path, s.consumerCount]).toSorted(), [
    ["billing/index.mjs", 1],
    ["py/core/model.py", 1],
  ]);
  assert.deepEqual(analysis.graphObject.edges.map((e) => `${e.source}>${e.target}`).toSorted(), [
    "node-app>node-billing",
    "node-py-web>node-py-core",
  ]);
});

test("I-22 bare JS specifiers naming external modules create no consumers or edges", async (t) => {
  for (const [specifier, shadow] of [
    ["util", "util/index.mjs"],
    ["react", "react/index.js"],
    ["fs/promises", "fs/promises.mjs"],
  ]) {
    const root = tempRepo(t, {
      [shadow]: "export const slug = 1;",
      "srv/s.mjs": `import u from "${specifier}";`,
    });
    const analysis = await analyze(root);
    assert.deepEqual(analysis.synthesis.seams, [], specifier);
    assert.deepEqual(analysis.graphObject.edges, [], specifier);
  }
});

test("I-22 Go imports resolve only under the module path declared in go.mod", async (t) => {
  const files = {
    "go.mod": "module example.com/shop\n\ngo 1.22\n",
    "json/codec.go": "package json\n\nfunc Encode() {}\n",
    "store/store.go": "package store\n\nfunc Save() {}\n",
    "api/api.go": 'package api\n\nimport "encoding/json"\nimport "example.com/shop/store"\n',
  };
  const analysis = await analyze(tempRepo(t, files));
  assert.deepEqual(
    analysis.synthesis.seams.map((s) => s.path),
    ["store/store.go"],
  );
  assert.deepEqual(
    analysis.graphObject.edges.map((e) => `${e.source}>${e.target}`),
    ["node-api>node-store"],
  );
});

test("I-23 node ids are unique and every edge ends on a node", async (t) => {
  const root = tempRepo(t, {
    "src/a.mjs": "export const thing = 1;",
    "docs/guide.md": 'Example: import x from "../src/a.mjs"',
    "lib/a/x.mjs": "export const q = 1;",
    "lib-a/y.mjs": "export const w = 1;",
  });
  const { graphObject } = await analyze(root);
  const ids = graphObject.nodes.map((n) => n.id);
  assert.equal(new Set(ids).size, ids.length, ids.join(","));
  for (const edge of graphObject.edges) {
    assert.ok(ids.includes(edge.source), edge.source);
    assert.ok(ids.includes(edge.target), edge.target);
  }
});

test("I-23 reference validation rejects duplicate nodes and dangling edges", () => {
  const node = { id: "node-a", kind: "capability", label: "a" };
  const result = validateGraphReferences({
    nodes: [node, node],
    edges: [{ source: "node-gone", target: "node-lost", relation: "conformist" }],
    claims: [],
    evidence: [],
    questions: [],
    answers: [],
  });
  assert.equal(result.ok, false);
  assert.deepEqual(result.errors, [
    "node node-a: duplicate node ID",
    "edge node-gone->node-lost: dangling source node ID",
    "edge node-gone->node-lost: dangling target node ID",
  ]);
});

test("I-24 maxBytes bounds the scan across directories", async (t) => {
  const files = {};
  for (let i = 0; i < 40; i += 1) files[`d${i}/a.mjs`] = "x".repeat(1000);
  const { caps } = await extractRepository({
    root: tempRepo(t, files),
    limits: { maxBytes: 1500 },
  });
  assert.equal(caps.filesScanned, 1);
  assert.equal(caps.bytesScanned, 1000);
  assert.equal(caps.truncatedByBytes, true);
});

test("I-27 every graph claim is reported exactly once, including relationships and answers", async (t) => {
  const root = tempRepo(t, {
    "billing/a.mjs": "export const a = 1;",
    "app/b.mjs": 'import { a } from "../billing/a.mjs";',
  });
  const first = await analyze(root);
  const questionId = first.questions.find((q) => q.subject === "billing").id;
  const answers = join(root, "q.json");
  writeFileSync(answers, JSON.stringify({ answers: [{ questionId, value: "Payments team" }] }));
  const analysis = await analyze(root, { questionFilePath: answers });
  const kinds = new Set(analysis.graphObject.claims.map((c) => c.claimKind));
  assert.ok(kinds.has("relationship") && kinds.has("ownership") && analysis.gaps.length > 0);
  assert.deepEqual(
    findings(analysis)
      .map((f) => f.claimId)
      .toSorted(),
    analysis.graphObject.claims.map((c) => c.id).toSorted(),
  );
});

test("I-27 unknown answer ids are recorded in the report and announced", async (t) => {
  const root = tempRepo(t, { "billing/a.mjs": "export const a = 1;" });
  const answers = join(root, "q.json");
  writeFileSync(answers, JSON.stringify({ answers: [{ questionId: "q-nope", value: "x" }] }));
  const analysis = await analyze(root, { questionFilePath: answers });
  assert.deepEqual(analysis.reportObject.sections.at(-1).data.rejectedAnswers, [
    { questionId: "q-nope", reason: "unknown question ID" },
  ]);
  const run = spawnSync(process.execPath, [cli, "--repo", root, "--question-file", answers], {
    encoding: "utf8",
  });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stderr, /1 answer\(s\) rejected: q-nope \(unknown question ID\)/);
});

test("I-27 question ids follow the subject when a new directory appears", async (t) => {
  const base = { "billing/a.mjs": "export const a = 1;" };
  const before = await analyze(tempRepo(t, base));
  const after = await analyze(tempRepo(t, { ...base, "auth/b.mjs": "export const b = 1;" }));
  const id = before.questions.find((q) => q.subject === "billing").id;
  assert.equal(after.questions.find((q) => q.id === id)?.subject, "billing");
});

test("FU-080 an absolute Python import inside a package does not name a sibling file", async (t) => {
  const files = {
    "svc/logging.py": "def x():\n    pass\n",
    "svc/a.py": "from logging import x\n",
  };
  const seams = async (extra) => {
    const analysis = await analyze(tempRepo(t, { ...files, ...extra }));
    return analysis.synthesis.seams.map((s) => s.path);
  };
  assert.deepEqual(await seams({ "svc/__init__.py": "" }), []);
  assert.deepEqual(await seams({}), ["svc/logging.py"]);
});

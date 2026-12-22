import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createApproachArtifact, writeApproachArtifact } from "../lib/approach.mjs";

const input = {
  runId: "run-grill-writer-1",
  ideaSlug: "typed-approach",
  ideaStatement: "Persist an agreed typed approach.",
  decisions: [
    {
      decisionId: "D1",
      question: "What is authoritative?",
      answer: "JSON",
      rationale: "Machine inputs need a typed source.",
      traceability: ["research:ref-schema"],
    },
  ],
  researchSynthesis: "Typed JSON is validated at the boundary.",
  phases: [
    {
      phaseId: "P1",
      title: "Contract",
      goal: "Define the boundary.",
      deliverables: ["Schema"],
      scope: ["Producer"],
      outOfScope: ["Plan persistence"],
      constraints: ["JSON only"],
      acceptanceHints: ["Replay fixture"],
      dependencies: [],
      context: ["schemas/csm-envelope.schema.json"],
    },
  ],
};

test("writeApproachArtifact creates its parent directory on a fresh tree", async () => {
  const dir = mkdtempSync(join(tmpdir(), "csm-grill-writer-"));
  const target = join(dir, "nested", "approach.json");
  assert.equal(existsSync(join(dir, "nested")), false);
  await writeApproachArtifact(target, createApproachArtifact(input));
  assert.ok(existsSync(target), "the writer must create its parent directory and write the file");
});

const phase = (phaseId, dependencies) => ({ ...input.phases[0], phaseId, dependencies });

test("cyclic phase dependencies are refused", () => {
  for (const phases of [
    [phase("P1", ["P1"])],
    [phase("P1", ["P2"]), phase("P2", ["P1"])],
    [phase("P1", []), phase("P2", ["P1", "P4"]), phase("P3", ["P2"]), phase("P4", ["P3"])],
  ])
    assert.throws(() => createApproachArtifact({ ...input, phases }), /cycle/);
});

test("a branching and rejoining phase graph is accepted", () => {
  const phases = [
    phase("P1", []),
    phase("P2", ["P1"]),
    phase("P3", ["P1"]),
    phase("P4", ["P2", "P3"]),
  ];
  assert.equal(createApproachArtifact({ ...input, phases }).status, "agreed");
});

test("the skill's required approach document fits the JSON schema", () => {
  const skill = readFileSync(new URL("../SKILL.md", import.meta.url), "utf8");
  const schema = JSON.parse(
    readFileSync(new URL("../schemas/csm-approach.schema.json", import.meta.url), "utf8"),
  );
  const section = skill.slice(
    skill.indexOf("## Required Approach Document"),
    skill.indexOf("Template:"),
  );
  for (const field of ["ideaStatement", "decisions", "researchSynthesis", "phases"]) {
    assert.ok(Object.hasOwn(schema.properties, field));
    assert.ok(section.includes(`\`${field}`), `${field} must be mapped`);
  }
  assert.match(section, /Markdown projection/);
  assert.match(section, /[Dd]iagrams[^.]*not stored/);
});

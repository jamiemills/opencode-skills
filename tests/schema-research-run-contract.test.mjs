import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  createResearchArtifact,
  createResearchEnvelope,
  resumeResearchArtifact,
} from "../csm-deep-research/lib/research.mjs";

const at = "2026-12-22T00:00:00Z";
const step = (state, sequence) => ({ sequence, state, event: state.toLowerCase(), occurredAt: at });
const documentedRunId = "20261222t000000z-abcdefabcdef";

test("a BLOCKED run is recoverable, from the payload and from its envelope", async () => {
  const artifact = createResearchArtifact({
    runId: "run-blocked-1",
    journal: [step("INTAKE", 0), step("BLOCKED", 1)],
  });
  assert.deepEqual(resumeResearchArtifact(artifact), artifact);
  const envelope = await createResearchEnvelope(artifact);
  assert.equal(envelope.lifecycleStatus, "blocked");
  assert.deepEqual(resumeResearchArtifact(envelope), envelope);
});

test("a run that reached SAVED stays terminal even if BLOCKED was journaled later", async () => {
  const artifact = createResearchArtifact({
    runId: "run-saved-then-blocked",
    journal: [step("INTAKE", 0), step("SAVED", 1)],
  });
  const envelope = await createResearchEnvelope(artifact);
  const relabelled = { ...envelope, lifecycleStatus: "blocked" };
  assert.throws(() => resumeResearchArtifact(relabelled), /terminal/);
  artifact.journal.push(step("BLOCKED", 2));
  assert.throws(() => resumeResearchArtifact(artifact), /terminal/);
});

test("a recovered run can go on from BLOCKED to SAVED", async () => {
  const envelope = await createResearchEnvelope(
    createResearchArtifact({
      runId: "run-recovered-1",
      journal: ["INTAKE", "BLOCKED", "RESEARCH", "SAVED"].map(step),
    }),
  );
  assert.equal(envelope.lifecycleStatus, "completed");
});

test("the run ID format the skill documents is accepted by the envelope", async () => {
  const artifact = createResearchArtifact({ runId: documentedRunId });
  assert.equal(artifact.runId, `run-${documentedRunId}`);
  const envelope = await createResearchEnvelope(artifact);
  assert.equal(envelope.run.runId, `run-${documentedRunId}`);
  assert.ok(resumeResearchArtifact(artifact, { expectedRunId: documentedRunId }));
  assert.ok(resumeResearchArtifact(artifact, { expectedRunId: `run-${documentedRunId}` }));
  const skill = await readFile(new URL("../csm-deep-research/SKILL.md", import.meta.url), "utf8");
  assert.match(skill, /`run-<run-id>`/);
});

import assert from "node:assert/strict";
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createBddPackage,
  validateBddPackage,
  writeBddPackage,
} from "../csm-bdd-tdd/lib/package.mjs";

const realDigest = `sha256:${"d".repeat(64)}`;
const realSource = {
  artifactId: "art-source",
  runId: "run-source-plan",
  schema: "csm-plan/1",
  path: ".agents/plans/source-csm.json",
  digest: realDigest,
};

function twoScenarios() {
  const value = createBddPackage({ sourcePlan: realSource });
  delete value.digest;
  value.criteria.push({ id: "AC-002", statement: "Second behavior" });
  value.scenarios.push({
    ...value.scenarios[0],
    scenarioId: "behavior-002",
    criteria: ["AC-002"],
  });
  value.testDesigns.push({
    ...value.testDesigns[0],
    testId: "TST-002",
    scenarioId: "behavior-002",
    path: "specs/example/tests/design/second.json",
  });
  value.traceability.push({
    ...value.traceability[0],
    scenarioId: "behavior-002",
    testIds: ["TST-002"],
    testPaths: ["specs/example/tests/design/second.json"],
  });
  return value;
}

const errorsFor = (mutate) => {
  const value = twoScenarios();
  mutate(value);
  return validateBddPackage(value).errors.join("\n");
};

test("a fully linked two-scenario package is valid", () => {
  assert.deepEqual(validateBddPackage(twoScenarios()), { valid: true, errors: [] });
});

test("a scenario without its own test design is refused", () => {
  const errors = errorsFor((value) => {
    value.testDesigns.pop();
    value.traceability[1].testIds = ["TST-001"];
    value.traceability[1].testPaths = [value.testDesigns[0].path];
  });
  assert.match(errors, /behavior-002 has no test design/);
  assert.match(errors, /TST-001 belongs to another scenario/);
  assert.match(errors, /test path .* does not belong/);
});

test("an acceptance criterion that no scenario covers is refused", () => {
  assert.match(
    errorsFor((value) => (value.scenarios[1].criteria = [])),
    /AC-002 is not covered/,
  );
});

test("the writer refuses the placeholder source digest and writes nothing", async () => {
  const root = await mkdtemp(join(tmpdir(), "csm-bdd-placeholder-"));
  try {
    await assert.rejects(() => writeBddPackage("specs/p.json", createBddPackage(), { root }), {
      code: "placeholder-lineage",
    });
    await assert.rejects(() => access(join(root, "specs")), { code: "ENOENT" });
    const value = createBddPackage({ sourcePlan: realSource });
    assert.equal(value.provenance.sourceDigest, realDigest);
    await writeBddPackage("specs/p.json", value, { root });
    await access(join(root, "specs/p.json"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

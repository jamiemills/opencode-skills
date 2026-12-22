import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { validateTestPackage } from "../csm-build/lib/test-package.mjs";
import { validateLedgerRow } from "../csm-make-tests/lib/ledger.mjs";
import { assertVerification } from "../csm-make-tests/lib/verification.mjs";

const skill = await readFile(new URL("../csm-make-tests/SKILL.md", import.meta.url), "utf8");
const section = skill.slice(skill.indexOf("## Required Test Package"));
const examples = [...section.matchAll(/```json\n([\s\S]*?)\n```/g)].map((match) =>
  JSON.parse(match[1]),
);
const example = (schema) => {
  const found = examples.find((value) => value.schema === schema);
  assert.ok(found, `the skill must show a ${schema} example`);
  return found;
};

test("the skill shows conforming JSON for all three artifacts", () => {
  assert.equal(validateLedgerRow(example("csm-make-tests-ledger/1")).valid, true);
  assert.doesNotThrow(() => assertVerification(example("csm-make-tests-verification/1")));
  assert.equal(validateTestPackage(example("csm-test-package/1")).valid, true);
});

test("the skill names three run artifacts and no Markdown shape for them", () => {
  assert.doesNotMatch(skill, /exactly two/);
  assert.match(section, /-test-package\.json/);
  assert.doesNotMatch(section, /```markdown/);
});

test("I-31: the run ID is recorded in all three durable artifacts", () => {
  assert.doesNotMatch(skill, /both durable/);
  assert.match(skill, /recorded in all three durable artifacts/);
});

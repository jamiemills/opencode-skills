import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { validateFindingsPayload } from "../csm-review-python/lib/findings-validator.mjs";

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");
const skill = await read("csm-review-python/SKILL.md");
const schema = JSON.parse(
  await read("csm-review-python/schemas/csm-doctrine-findings.schema.json"),
);

test("the skill's example report validates, with the documented run ID form", () => {
  const block = /## Required Report Package[\s\S]*?```json\n([\s\S]*?)\n```/.exec(skill);
  assert.ok(block, "the skill must show a conforming report");
  const report = JSON.parse(block[1]);
  assert.deepEqual(validateFindingsPayload(report), { valid: true, errors: [] });
  assert.match(report.artifact.runId, /^run-\d{8}t\d{6}z-[a-f0-9]{12}$/);
  assert.equal(report.ownership.runId, report.artifact.runId);
  assert.ok(report.findings.length > 0, "the example must show a finding");
  assert.match(skill, /`run-<run-id>`/);
});

test("the skill asks for no report content that the schema rejects", () => {
  const section = skill.slice(skill.indexOf("## Required Report Package"));
  for (const key of Object.keys(schema.properties)) assert.ok(section.includes(`\`${key}\``), key);
  assert.doesNotMatch(skill, /## Agent Fix Guide/);
  assert.doesNotMatch(skill, /schemas\/verification-status\.schema\.json/);
  assert.doesNotMatch(skill, /Store the tool\/consent header/);
});

"use strict";

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { analyzeRepository } from "../lib/ddd/pipeline.mjs";
import { redactText } from "../lib/ddd/redact.mjs";
import { digest } from "../../lib/schema-runtime/index.mjs";
import {
  createNormsArtifact,
  createNormsEnvelope,
  NORMS_PRODUCER_DESCRIPTOR,
} from "../../csm-scan/lib/scan/norms.mjs";
import { tempRepo } from "./remediation-helpers.mjs";

const cli = join(import.meta.dirname, "..", "scripts", "ddd.mjs");

test("I-04 report findings are redacted like the graph", async (t) => {
  const email = ["jane.doe", "example.com"].join("@");
  const root = tempRepo(t, {
    [`owners/${email}/a.mjs`]: "export const t = 1;",
    "owners/bob/b.mjs": "export const t = 2;",
  });
  const analysis = await analyzeRepository({ root, runId: "run-x" });
  assert.equal(analysis.graphJson.includes(email), false);
  assert.equal(analysis.reportJson.includes(email), false);
});

const SECRETS = {
  anthropic: ["sk", "-ant-api03-", "AbCdEfGhIjKlMnOpQrStUvWx"].join(""),
  openaiProject: ["sk", "-proj-", "AbCdEfGhIjKlMnOpQrStUvWx"].join(""),
  lowercasePassword: ["pass", "word: ", "hunter2supersecret"].join(""),
  bearerHeader: ["Authorization: ", "Bearer ", "abcDEF123456789xyz"].join(""),
  bareBearer: ["use Bearer ", "abcDEF123456789xyz"].join(""),
  gitlab: ["glp", "at-", "AbCdEfGhIjKlMnOpQrSt"].join(""),
  google: ["AI", "za", "SyA1234567890abcdefghijklmnopqrstu"].join(""),
  quotedJson: ['{"client_', 'secret": "', 'zz9PluralZalpha"}'].join(""),
  pemBody: ["-----BEGIN ", "PRIVATE KEY-----\nMIIBVgIBADANBg\n-----END ", "PRIVATE KEY-----"].join(
    "",
  ),
};
const NEEDLES = {
  anthropic: "AbCdEfGh",
  openaiProject: "AbCdEfGh",
  lowercasePassword: "hunter2",
  bearerHeader: "abcDEF123",
  bareBearer: "abcDEF123",
  gitlab: "AbCdEfGh",
  google: "1234567890",
  quotedJson: "PluralZ",
  pemBody: "MIIBVgIB",
};

for (const [name, text] of Object.entries(SECRETS)) {
  test(`I-21 ${name} secret does not survive redaction`, () => {
    assert.equal(redactText(text).includes(NEEDLES[name]), false, redactText(text));
  });
}

test("I-21 ordinary prose and identifiers are left alone", () => {
  for (const text of [
    "the bearer authentication scheme",
    "export:getToken",
    "lib/secret-store/index.mjs",
    "task-runner-configuration-loader",
  ])
    assert.equal(redactText(text), text);
});

test("I-30 relative paths are not mistaken for absolute paths", async (t) => {
  for (const path of ["__tests__/a.mjs", "pkg_/b.mjs", "./c.mjs", "a-/d.mjs", "x (old)/e.mjs"])
    assert.equal(redactText(path), path);
  assert.equal(redactText("<redacted-email>/a.mjs"), "<redacted-email>/a.mjs");
  assert.equal(redactText("see /Users/alice/x"), "see <redacted-path>");
  const root = tempRepo(t, { "__tests__/a.mjs": "export const a = 1;" });
  const analysis = await analyzeRepository({ root, runId: "run-x" });
  assert.deepEqual(
    analysis.graphObject.nodes.map((n) => n.label),
    ["__tests__"],
  );
  assert.equal(analysis.graphJson.includes("<redacted-path>"), false);
});

async function normsRepo(t, mutate) {
  const artifact = createNormsArtifact({
    generated: "2026-08-26",
    global: null,
    repos: [
      {
        overview: { name: "f", path: "/x" },
        deep: NORMS_PRODUCER_DESCRIPTOR.dimensions.map(({ name }) => ({
          dimension: name,
          signal: "low",
          confidence: "observed",
          coverage: 100,
          findings: {},
        })),
      },
    ],
  });
  const envelope = await createNormsEnvelope(artifact);
  mutate?.(envelope);
  return tempRepo(t, {
    "src/a.mjs": "export const a = 1;",
    "NORMS.json": JSON.stringify(envelope),
  });
}

test("I-30 an authoritative NORMS.json is reported as authoritative", async (t) => {
  const root = await normsRepo(t);
  const analysis = await analyzeRepository({ root, runId: "run-x" });
  assert.equal(analysis.extraction.norms.authoritative, true);
  assert.match(analysis.reportMarkdown, /NORMS\.md: .*authoritative csm-norms\/1/);
});

test("I-30 a rejected NORMS.json is reported as rejected, not absent", async (t) => {
  const root = await normsRepo(t, (envelope) => {
    envelope.artifact.digest = digest("tampered");
  });
  const analysis = await analyzeRepository({ root, runId: "run-x" });
  assert.equal(analysis.extraction.norms.code, "digest-mismatch");
  assert.match(analysis.reportMarkdown, /NORMS\.md: present but rejected \(digest-mismatch\)/);
});

test("I-30 a publication failure is not described as a pre-write failure", (t) => {
  const root = tempRepo(t, { "src/a.mjs": "export const a = 1;" });
  execFileSync("mkdir", [join(root, "out")]);
  writeFileSync(join(root, "out", ".ddd-publication.lock"), "{}\n");
  const result = spawnSync(
    process.execPath,
    [
      cli,
      "--repo",
      root,
      "--out-report",
      join(root, "out", "r.json"),
      "--out-graph",
      join(root, "out", "g.json"),
    ],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 1);
  assert.doesNotMatch(result.stderr, /pre-write/);
  assert.match(result.stderr, /publication failed/);
});

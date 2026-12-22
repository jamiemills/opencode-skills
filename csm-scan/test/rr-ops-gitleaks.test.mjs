// G2-17: a finding covers every file that matched its pattern, so the gitleaks
// allowlist may label it only when all of those files are allowlisted.
import { test } from "node:test";
import assert from "node:assert/strict";
import { withFixture } from "./harness.mjs";
import { scan } from "../lib/scan/deep/security.mjs";

// Assembled at run time so no key-shaped literal is committed.
const KEY = `-----BEGIN ${"RSA PRIVATE KEY"}-----\nAAAA\n`;
const PATTERN = "Private Key Header";

async function scanKeys(allow, paths, listed = paths) {
  const files = { ".gitleaks.toml": `[allowlist]\npaths = ['''${allow}''']\n` };
  for (const p of paths) files[p] = KEY;
  return withFixture("rr-ops-gitleaks", files, async (dir) => {
    const { findings } = await scan(dir, { files: listed });
    return {
      finding: findings.secrets.findings.find((f) => f.pattern === PATTERN),
      context: findings.gitleaks,
    };
  });
}

function assertNotLabelled({ finding, context }, totalFiles) {
  assert.equal(finding.totalFiles, totalFiles);
  assert.equal(finding.fixtureAllowlisted, undefined);
  assert.deepEqual(context.fixtureAllowlisted, []);
}

test("G2-17: one allowlisted file does not label the other matching files", async () => {
  const paths = ["tests/fixtures/dummy.pem", "z/prod.pem", "z/prod2.pem"];
  assertNotLabelled(await scanKeys("tests/fixtures/dummy\\.pem", paths), 3);
});

test("G2-17: files beyond the three reported samples must be allowlisted too", async () => {
  const paths = ["fx/a.pem", "fx/b.pem", "fx/c.pem", "z/prod.pem"];
  const result = await scanKeys("fx/.*", paths);
  assert.deepEqual(result.finding.files, ["fx/a.pem", "fx/b.pem", "fx/c.pem"]);
  assertNotLabelled(result, 4);
});

test("G2-17: a match from the hidden-file pass blocks the label", async () => {
  const paths = ["fx/a.pem", ".secrets/prod.pem"];
  assertNotLabelled(await scanKeys("fx/.*", paths, ["fx/a.pem"]), 2);
});

test("G2-17: a finding is labelled when every matching file is allowlisted", async () => {
  const paths = ["fx/a.pem", "fx/b.pem", "fx/c.pem", "fx/d.pem"];
  const { finding, context } = await scanKeys("fx/.*", paths);
  assert.equal(finding.totalFiles, 4);
  assert.equal(finding.fixtureAllowlisted, true);
  assert.deepEqual(context.fixtureAllowlisted, [PATTERN]);
});

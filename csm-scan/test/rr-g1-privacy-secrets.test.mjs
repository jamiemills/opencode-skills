// Redaction and projection gaps in shared/privacy.mjs and token-families.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  assertArtifactRedacted,
  projectSarif,
  projectSbom,
  redactArtifactValue,
} from "../lib/scan/shared/privacy.mjs";
import { SECRET_TOKEN_FAMILIES } from "../lib/scan/shared/token-families.mjs";

// Secret-shaped values are assembled at run time so none is committed.
const PW = `hunter2${"pass"}`;
const OPAQUE = "q7Zt".repeat(8);
const SLACK = [
  `${"xo"}xb-123456789012-1234567890123-${"AbCdEfGh".repeat(3)}`,
  `${"xo"}xb-1234567890-${"AbCdEfGh".repeat(3)}`,
];

test("F-02 ordinary Slack bot tokens are detected and redacted", () => {
  const family = SECRET_TOKEN_FAMILIES.find(({ name }) => name === "Slack Token");
  for (const token of SLACK) {
    assert.ok(family.re.test(token), "not detected");
    const out = redactArtifactValue(`post --with ${token} now`);
    assert.equal(out, "post --with [redacted] now");
  }
});

test("F-02 Authorization values and prefixed env keys are redacted inside scripts", () => {
  for (const [text, secret] of [
    [`curl -H 'Authorization: Bearer ${OPAQUE}' https://x.test`, OPAQUE],
    [`{"Authorization": "Bearer ${OPAQUE}"}`, OPAQUE],
    [`curl -H "Authorization: Basic ${"am9l".repeat(6)}="`, "am9lam9l"],
    [`MY_PASSWORD=${PW} node server.js`, PW],
    [`cd app && MY_PASSWORD=${PW} node server.js`, PW],
    ["MY_PASSWORD=correcthorsebattery node server.js", "correcthorse"],
    [`SERVICE_API_TOKEN="${OPAQUE}" npm start`, OPAQUE],
    [`run;DB_SECRET=${PW};echo done`, PW],
  ]) {
    const out = redactArtifactValue(text);
    assert.ok(!out.includes(secret), out);
    assert.doesNotThrow(() => assertArtifactRedacted(out));
  }
  for (const clean of [
    "MY_PASSWORD=$OTHER node server.js",
    "MAX_TOKENS=4096 node server.js",
    "Authorization: Bearer <token>",
    "Authorization: Basic authentication",
  ]) {
    assert.equal(redactArtifactValue(clean), clean);
  }
});

test("F-02 any literal Authorization value is redacted, whatever its shape", () => {
  const basic = Buffer.from(["user", "pass"].join(":")).toString("base64");
  for (const [scheme, secret] of [
    ["Bearer", `my${"secret"}${"token"}`],
    ["Bearer", `hunter${2}`],
    ["Basic", basic],
    ["token", "abc"],
    ["Bearer", "authenticationkey"],
    ["Bearer", `pa!ss${"word"}`],
  ]) {
    for (const text of [
      `curl -H 'Authorization: ${scheme} ${secret}' x`,
      `{"Authorization": "${scheme} ${secret}"}`,
      `curl -H 'Authorization: ${scheme} "${secret}"' x`,
    ]) {
      const out = redactArtifactValue(text);
      assert.ok(!out.includes(secret), out);
      assert.doesNotThrow(() => assertArtifactRedacted(out));
    }
  }
  for (const clean of [
    "Authorization: Bearer $TOKEN",
    "Authorization: Bearer ${TOKEN}",
    "Authorization: token ${{ secrets.GITHUB_TOKEN }}",
    "Authorization: Bearer $(cat token.txt)",
    'Authorization: Bearer "$TOKEN"',
    "Uses Authorization: Basic authentication.",
    "const h = { Authorization: 'Bearer ' + token };",
  ]) {
    assert.equal(redactArtifactValue(clean), clean);
  }
});

function listing(seed) {
  let text = "";
  for (let i = seed; text.length < 20_000; i += 1) {
    text += `src/module${i % 991}/file${i % 7919}.js\n`;
  }
  return text;
}

test("X-F-3 clean multi-line path text over 8192 characters is unchanged", () => {
  const wiped = [];
  for (let k = 0; k < 50; k += 1) {
    const text = listing(k * 977);
    if (redactArtifactValue(text) !== text) wiped.push(k);
  }
  assert.deepEqual(wiped, []);
});

test("X-F-3 a secret whose label and value straddle a segment is still redacted", () => {
  const filler = "a clean line of prose\n";
  for (const pad of [8150, 8170, 8180, 8190]) {
    const head = filler.repeat(Math.floor(pad / filler.length)) + "x".repeat(pad % filler.length);
    const text = `${head}\npassword:\n${OPAQUE}\n${filler.repeat(20)}`;
    assert.ok(!redactArtifactValue(text).includes(OPAQUE), `pad ${pad}`);
  }
});

const sbom = (name) => ({
  spdxVersion: "SPDX-2.3",
  packages: [{ SPDXID: "a", name, versionInfo: "20.1.0" }],
});
const sarif = (id) => ({
  version: "2.1.0",
  runs: [{ tool: { driver: { name: "ESLint", rules: [{ id }] } }, results: [{ ruleId: id }] }],
});

test("G2-05 scoped npm names are accepted as SPDX and CycloneDX package names", () => {
  assert.deepEqual(projectSbom(sbom("@types/node")).packageCoordinates, ["%40types/node@20.1.0"]);
  const cyclonedx = { bomFormat: "CycloneDX", components: [{ name: "@scope/pkg" }] };
  assert.deepEqual(projectSbom(cyclonedx).packageCoordinates, ["%40scope/pkg"]);
});

test("G2-05 scoped SARIF rule ids are accepted", () => {
  for (const id of ["@typescript-eslint/no-unused-vars", "@angular-eslint/template/no-any"]) {
    assert.deepEqual(projectSarif(sarif(id)).rules, [`%40${id.slice(1)}`]);
  }
});

test("G2-05 owner identities are still rejected", () => {
  for (const value of ["@octocat", "see @org/team", "@org/team lead", "@org/jane@corp.example"]) {
    assert.throws(() => projectSbom(sbom(value)), { name: "PrivacyError" }, value);
    assert.throws(() => projectSarif(sarif(value)), { name: "PrivacyError" }, value);
  }
  // A scoped name is only a name in a package-name or rule-id position.
  assert.throws(() => projectSbom({ components: [{ name: "a", version: "@org/team" }] }));
  assert.throws(() => projectSbom({ bomFormat: "@org/team", components: [] }));
});

test("X-G2a-3 a SARIF file with 3000 located results projects", () => {
  const result = {
    ruleId: "r",
    level: "error",
    message: { text: "m" },
    locations: [
      { physicalLocation: { artifactLocation: { uri: "a.js" }, region: { startLine: 1 } } },
    ],
  };
  const projection = projectSarif({
    version: "2.1.0",
    runs: [
      { tool: { driver: { name: "t" } }, results: Array.from({ length: 3000 }, () => result) },
    ],
  });
  assert.equal(projection.resultCount, 3000);
});

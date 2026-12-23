// Regression tests for negative practice values (G2-25).

import assert from "node:assert/strict";
import { test } from "node:test";

import { scan } from "../lib/scan/deep/practices/scanner.mjs";
import { withFixture } from "./harness.mjs";

const NO_GIT = { execute: async () => ({ ok: false, stdout: "" }) };

for (const [label, path, text, kind, raw] of [
  ["gate value", "quality/gates.conf", "MIN_COVERAGE=-1\n", "gate-value:mincoverage", "-1"],
  ["line-length", "ruff.toml", "line-length = -1\n", "line-length", "-1"],
  ["huge line-length", "ruff.toml", "line-length = 100000000\n", "line-length", "100000000"],
]) {
  test(`G2-25: an out-of-range ${label} does not fail the dimension`, async () => {
    await withFixture("rr-practices", { [path]: text, Makefile: "a:\n" }, async (root) => {
      const { findings } = await scan(root, {}, NO_GIT);
      const entry = findings.entries.find((e) => e.matchedKey.includes(`:${kind}:`));
      assert.ok(entry, `${kind} entry is retained`);
      assert.equal(entry.count === undefined || entry.count < 100000000, true);
      if (raw === "-1") assert.deepEqual([...entry.kinds], [raw]);
      assert.ok(findings.entries.some((e) => e.path === "Makefile"));
    });
  });
}

// G2-04: lefthook `run:` lines can carry credentials as assignments. The value
// is built at runtime so that no secret-shaped literal is committed.
const MARK = ["FA", "KE"].join("");

async function hookKinds(lefthook) {
  return withFixture("rr-lefthook", { "lefthook.yml": lefthook }, async (root) => {
    const { findings } = await scan(root, {}, NO_GIT);
    assert.equal(JSON.stringify(findings).includes(MARK), false, "no planted value is published");
    assert.equal(/hunter|sekrit/i.test(JSON.stringify(findings)), false);
    return findings.entries.find((e) => e.matchedKey.includes(":hook-commands:"))?.kinds ?? [];
  });
}

const HOOK_SHAPES = {
  commands: (run) => `pre-commit:\n  commands:\n    t:\n      run: ${run}\n`,
  jobs: (run) => `pre-commit:\n  jobs:\n    - name: t\n      run: ${run}\n`,
  "group.jobs": (run) =>
    `pre-commit:\n  jobs:\n    - group:\n        jobs:\n          - name: t\n            run: ${run}\n`,
};

const RUN_LINES = [
  [`DB_PASSWORD=hunter2${MARK}x9 npm test`, ["npm"]],
  [`A=hunter${MARK} B+=sekrit${MARK} C= npm test`, ["npm"]],
  [`PW="my ${MARK} words" npm test`, ["npm"]],
  [`PW='my ${MARK} words' npm test`, ["npm"]],
  [`PW=hunter\\ ${MARK} npm test`, ["npm"]],
  [`PW=$(echo node ${MARK}) npm test`, ["npm"]],
  [`env PW=hunter${MARK} npm test`, ["npm"]],
  [`env -i -u HOME PW=hunter${MARK} jest`, ["jest"]],
  [`export PW=hunter${MARK}; npm test`, ["npm"]],
  [`export PW=hunter${MARK} && set -e && pytest`, ["pytest"]],
  [`PW=hunter${MARK}; golangci-lint run`, ["golangci-lint"]],
  [`PW=hunter${MARK}`, []],
  [`export PW=hunter${MARK}`, []],
  [`sekrit${MARK} --now`, ["[redacted]"]],
  [`https://user:hunter${MARK}@host.example/x`, ["[redacted]"]],
  // A group is entered, and no program name ever holds whitespace.
  [`(cd web && npm test)`, ["npm"]],
  [`( npm test )`, ["npm"]],
  [`(npm test)`, ["npm"]],
  [`(PW=hunter${MARK} npm test)`, ["npm"]],
  [`(cd packages/a && npm run lint) && npm test`, ["npm"]],
  [`{ PW=hunter${MARK} npm test; }`, ["npm"]],
  [`! PW=hunter${MARK} jest`, ["jest"]],
  [`$(npm bin)/eslint x`, ["[redacted]"]],
  [`$(go env GOPATH)/bin/golangci-lint run`, ["[redacted]"]],
  [`\`npm bin\`/eslint .`, ["[redacted]"]],
  [`npm"x ${MARK}" test`, ["[redacted]"]],
  [`# set up (don't skip)\nnpm test`, ["npm"]],
];

for (const [shape, lefthook] of Object.entries(HOOK_SHAPES)) {
  test(`G2-04: lefthook ${shape} report the command and no assignment value`, async () => {
    for (const [run, expected] of RUN_LINES) {
      const kinds = await hookKinds(lefthook(JSON.stringify(run)));
      assert.deepEqual([...kinds], expected, run);
    }
    assert.deepEqual([...(await hookKinds(lefthook(`PW=hunter2${MARK} npm test`)))], ["npm"]);
  });
}

const block = (header, lines, pad) => [header, ...lines.map((line) => `${pad}${line}`)].join("\n");

test("FU-070 block-style lefthook run yields a redacted-safe program name", async () => {
  const secret = `hunter2${MARK}`;
  const shapes = {
    commands: (header, lines) =>
      `pre-commit:\n  commands:\n    a:\n      ${block(`run: ${header}`, lines, "        ")}\n`,
    jobs: (header, lines) =>
      `pre-commit:\n  jobs:\n    - ${block(`run: ${header}`, lines, "        ")}\n      name: a\n`,
  };
  for (const [shape, build] of Object.entries(shapes)) {
    for (const header of ["|", "|-", ">", ">-", "| # note"]) {
      assert.deepEqual([...(await hookKinds(build(header, ["npm test"])))], ["npm"], shape);
    }
    for (const [header, lines, expected] of [
      ["|", [`PW=${secret} \\`, "npm test"], ["npm"]],
      ["|", [`export PW=${secret}`, "", `# ${secret}`, "npm test"], ["npm"]],
      [">-", [`PW=${secret}`, "npm test"], ["npm"]],
      ["|", [`cat <<EOF`, secret, "EOF", "npm test"], ["[redacted]"]],
      ["|", ["export A=1 <<EOF", "npm", secret, "EOF"], []],
      ["|", [secret, "npm test"], ["[redacted]"]],
    ]) {
      const kinds = [...(await hookKinds(build(header, lines)))];
      assert.deepEqual(kinds, expected, `${shape} ${header} ${lines[0].split("=")[0]}`);
      assert.doesNotMatch(JSON.stringify(kinds), new RegExp(MARK));
    }
  }
  // Text that is not a well-formed block stays unverified.
  const broken = "pre-commit:\n  commands:\n    a:\n      run: |\n          npm test\n        x\n";
  assert.deepEqual([...(await hookKinds(broken))], []);
});

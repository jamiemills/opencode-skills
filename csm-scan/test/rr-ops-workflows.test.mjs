// G2-15 (workflow YAML styles) and G2-16 (Dockerfile / compose / GitLab /
// shutdown-handler parsing).
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { runScanner, withFixture } from "./harness.mjs";

const OPS = fileURLToPath(new URL("../lib/scan/deep/operations.mjs", import.meta.url));
const DOCS = fileURLToPath(new URL("../lib/scan/deep/documentation.mjs", import.meta.url));
const SHA = "a".repeat(40);

async function scanFiles(files) {
  return withFixture("rr-ops-wf", files, async (dir) => {
    const r = await runScanner(OPS, dir, { files: Object.keys(files) });
    return r.findings;
  });
}

const github = (findings) => findings.ci.find((c) => c.platform === "GitHub Actions");

test("G2-15: step items level with the steps: key are scanned", async () => {
  const f = await scanFiles({
    ".github/workflows/a.yml":
      "on: push\njobs:\n  a:\n    runs-on: x\n    steps:\n    - run: ruff check\n    - name: m\n      run: |\n        mypy .\n    needs: b\n",
  });
  assert.deepEqual(github(f).stepTools, ["mypy", "ruff"]);
  assert.deepEqual(github(f).workflows[0].jobs[0].needs, ["b"]);
});

test("G2-15: four-space indented workflows yield jobs, triggers and steps", async () => {
  const f = await scanFiles({
    ".github/workflows/four.yml": `name: ci4
on:
    pull_request:
jobs:
# a column-zero comment does not end the jobs block
    lint:
        runs-on: x
        permissions:
            contents: write
        steps:
            - run: ruff check
            - uses: actions/checkout@v4
`,
  });
  const gh = github(f);
  assert.deepEqual(gh.triggers, ["pull_request"]);
  assert.deepEqual(gh.jobs, ["lint"]);
  assert.deepEqual(gh.stepTools, ["ruff"]);
  assert.deepEqual(gh.workflows[0].jobs[0].runsOn, ["x"]);
  assert.deepEqual(gh.workflows[0].jobs[0].permissions, { contents: "write" });
  assert.deepEqual(gh.workflows[0].pins, [
    { action: "actions/checkout", ref: "v4", version: null },
  ]);
});

test("G2-15: quoted uses and inline / commented permissions are read", async () => {
  const f = await scanFiles({
    ".github/workflows/two.yml": `name: ci
on: push
permissions: read-all # read only
jobs:
  a:
    permissions: write-all
    runs-on: x
    steps:
      - uses: "actions/checkout@${SHA}" # v4
  b:
    permissions: {contents: write}
    runs-on: x # hosted
`,
    ".github/workflows/three.yml":
      "on: push\npermissions: # scopes below\n  id-token: write # oidc\njobs:\n  a:\n    runs-on: x\n",
  });
  const [three, two] = github(f).workflows;
  assert.deepEqual(two.permissions, { all: "read-all" });
  assert.deepEqual(two.jobs[0].permissions, { all: "write-all" });
  assert.deepEqual(two.jobs[1].permissions, { contents: "write" });
  assert.deepEqual(two.jobs[1].runsOn, ["x"]);
  assert.deepEqual(two.pins, [{ action: "actions/checkout", sha: "aaaaaaaa", version: "v4" }]);
  assert.deepEqual(two.escalatedScopes, ["all: write-all", "contents: write"]);
  assert.deepEqual(three.permissions, { "id-token": "write" });
});

test("G2-16: Dockerfile USER, --platform and CMD facts", async () => {
  const f = await scanFiles({
    Dockerfile:
      "FROM --platform=$BUILDPLATFORM node:20 AS build\nRUN true\nFROM node:20-slim\n# trailing backslash \\\nUSER app\nHEALTHCHECK --interval=5s \\\n  CMD true\n",
    "Dockerfile.dev": 'FROM node:20 AS base\nUSER node\nFROM base\nCMD ["node"]\n',
    "Dockerfile.prod": "FROM node:20\nUSER app\nUSER root\n",
    "Dockerfile.staging": "FROM node:20 AS build\nUSER app\nFROM alpine\n",
  });
  const by = Object.fromEntries(f.dockerfiles.map((d) => [d.name, d]));
  assert.equal(by.Dockerfile.hasUser, true);
  assert.deepEqual(by.Dockerfile.baseImages, ["node:20", "node:20-slim"]);
  assert.equal(by.Dockerfile.hasCmd, false);
  assert.equal(by.Dockerfile.hasHealthcheck, true);
  assert.equal(by["Dockerfile.dev"].hasUser, true, "USER inherited from the parent stage");
  assert.equal(by["Dockerfile.dev"].hasCmd, true);
  assert.equal(by["Dockerfile.prod"].hasUser, false, "final USER is root");
  assert.equal(by["Dockerfile.staging"].hasUser, false, "USER only in the build stage");
});

test("G2-16: compose services, dependencies and volumes", async () => {
  const f = await scanFiles({
    "docker-compose.yml": `services:
    my-api:
        image: x
        depends_on:
            db:
                condition: service_healthy
    web:
        image: y
        depends_on:
            - my-api
            - db
        ports:
            - "80"
    db:
        image: z
        depends_on: [cache-1]
networks:
    front-end:
volumes:
    pg-data:
    cache:
`,
  });
  const [compose] = f.dockerCompose.services;
  assert.deepEqual(compose.names, ["my-api", "web", "db"]);
  assert.deepEqual(compose.dependencies, {
    "my-api": ["db"],
    web: ["my-api", "db"],
    db: ["cache-1"],
  });
  assert.deepEqual(f.dockerCompose.volumes, ["pg-data", "cache"]);
  assert.deepEqual(f.dockerCompose.networks, ["front-end"]);
});

test("G2-16: GitLab stages survive as the last block, in any list style", async () => {
  for (const content of [
    "image: x\nstages:\n  - build\n  - test\n",
    "stages:\n- build\n- test # unit\n",
    'stages: [build, "test"]\nimage: x\n',
  ]) {
    const f = await scanFiles({ ".gitlab-ci.yml": content });
    const gitlab = f.ci.find((c) => c.platform === "GitLab CI");
    assert.deepEqual(gitlab.stages, ["build", "test"], JSON.stringify(content));
  }
});

test("G2-16: process.on('exit') handlers are detected", async () => {
  const f = await scanFiles({ "s.js": "process.on('exit', () => {});\n" });
  assert.deepEqual(f.gracefulShutdown, [{ pattern: "Process exit handler", fileCount: 1 }]);
});

test("G2-15: quoted job ids, keys and scopes keep their jobs and steps", async () => {
  const f = await scanFiles({
    ".github/workflows/a.yml": `"on":
  "push":
"jobs":
  "a":
    "runs-on": x
    'permissions':
      "contents": write # c
    "steps":
      - "run": ruff check
  'b-2':
    runs-on: y
    needs: ["a"]
    steps:
      - run: mypy .
`,
  });
  const ci = github(f);
  assert.deepEqual(ci.jobs, ["a", "b-2"]);
  assert.deepEqual(ci.triggers, ["push"]);
  assert.deepEqual(ci.stepTools, ["mypy", "ruff"]);
  assert.deepEqual(
    ci.workflows[0].jobs.map(({ id, runsOn, needs }) => [id, runsOn, needs]),
    [
      ["a", ["x"], []],
      ["b-2", ["y"], ["a"]],
    ],
  );
  assert.deepEqual(ci.workflows[0].jobs[0].permissions, { contents: "write" });
});

test("G2-15: pins with quotes or a multi-word comment give action, ref and short sha", async () => {
  const f = await scanFiles({
    ".github/workflows/a.yml": `on: push
jobs:
  a:
    runs-on: x
    steps:
      - uses: actions/checkout@${SHA} # v4 pinned by renovate
      - uses: "actions/cache@v4" # tag: v4.1
      - uses: 'actions/setup-node@v4' # don't bump
      - uses: actions/upload-artifact@v4 # v4.3.1
`,
  });
  assert.deepEqual(github(f).workflows[0].pins, [
    { action: "actions/checkout", sha: "aaaaaaaa", version: "v4" },
    { action: "actions/cache", ref: "v4", version: "v4.1" },
    { action: "actions/setup-node", ref: "v4", version: null },
    { action: "actions/upload-artifact", ref: "v4", version: "v4.3.1" },
  ]);
});

test("G2-15: flow lists spanning several lines give triggers, needs and labels", async () => {
  for (const on of [
    "on:\n  [push,\n   pull_request]\n",
    "on: [push, # a ] in a comment\n  pull_request]\n",
    "on:\n  [\n    push,\n    pull_request\n  ]\n",
    "on: {push: {branches: [main]},\n  pull_request: {}}\n",
  ]) {
    const f = await scanFiles({
      ".github/workflows/a.yml": `${on}jobs:\n  a:\n    runs-on: [self-hosted,\n      linux]\n    needs:\n      [b,\n       c]\n    steps:\n      - run: |\n          x=[\n          ruff check\n      - run: mypy .\n`,
    });
    const ci = github(f);
    assert.deepEqual(ci.triggers, ["push", "pull_request"], on);
    assert.deepEqual(ci.workflows[0].jobs[0].runsOn, ["self-hosted", "linux"], on);
    assert.deepEqual(ci.workflows[0].jobs[0].needs, ["b", "c"], on);
    assert.deepEqual(ci.stepTools, ["mypy", "ruff"], on);
  }
});

test("W22: a quoted USER root is still root", async () => {
  for (const [user, expected] of [
    ['"root"', false],
    ["'0:0'", false],
    ['"root":"root"', false],
    ['"app"', true],
  ]) {
    const f = await scanFiles({ Dockerfile: `FROM node:20\nUSER ${user}\n` });
    assert.equal(f.dockerfiles[0].hasUser, expected, user);
  }
});

test("W22: multi-line GitLab stages and compose depends_on flow lists are joined", async () => {
  const f = await scanFiles({
    ".gitlab-ci.yml": 'stages: [build,\n  "test"]\nimage: x\n',
    "compose.yaml":
      "services:\n  web:\n    depends_on: [db,\n      cache]\n  db: {image: x}\n  cache: {image: y}\n",
  });
  assert.deepEqual(f.ci.find((c) => c.platform === "GitLab CI").stages, ["build", "test"]);
  assert.deepEqual(f.dockerCompose.services[0].dependencies.web, ["db", "cache"]);
});

test("X-G2b-3: uses: text inside a block scalar is not an action pin", async () => {
  const headers = ["|", ">", "|-", ">+", "|2", "|2-", "|-2 # c", "!!str |"];
  for (const header of headers) {
    const f = await scanFiles({
      ".github/workflows/a.yml": `on: push
jobs:
  a:
    runs-on: x
    steps:
      - run: ${header}
          cat <<EOF
          uses: evil/x@v1
          - uses: evil/y@v1

          uses: pypa/gh-action-pypi-publish@release/v1
          EOF
      - uses: a/b@${SHA} # v1.2.3
      - name: n
        with:
          script: ${header}
            uses: evil/z@v1
        uses: c/d@v2 # v2
  call:
    uses: o/r/.github/workflows/x.yml@v3
`,
    });
    const workflow = github(f).workflows[0];
    assert.deepEqual(
      workflow.pins.map((pin) => pin.action),
      ["a/b", "c/d", "o/r"],
      header,
    );
    assert.equal(workflow.pins[0].version, "v1.2.3", header);
    assert.equal(workflow.releasePipeline, null, header);
  }
});

test("X-G2b-3: heredoc text does not set the publishing OIDC facts", async () => {
  const f = await scanFiles({
    ".github/workflows/release.yml": `name: release
on: push
jobs:
  a:
    runs-on: x
    steps:
      - run: |
          cat <<EOF
          uses: pypa/gh-action-pypi-publish@v1
            id-token: write
          EOF
`,
  });
  const release = github(f).workflows[0].releasePipeline;
  assert.equal(release.oidc, false);
  assert.equal(release.skipExisting, false);
});

test("X-G2b-3: an indicator on its own line keeps the sibling keys of a list item", async () => {
  const f = await scanFiles({
    ".github/workflows/a.yml": `on: push
jobs:
  a:
    runs-on: x
    steps:
      - name:
          |
          uses: evil/x@v1
        uses: a/b@v1
      - - name:
            >-
            uses: evil/y@v1
          uses: c/d@v1
      - "run" : |
          uses: evil/z@v1
      - uses: e/f@v1
`,
  });
  assert.deepEqual(
    github(f).workflows[0].pins.map((pin) => pin.action),
    ["a/b", "c/d", "e/f"],
  );
});

test("X-G2b-3: skip-existing inside a block scalar is not a publishing fact", async () => {
  const f = await scanFiles({
    ".github/workflows/release.yml": `name: release
on: push
jobs:
  a:
    runs-on: x
    steps:
      - run: |
          skip-existing: true
      - uses: pypa/gh-action-pypi-publish@v1
`,
  });
  assert.equal(github(f).workflows[0].releasePipeline.skipExisting, false);
});

test("X-G2b-3: a long run of spaces after a word is scanned in linear time", async () => {
  const gap = " ".repeat(200_000);
  const started = performance.now();
  const f = await scanFiles({
    ".github/workflows/a.yml": `on: push
jobs:
  a:
    runs-on: x
    steps:
      - run: echo${gap}y
      - name: n
        foo${gap}
      - "run"${gap}: |
          uses: evil/x@v1
      - uses: a/b@v1
`,
  });
  const elapsed = performance.now() - started;
  assert.deepEqual(
    github(f).workflows[0].pins.map((pin) => pin.action),
    ["a/b"],
  );
  assert.ok(elapsed < 20_000, `scan took ${Math.round(elapsed)} ms`);
});

test("FU-059 heredoc USER and backtick fence info", async () => {
  const f = await scanFiles({
    Dockerfile: 'FROM a:1\nRUN <<EOF\nUSER app\nEXPOSE 1\nEOF\nCOPY <<-"CFG" /c\n\tCMD x\n\tCFG\n',
    "Dockerfile.dev": "FROM a:1\nRUN <<EOF\necho\nEOF\nUSER app\n",
    // an unterminated heredoc hides nothing
    "Dockerfile.prod": "FROM a:1\nRUN <<EOF\nUSER app\n",
  });
  const by = Object.fromEntries(f.dockerfiles.map((d) => [d.name, d]));
  assert.equal(by.Dockerfile.hasUser, false);
  assert.equal(by.Dockerfile.hasCmd, false);
  assert.deepEqual(by.Dockerfile.exposedPorts, []);
  assert.equal(by["Dockerfile.dev"].hasUser, true);
  assert.equal(by["Dockerfile.prod"].hasUser, true);

  const readme = "# T\n\n``` a`b\n\n## Install\n\n## Usage\n";
  await withFixture("rr-ops-fence", { "README.md": readme }, async (dir) => {
    const r = await runScanner(DOCS, dir, { files: ["README.md"] });
    assert.equal(r.findings.readme.sections, 3);
  });
});

test("FV11 a final scratch stage still counts as a stage", async () => {
  const f = await scanFiles({
    Dockerfile: "FROM a:1 AS b\nRUN x\nFROM scratch\nCOPY --from=b /a /a\n",
    "Dockerfile.dev": "FROM scratch\nCOPY a /a\n",
  });
  const by = Object.fromEntries(f.dockerfiles.map((d) => [d.name, d]));
  assert.equal(by.Dockerfile.isMultiStage, true);
  assert.deepEqual(by.Dockerfile.baseImages, ["a:1"]);
  assert.equal(by["Dockerfile.dev"].isMultiStage, false);
});

// Judges growth, not speed, so a slow or loaded machine does not fail it: an
// input four times the size must not cost near the quadratic sixteen times.
// Best of a few samples; the 30s ceiling only guards against a hang.
async function assertLinear(label, size, measure) {
  const sample = async (length) => {
    const elapsed = await measure(length);
    assert.ok(elapsed < 30_000, `${label}: ${Math.round(elapsed)}ms`);
    return elapsed;
  };
  let small = Infinity;
  for (let i = 0; i < 3; i++) small = Math.min(small, await sample(size));
  const limit = 8 * Math.max(small, 25);
  let large = Infinity;
  for (let i = 0; i < 3 && large >= limit; i++) large = Math.min(large, await sample(4 * size));
  assert.ok(large < limit, `${label}: ${Math.round(small)}ms, then ${Math.round(large)}ms at 4x`);
}

// The time to scan a repository whose one workflow has these steps.
const workflowOf = (steps) => `on: push\njobs:\n  a:\n    steps:\n${steps}`;
const scanTime = (build) => (length) => {
  const files = { ".github/workflows/a.yml": workflowOf(build(length)) };
  return withFixture("rr-ops-time", files, async (dir) => {
    const started = performance.now();
    await runScanner(OPS, dir, { files: Object.keys(files) });
    return performance.now() - started;
  });
};

const pinsOf = async (steps) =>
  github(await scanFiles({ ".github/workflows/a.yml": workflowOf(steps) })).workflows[0].pins.map(
    (pin) => `${pin.action}@${pin.ref}`,
  );

test("X3-G206-1 escaped quote in a block-scalar key", async () => {
  assert.deepEqual(
    await pinsOf(
      "      - 'it''s': |\n          uses: evil/one@v1\n      - 'a'' b' : >-\n          uses: evil/two@v1\n      - uses: ok/act@v1\n",
    ),
    ["ok/act@v1"],
  );
  for (const header of [
    (length) => `      - '${"''".repeat(length / 2)}`,
    (length) => `      - '${"'' :".repeat(length / 4)}`,
    (length) => `      - ${"- ".repeat(length / 2)}'`,
    (length) => `      - a${" ".repeat(length)}x`,
  ]) {
    const steps = (length) => `${header(length)}\n      - uses: ok/act@v1\n`;
    await assertLinear(header(8), 100_000, scanTime(steps));
  }
});

test("X3-G206-2 multi-line quoted scalars are not pins", async () => {
  for (const scalar of [
    '      - run: "echo\n          uses: evil/two@v1\n          done"\n',
    "      - name: 'x\n          uses: evil/three@v1'\n",
    '      - run: "a \\"\n          uses: evil/four@v1\n          b\\\\" # end\n',
    "      - name: 'it''s\n          uses: evil/five@v1\n          it''s'\n",
    '      - run:\n          "echo\n          uses: evil/six@v1"\n',
    '      - "echo\n        uses: evil/seven@v1"\n',
  ]) {
    assert.deepEqual(await pinsOf(`${scalar}      - uses: ok/act@v1\n`), ["ok/act@v1"], scalar);
  }
  // Quotes that do not open a multi-line scalar hide nothing.
  for (const scalar of [
    "      - name: don't stop\n",
    '      - name: "closed" # it\'s\n',
    "      # - name: 'commented\n",
    "      - name: plain\n          'continued\n",
    "      - name: 'never closed\n",
    "      - run: |\n          echo 'x\n",
  ]) {
    assert.deepEqual(await pinsOf(`${scalar}      - uses: ok/act@v1\n`), ["ok/act@v1"], scalar);
  }
  await assertLinear(
    "escaped quotes",
    10_000,
    scanTime((lines) => '      - "\\"\n'.repeat(lines)),
  );
});

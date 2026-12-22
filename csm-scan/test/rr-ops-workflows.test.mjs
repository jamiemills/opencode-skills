// G2-15 (workflow YAML styles) and G2-16 (Dockerfile / compose / GitLab /
// shutdown-handler parsing).
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { runScanner, withFixture } from "./harness.mjs";

const OPS = fileURLToPath(new URL("../lib/scan/deep/operations.mjs", import.meta.url));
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

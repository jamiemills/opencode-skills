"use strict";

// Regression tests for the env scrub and thin worker (review findings B-08, B-09, B-10).

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { scrubChildEnv } from "../csm-orchestrate/lib/env-scrub.mjs";
import { createThinWorkerAdapter } from "../csm-orchestrate/lib/thin-worker-adapter.mjs";
import { scrubChildEnv as executorScrub } from "../scripts/lib/agent-session-executor.mjs";

const workerScript = fileURLToPath(new URL("../scripts/run-worker.mjs", import.meta.url));

const SENSITIVE = [
  "DATABASE_URL",
  "REDIS_URL",
  "PGPASSWORD",
  "MYSQL_PWD",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "KUBECONFIG",
  "DOCKER_AUTH_CONFIG",
  "OPENAI_APIKEY",
  "github_token",
  "aws_secret_access_key",
  "npm_config__auth",
  "npm_config_//registry.npmjs.org/:_authToken",
  "CLIENT_SECRET_VALUE",
  "TOKEN",
  "PASSWORD",
  "GITHUB_PAT",
  "NODE_OPTIONS",
  "GIT_ASKPASS",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_VALUE_0",
  "SESSION_COOKIE",
  "https_proxy",
  "DB_PASS",
  "SMTP_PASS",
  "MYSQL_PASS",
  "DB_CREDS",
  "API_KEYS",
  "ACCESSTOKEN",
  "GITHUBTOKEN",
  "PRIVATEKEY",
  "OAUTH",
  "SLACK_WEBHOOK_URL",
  "DATABASE_URL_RO",
  "SESSION",
  "SESSION_ID",
  "FTP_PROXY",
  "npm_config_proxy",
  "npm_config_https_proxy",
];
const BENIGN = [
  "PATH",
  "HOME",
  "PWD",
  "OLDPWD",
  "TERM_SESSION_ID",
  "GIT_AUTHOR_NAME",
  "GIT_CONFIG_GLOBAL",
  "TOKENIZERS_PARALLELISM",
  "CSM_AGENT_SESSION_EXEC",
  "XDG_CONFIG_HOME",
  "TMPDIR",
  "CSM_AGENT_SESSION_APPROVED",
];

test("B-08: the env scrub removes credential-shaped keys in any letter case", () => {
  const base = Object.fromEntries([...SENSITIVE, ...BENIGN].map((name) => [name, "x"]));
  base.REGISTRY_ENDPOINT = ["https://user", "pw@registry.example.invalid/"].join(":");
  base.REMOTE_ENDPOINT = ["https://opaque-value", "git.example.invalid/repo"].join("@");
  for (const scrub of [scrubChildEnv, executorScrub])
    assert.deepEqual(Object.keys(scrub(base)).toSorted(), BENIGN.toSorted());
});

async function handlerFile(t, source) {
  const dir = await mkdtemp(join(tmpdir(), "csm-rr-worker-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "handler.mjs");
  await writeFile(path, source);
  return { dir, path };
}

const BIG = `export const execute = async () => ({ status: "completed", artifacts: [{ blob: "\u00e9".repeat(200000) }] });`;

test("B-09: run-worker flushes a large result through a pipe before exiting", async (t) => {
  const { dir, path } = await handlerFile(t, BIG);
  const invocation = join(dir, "invocation.json");
  await writeFile(invocation, "{}\n");
  const child = spawn(
    process.execPath,
    [workerScript, "--invocation", invocation, "--handler", path],
    {
      env: { ...process.env, CSM_AGENT_SESSION_EXEC: "1" },
      stdio: ["ignore", "pipe", "ignore"],
    },
  );
  const chunks = [];
  child.stdout.on("data", (chunk) => chunks.push(chunk));
  const code = await new Promise((resolve) => child.on("close", resolve));
  assert.equal(code, 0);
  const result = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  assert.equal(result.artifacts[0].blob.length, 200000);
});

test("B-09: the adapter returns a large completed result intact", async (t) => {
  const { path } = await handlerFile(t, BIG);
  const adapter = createThinWorkerAdapter({ workerScript, handlerPath: path });
  const result = await adapter.invoke({});
  assert.equal(result.status, "completed", result.failure?.message);
  assert.equal(result.evidence[0].blob, "\u00e9".repeat(200000));
});

test("B-09: an oversized result is refused with its own code", async (t) => {
  const { path } = await handlerFile(t, BIG);
  const adapter = createThinWorkerAdapter({
    workerScript,
    handlerPath: path,
    maxOutputBytes: 1024,
  });
  const result = await adapter.invoke({});
  assert.equal(result.status, "blocked");
  assert.equal(result.failure.code, "thin-worker-result-too-large");
});

const SLOW = `export const execute = async () => { await new Promise((r) => setTimeout(r, 30000)); };`;

test("B-10: a timeout is classed as a timeout", async (t) => {
  const { path } = await handlerFile(t, SLOW);
  const adapter = createThinWorkerAdapter({ workerScript, handlerPath: path, timeoutMs: 400 });
  const result = await adapter.invoke({});
  assert.equal(result.status, "failed");
  assert.deepEqual([result.failure.class, result.failure.code], ["timeout", "thin-worker-timeout"]);
});

test("B-10: an abort mid-run is classed as cancelled", async (t) => {
  const { path } = await handlerFile(t, SLOW);
  const adapter = createThinWorkerAdapter({ workerScript, handlerPath: path, timeoutMs: 20000 });
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 400);
  const result = await adapter.invoke({}, { signal: controller.signal });
  assert.equal(result.status, "failed");
  assert.deepEqual([result.failure.class, result.failure.code], ["timeout", "cancelled"]);
});

test("B-10: a grandchild holding stdout neither delays the timeout nor survives it", async (t) => {
  const { dir, path } = await handlerFile(t, "");
  const late = join(dir, "late.txt");
  const script = `setTimeout(() => require("node:fs").writeFileSync(${JSON.stringify(late)}, "x"), 4000)`;
  await writeFile(
    path,
    `import { spawn } from "node:child_process";
export const execute = async () => {
  spawn(process.execPath, ["-e", ${JSON.stringify(script)}], { stdio: "inherit" });
  await new Promise((r) => setTimeout(r, 30000));
};`,
  );
  const adapter = createThinWorkerAdapter({ workerScript, handlerPath: path, timeoutMs: 1000 });
  const started = Date.now();
  const result = await adapter.invoke({});
  assert.equal(result.failure.code, "thin-worker-timeout");
  assert.ok(Date.now() - started < 3000, `settled after ${Date.now() - started}ms`);
  await new Promise((resolve) => setTimeout(resolve, 4500));
  await assert.rejects(
    import("node:fs/promises").then((fs) => fs.stat(late)),
    { code: "ENOENT" },
  );
});

test("B-10: a completed worker is not held open by a grandchild's stdout", async (t) => {
  const { path } = await handlerFile(
    t,
    `import { spawn } from "node:child_process";
export const execute = async () => {
  spawn(process.execPath, ["-e", "setTimeout(() => {}, 8000)"], { stdio: "inherit" });
  return { status: "completed" };
};`,
  );
  const adapter = createThinWorkerAdapter({ workerScript, handlerPath: path, timeoutMs: 5000 });
  const started = Date.now();
  const result = await adapter.invoke({});
  assert.equal(result.status, "completed", result.failure?.message);
  assert.ok(Date.now() - started < 4000, `settled after ${Date.now() - started}ms`);
});

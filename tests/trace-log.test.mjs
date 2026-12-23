"use strict";

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { repoCommonDir, repoLogPath } from "../scripts/lib/repo-state.mjs";
import { appendTrace, recordDecision } from "../scripts/lib/trace-log.mjs";
import { verifyTraces } from "../scripts/verify-traces.mjs";
import { isUtc, utcNow } from "../scripts/lib/utc.mjs";

const REQUIRED_FIELDS = ["ts", "runId", "actor", "action", "target", "justification", "outcome"];
const TRACE_MODULE = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "scripts",
  "lib",
  "trace-log.mjs",
);
const CONCURRENCY = 16;
const MAX_LINE_BYTES = 512 * 1024;

function baseEntry(overrides = {}) {
  return {
    runId: "run-20260101t000000z-abc123",
    actor: "trace-test",
    action: "append",
    target: "tests/trace-log.test.mjs",
    justification: "exercise the append-only trace log",
    outcome: "ok",
    ...overrides,
  };
}

async function readLines(file) {
  return (await readFile(file, "utf8")).split("\n").filter((line) => line.length > 0);
}

// Isolate the layers the default writer resolves (user config via
// XDG_CONFIG_HOME/HOME, project override via CSM_TRACE_LOG) inside a throwaway
// temp dir so the host's real ~/.config/csm/skills.json can never choose the
// default path in a test. Returns the temp dir plus a restore() to call in
// finally.
function isolateTraceConfigEnv(extra = {}) {
  const original = {
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    HOME: process.env.HOME,
    CSM_TRACE_LOG: process.env.CSM_TRACE_LOG,
  };
  const xdg = realpathSync(mkdtempSync(join(tmpdir(), "csm-trace-config-")));
  process.env.XDG_CONFIG_HOME = xdg;
  process.env.HOME = xdg;
  delete process.env.CSM_TRACE_LOG;
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return {
    xdg,
    restore() {
      for (const [key, value] of Object.entries(original)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    },
  };
}

// A writer that waits on a start barrier (a sentinel file) before appending
// exactly one distinguishable line, so every child contends on the same file.
const WORKER_SOURCE = String.raw`
import { existsSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const [modulePath, file, token, readyPath, barrierPath] = process.argv.slice(2);
try {
  const { appendTrace } = await import(pathToFileURL(modulePath).href);
  writeFileSync(readyPath, token, "utf8");
  while (!existsSync(barrierPath)) await sleep(1);
  await appendTrace(
    {
      runId: "run-concurrent-" + token,
      actor: "trace-concurrency",
      action: "append",
      target: "tests/trace-log.test.mjs",
      justification: "barrier token " + token,
      outcome: "ok",
    },
    { file },
  );
} catch (error) {
  process.stderr.write(String(error && error.stack ? error.stack : error));
  process.exitCode = 1;
}
`;

function spawnWriter(workerPath, file, token, readyPath, barrierPath) {
  return new Promise((resolvePromise) => {
    const child = spawn(
      process.execPath,
      [workerPath, TRACE_MODULE, file, token, readyPath, barrierPath],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("close", (code) => resolvePromise({ code, stderr, token }));
  });
}

test("utcNow returns a UTC ISO-8601 timestamp and isUtc accepts only Z strings", () => {
  const now = utcNow();
  assert.ok(now.endsWith("Z"));
  assert.ok(isUtc(now));
  assert.ok(isUtc("2026-01-01T00:00:00.000Z"));
  assert.ok(!isUtc("2026-01-01T00:00:00+00:00"));
  assert.ok(!isUtc("2026-01-01T00:00:00"));
  assert.ok(!isUtc("not-a-dateZ"));
  assert.ok(!isUtc(undefined));
});

test("appendTrace defaults to the shared repo log at <mainRoot>/.agents/logs/trace.jsonl", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "csm-trace-repo-")));
  const originalCwd = process.cwd();
  const env = isolateTraceConfigEnv();
  try {
    execFileSync("git", ["init", "--quiet"], { cwd: root, stdio: "ignore" });
    process.chdir(root);
    const expected = join(root, ".agents", "logs", "trace.jsonl");
    assert.ok(isAbsolute(repoLogPath(root)));
    assert.equal(repoLogPath(root), expected);
    assert.ok(
      !expected.startsWith(join(root, ".git") + sep),
      "the default log must NOT live under .git",
    );
    const { file } = await appendTrace(baseEntry());
    assert.equal(file, expected);
    const lines = await readLines(expected);
    assert.equal(lines.length, 1);
    assert.ok(JSON.parse(lines[0]).ts.endsWith("Z"));
  } finally {
    process.chdir(originalCwd);
    env.restore();
    rmSync(root, { recursive: true, force: true });
    rmSync(env.xdg, { recursive: true, force: true });
  }
});

test("an absolute CSM_TRACE_LOG redirects the default write to the configured path", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "csm-trace-repo-")));
  const customDir = realpathSync(mkdtempSync(join(tmpdir(), "csm-trace-custom-")));
  const configured = join(customDir, "configured-trace.jsonl");
  const originalCwd = process.cwd();
  const env = isolateTraceConfigEnv({ CSM_TRACE_LOG: configured });
  try {
    execFileSync("git", ["init", "--quiet"], { cwd: root, stdio: "ignore" });
    process.chdir(root);
    const { file } = await appendTrace(baseEntry());
    assert.equal(file, configured, "the configured path is honoured");
    assert.ok(existsSync(configured), "the record was written to the configured path");
    assert.ok(
      !existsSync(join(root, ".agents", "logs", "trace.jsonl")),
      "the default path was not written",
    );
  } finally {
    process.chdir(originalCwd);
    env.restore();
    rmSync(root, { recursive: true, force: true });
    rmSync(customDir, { recursive: true, force: true });
    rmSync(env.xdg, { recursive: true, force: true });
  }
});

test("a fresh default append never writes the legacy <git-common-dir>/csm/logs/trace.jsonl", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "csm-trace-legacy-")));
  const originalCwd = process.cwd();
  const env = isolateTraceConfigEnv();
  try {
    execFileSync("git", ["init", "--quiet"], { cwd: root, stdio: "ignore" });
    const legacy = join(repoCommonDir(root), "csm", "logs", "trace.jsonl");
    process.chdir(root);

    await appendTrace(baseEntry({ action: "legacy-absent" }));
    assert.ok(!existsSync(legacy), "a fresh append must not create the legacy common-dir log");

    const sentinel = '{"legacy":true}\n';
    mkdirSync(dirname(legacy), { recursive: true });
    writeFileSync(legacy, sentinel, "utf8");
    await appendTrace(baseEntry({ action: "legacy-unchanged" }));
    assert.equal(
      await readFile(legacy, "utf8"),
      sentinel,
      "an existing legacy log must be left byte-for-byte unchanged",
    );
    assert.equal((await readLines(join(root, ".agents", "logs", "trace.jsonl"))).length, 2);
  } finally {
    process.chdir(originalCwd);
    env.restore();
    rmSync(root, { recursive: true, force: true });
    rmSync(env.xdg, { recursive: true, force: true });
  }
});

test("a trace appended from a linked worktree lands in the main root and survives worktree removal", async () => {
  const mainRoot = realpathSync(mkdtempSync(join(tmpdir(), "csm-trace-main-")));
  const wtParent = realpathSync(mkdtempSync(join(tmpdir(), "csm-trace-wt-")));
  const worktree = join(wtParent, "linked");
  const originalCwd = process.cwd();
  const env = isolateTraceConfigEnv();
  try {
    execFileSync("git", ["init", "--quiet"], { cwd: mainRoot, stdio: "ignore" });
    writeFileSync(join(mainRoot, "seed.txt"), "seed\n", "utf8");
    execFileSync("git", ["add", "seed.txt"], { cwd: mainRoot, stdio: "ignore" });
    execFileSync(
      "git",
      ["-c", "user.email=trace@test", "-c", "user.name=trace", "commit", "-qm", "seed"],
      { cwd: mainRoot, stdio: "ignore" },
    );
    execFileSync("git", ["worktree", "add", "-q", "-b", "wt/trace-test", worktree], {
      cwd: mainRoot,
      stdio: "ignore",
    });

    const expected = join(mainRoot, ".agents", "logs", "trace.jsonl");
    process.chdir(worktree);
    assert.equal(repoLogPath(worktree), expected, "a linked worktree resolves the main-root log");
    const { file } = await appendTrace(baseEntry({ actor: "worktree-link" }));
    assert.equal(file, expected, "the append landed in the main root's log");
    assert.ok(
      !existsSync(join(repoCommonDir(worktree), "csm", "logs", "trace.jsonl")),
      "the legacy common-dir log must not be written",
    );

    process.chdir(originalCwd);
    execFileSync("git", ["worktree", "remove", worktree], { cwd: mainRoot, stdio: "ignore" });
    assert.ok(!existsSync(worktree), "the linked worktree must be gone");

    const lines = await readLines(expected);
    assert.equal(lines.length, 1);
    assert.equal(JSON.parse(lines[0]).actor, "worktree-link");
  } finally {
    process.chdir(originalCwd);
    env.restore();
    rmSync(mainRoot, { recursive: true, force: true });
    rmSync(wtParent, { recursive: true, force: true });
    rmSync(env.xdg, { recursive: true, force: true });
  }
});

test("appendTrace appends one JSONL line with a UTC ts and all required fields", async () => {
  const dir = await mkdtemp(join(tmpdir(), "csm-trace-"));
  try {
    const file = join(dir, "trace.jsonl");
    const { file: written, entry } = await appendTrace(baseEntry(), { file });
    assert.equal(written, resolve(file));
    const lines = await readLines(file);
    assert.equal(lines.length, 1);
    assert.equal(lines[0], JSON.stringify(entry));
    const parsed = JSON.parse(lines[0]);
    for (const field of REQUIRED_FIELDS) assert.ok(parsed[field], `missing ${field}`);
    assert.ok(parsed.ts.endsWith("Z"));
    assert.ok(!Number.isNaN(Date.parse(parsed.ts)));
    assert.equal(parsed.kind, "action");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("appendTrace rejects a non-UTC ts and writes nothing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "csm-trace-"));
  try {
    const file = join(dir, "trace.jsonl");
    await assert.rejects(
      () => appendTrace(baseEntry({ ts: "2026-01-01T00:00:00+00:00" }), { file }),
      TypeError,
    );
    await assert.rejects(() => stat(file), /ENOENT/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("recordDecision sets kind=decision", async () => {
  const dir = await mkdtemp(join(tmpdir(), "csm-trace-"));
  try {
    const file = join(dir, "trace.jsonl");
    await recordDecision(baseEntry({ action: "choose" }), { file });
    const [parsed] = (await readLines(file)).map((line) => JSON.parse(line));
    assert.equal(parsed.kind, "decision");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("credential-shaped values are redacted before writing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "csm-trace-"));
  try {
    const file = join(dir, "trace.jsonl");
    await appendTrace(
      baseEntry({
        justification: "called with Bearer abc123token and API_KEY=supersecret",
        outcome: "TOKEN=anothersecret",
      }),
      { file },
    );
    const text = await readFile(file, "utf8");
    assert.ok(!text.includes("abc123token"));
    assert.ok(!text.includes("supersecret"));
    assert.ok(!text.includes("anothersecret"));
    assert.ok(text.includes("[REDACTED]"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("successive calls append without truncating earlier lines", async () => {
  const dir = await mkdtemp(join(tmpdir(), "csm-trace-"));
  try {
    const file = join(dir, "trace.jsonl");
    await appendTrace(baseEntry({ action: "first" }), { file });
    await appendTrace(baseEntry({ action: "second" }), { file });
    const lines = await readLines(file);
    assert.equal(lines.length, 2);
    assert.equal(JSON.parse(lines[0]).action, "first");
    assert.equal(JSON.parse(lines[1]).action, "second");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("oversized records are retained, marked truncated, and never torn", async () => {
  const dir = await mkdtemp(join(tmpdir(), "csm-trace-"));
  try {
    const file = join(dir, "trace.jsonl");
    await appendTrace(baseEntry({ justification: "x".repeat(MAX_LINE_BYTES + 64 * 1024) }), {
      file,
    });
    const text = await readFile(file, "utf8");
    assert.ok(text.endsWith("\n"), "the record must be newline-terminated (no partial line)");
    const lines = text.split("\n").filter((line) => line.length > 0);
    assert.equal(lines.length, 1);
    const parsed = JSON.parse(lines[0]);
    for (const field of REQUIRED_FIELDS) assert.equal(typeof parsed[field], "string", field);
    assert.ok(parsed.justification.includes("[truncated:"));
    assert.ok(Buffer.byteLength(text, "utf8") <= MAX_LINE_BYTES);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("concurrent writers append every record as a whole line with no loss", async () => {
  const work = await mkdtemp(join(tmpdir(), "csm-trace-concurrent-"));
  try {
    const file = join(work, "shared-trace.jsonl");
    const readyDir = join(work, "ready");
    const barrierPath = join(work, "barrier");
    mkdirSync(readyDir, { recursive: true });
    const workerPath = join(work, "writer.mjs");
    writeFileSync(workerPath, WORKER_SOURCE, "utf8");

    const tokens = Array.from({ length: CONCURRENCY }, (_, index) => `w${String(index)}`);
    const runs = tokens.map((token) =>
      spawnWriter(workerPath, file, token, join(readyDir, `${token}.ready`), barrierPath),
    );

    const deadline = Date.now() + 30_000;
    while (readdirSync(readyDir).length < CONCURRENCY) {
      if (Date.now() > deadline) throw new Error("writers did not reach the start barrier");
      await sleep(5);
    }
    writeFileSync(barrierPath, "go", "utf8");

    const results = await Promise.all(runs);
    for (const result of results)
      assert.equal(result.code, 0, `writer ${result.token} failed: ${result.stderr}`);

    const lines = await readLines(file);
    assert.equal(lines.length, CONCURRENCY, "every concurrent record must be present");
    const seen = new Set();
    for (const line of lines) {
      const parsed = JSON.parse(line);
      assert.ok(parsed.justification.startsWith("barrier token "));
      seen.add(parsed.runId);
    }
    assert.equal(seen.size, CONCURRENCY, "each writer's unique token must appear exactly once");
    for (const token of tokens) assert.ok(seen.has(`run-concurrent-${token}`), token);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

const fake = (n) => ["FAKE", "value", String(n)].join("");

// D-17: each case is a shape the writer previously persisted verbatim. Fixture
// values are assembled at runtime so no secret-shaped literal is committed.
test("secrets in JSON, header, CLI-flag, URL and structured-key shapes are redacted", async () => {
  const dir = await mkdtemp(join(tmpdir(), "csm-trace-"));
  try {
    const file = join(dir, "trace.jsonl");
    await appendTrace(
      baseEntry({
        justification: `{"password": "${fake(1)}", "apiKey":"${fake(2)}"}`,
        target: `Authorization: Basic ${fake(3)}`,
        outcome: `--token ${fake(4)} https://u:${fake(5)}@host.invalid/x`,
        link: `see https://u:${fake(5)}@host.invalid/x`,
        action: `body={\\"client_secret\\":\\"${fake(6)}\\"} monkey: password=${fake(7)}`,
        extra: {
          password: fake(8),
          nested: { apiKey: fake(9), Authorization: `Basic ${fake(10)}` },
          token: [fake(11)],
        },
      }),
      { file },
    );
    const text = await readFile(file, "utf8");
    for (let n = 1; n <= 11; n += 1)
      assert.doesNotMatch(text, new RegExp(`${fake(n)}(?![0-9])`), `value ${n} persisted`);
    assert.ok(text.includes("see https://u:[REDACTED]@host.invalid/x"), "URL host survives");
    JSON.parse(text);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("words that merely end in 'key' are not redacted", async () => {
  const dir = await mkdtemp(join(tmpdir(), "csm-trace-"));
  try {
    const file = join(dir, "trace.jsonl");
    const prose = "monkey: banana, turkey=roast, hotkey: ctrl-c";
    await appendTrace(baseEntry({ justification: prose, extra: { hasToken: true } }), { file });
    const [parsed] = (await readLines(file)).map((line) => JSON.parse(line));
    assert.equal(parsed.justification, prose);
    assert.equal(parsed.extra.hasToken, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// CO-1: a fixed time limit fails on a loaded machine, so the two sizes are
// compared. Linear work grows about fourfold from one to the other, quadratic
// work about sixteenfold. Each time is the best of three.
test("redaction time grows linearly on long hostile strings", async () => {
  const dir = await mkdtemp(join(tmpdir(), "csm-trace-"));
  try {
    const file = join(dir, "trace.jsonl");
    const units = [
      "a.",
      "a-",
      "-",
      "--",
      "--a",
      "a://",
      "a://u:",
      "Key",
      "key ",
      "aKey_",
      '--token",',
      'Cookie: a="',
      "cookie:",
      "cookie=a;",
      "\\ncookie:a",
      "cookie:a:",
      "cookie ",
      "password",
      "token",
      "tokenizer ",
      "secret.a.",
      // Many names in one unbroken run: the bounds on the rest of a name.
      "token-",
      "password_",
      "token.",
      // Many exempt key names: each is read back over a bounded length.
      "primary_key=",
      "bearerx",
      "Basic ",
      "BASIC\t",
      "credentials",
      '"value":',
      '"name":"a',
      " ",
      "\n",
      "\\",
      "\\n",
      '\\"',
      `token${"\\".repeat(8)}`,
      `token${" ".repeat(64)}`,
    ].map((unit) => ["", unit]);
    // Long runs behind a trigger, where the tail itself is examined.
    units.push(["password=", " "], ["password=", "\\n"], ["password=", '"'], ["token=", "://"]);
    units.push(['{"value":1,', '"name":'], ["Cookie:", "\\"], ["token", "\\"]);
    // Cheap per step, so it needs longer strings for quadratic growth to show.
    units.push(["", "curl ", 40_000]);
    // A long URL-like run ahead of the first trigger, where the cut is moved.
    units.push(
      ["", "://", 20_000, ["to", "ken=x@h"].join("")],
      ["", "a://u:/,", 20_000, ["to", "ken=x y@h"].join("")],
    );
    // An empty value's quotes behind a trigger. Cheap per step, so long strings.
    units.push([["to", "ken="].join(""), "\\", 100_000, "x"]);
    const took = async (prefix, unit, size, tail) => {
      const justification = `${prefix}${unit.repeat(Math.ceil(size / unit.length))}${tail}`;
      let best = Infinity;
      for (let run = 0; run < 3; run += 1) {
        const started = performance.now();
        await appendTrace(baseEntry({ justification }), { file });
        best = Math.min(best, performance.now() - started);
      }
      return best;
    };
    for (const [prefix, unit, size = 20_000, tail = "@ x"] of units) {
      const small = await took(prefix, unit, size, tail);
      const large = await took(prefix, unit, 4 * size, tail);
      assert.ok(
        large < 10 * Math.max(small, 10),
        `${JSON.stringify(prefix + unit)}: ${small.toFixed(1)} ms -> ${large.toFixed(1)} ms`,
      );
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// D-18: a crashed or short writer leaves a partial last line.
test("an append after a torn tail keeps the new record on its own line", async () => {
  const dir = await mkdtemp(join(tmpdir(), "csm-trace-"));
  try {
    const file = join(dir, "trace.jsonl");
    const fragment = '{"ts":"2026-01-01T00:00:00Z","runId":"old","act';
    writeFileSync(file, fragment, "utf8");
    await appendTrace(baseEntry({ runId: "after-torn" }), { file });
    await appendTrace(baseEntry({ runId: "later", tornTailBefore: true }), { file });
    const lines = await readLines(file);
    assert.equal(lines.length, 3);
    assert.equal(lines[0], fragment, "the fragment is preserved, not rewritten");
    assert.equal(JSON.parse(lines[1]).runId, "after-torn");
    assert.equal(JSON.parse(lines[1]).tornTailBefore, true);
    assert.equal(JSON.parse(lines[2]).tornTailBefore, undefined, "only the writer may set it");
    const result = verifyTraces({ file, runId: "after-torn" });
    assert.equal(result.ok, true, result.reason);
    assert.equal(result.torn, 1, "the fragment stays visible in the result");
    assert.equal(verifyTraces({ file, runId: "old" }).ok, false, "the fragment is no evidence");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// G104 X-D-3
async function traced(entry) {
  const dir = await mkdtemp(join(tmpdir(), "csm-trace-"));
  try {
    const file = join(dir, "trace.jsonl");
    await appendTrace(baseEntry(entry), { file });
    return JSON.parse((await readLines(file))[0]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("argument arrays, Cookie headers, cookies fields and pwd= are redacted", async () => {
  const texts = [
    `["--token","${fake(1)}"]`,
    `args: ["--api-key", "${fake(2)}"]`,
    `body=[\\"--password\\",\\"${fake(3)}\\"]`,
    `Cookie: session=${fake(4)}`,
    `curl -H 'Cookie: a=1; sid="${fake(5)}"; b=${fake(6)}' url`,
    `Set-Cookie: id=${fake(7)}; HttpOnly`,
    `{"cookies": "sid=${fake(8)}"}`,
    `pwd=${fake(9)}`,
    `Server=x;Uid=u;Pwd=${fake(10)};`,
  ];
  const record = await traced({
    justification: texts.join("\n"),
    extra: {
      args: ["run", "--token", fake(11), "--verbose"],
      argv: ["--client-secret", `-${fake(12)}`],
      cookies: [{ name: "sid", value: fake(13) }],
    },
  });
  const text = JSON.stringify(record);
  for (let n = 1; n <= 13; n += 1)
    assert.doesNotMatch(text, new RegExp(`${fake(n)}(?![0-9])`), `value ${n} persisted`);
  // A flag element marks every later element.
  assert.deepEqual(record.extra.args, ["run", "--token", "[REDACTED]", "[REDACTED]"]);
});

test("compound names such as primaryKey are kept, secret key names are not", async () => {
  const prose = 'primaryKey: id, cacheKey=v1:users, foreign_key: org_id, {"partitionKey":"tenant"}';
  const kept = await traced({ justification: prose, extra: { primaryKey: "id" } });
  assert.equal(kept.justification, prose);
  assert.equal(kept.extra.primaryKey, "id");

  const names = ["apiKey", "privateKey", "secretKey", "sessionKey", "escrowKey", "authCacheKey"];
  const text = JSON.stringify(
    await traced({ justification: names.map((name, n) => `${name}=${fake(n)}`).join(" ") }),
  );
  assert.doesNotMatch(text, /FAKEvalue/);
});

test("a quoted cookie value is redacted wherever it sits in the header", async () => {
  const texts = [
    `Cookie: sid="${fake(1)}"; b=${fake(2)}`,
    `curl -H 'Cookie: sid="${fake(3)}"; b=${fake(4)}' url`,
    `Set-Cookie: id="${fake(5)}"; HttpOnly`,
    `{"h":"Cookie: sid=\\"${fake(6)}\\"; b=${fake(7)}"}`,
    `Cookie: sid='${fake(8)}'; b=${fake(9)}`,
    `Cookie: sid="${fake(10)}`,
  ];
  for (const justification of texts) {
    const record = await traced({ justification });
    assert.doesNotMatch(record.justification, /FAKEvalue/, justification);
  }
});

test("cookies fields holding an object or array in JSON text are redacted", async () => {
  const texts = [
    `{"cookies":{"sid":"${fake(1)}"},"keep":"this"}`,
    `{"cookies":["sid=${fake(2)}"],"keep":"this"}`,
    `{"set-cookie": ["sid=${fake(3)}; Path=/", "b=]${fake(4)}"],"keep":"this"}`,
    `{"cookies":[{"name":"sid","value":"a\\"]${fake(5)}"}],"keep":"this"}`,
    JSON.stringify(
      JSON.stringify({ cookies: { sid: `"}${fake(6)}`, b: [fake(7)] }, keep: "this" }),
    ),
  ];
  for (const justification of texts) {
    const record = await traced({ justification });
    assert.doesNotMatch(record.justification, /FAKEvalue/, justification);
  }
  const cut = await traced({ justification: `{"cookies":{"sid":"${fake(8)}"` });
  assert.doesNotMatch(cut.justification, /FAKEvalue/, "an unterminated block is redacted");
});

test("quotes, backslashes and bare names do not end a Cookie header early", async () => {
  const s = fake(1);
  const texts = [
    `Cookie: prefs={"a":"b"}; sid=${s}`,
    `Cookie: a=it's; sid=${s}`,
    `Cookie: a=b"c"; sid=${s}`,
    `Cookie: a=x\\y; b=${s}`,
    `Cookie: a="x\\"${s}"; b=${s}`,
    `Cookie: a="1""${s}"`,
    `Cookie: a='x"y'; b=${s}`,
    `Cookie: flag; sid=${s}`,
    `Cookie: sid = "${s}"`,
    `Cookie: "a"; sid=${s}`,
    `curl -H 'Cookie: prefs={"a":"b"}; sid=${s}' keep`,
    `curl -H "Cookie: p=it's; q=\\"x\\"; sid=${s}" keep`,
    `{"h":"Cookie: p={\\"a\\":\\"b\\"}; sid=${s}","keep":1}`,
    `body={\\"h\\":\\"Cookie: p=\\\\\\"x\\\\\\"; sid=${s}\\",\\"keep\\":1}`,
    `["Cookie: a=1; sid=${s}"] keep`,
  ];
  for (const justification of texts) {
    const record = await traced({ justification });
    assert.doesNotMatch(record.justification, /FAKEvalue/, justification);
  }
  const lines = await traced({ justification: `Cookie: a=1; b=${s}\nkeep this` });
  assert.equal(lines.justification, "Cookie: [REDACTED]");
});

test("secret names directly after an escaped newline, return or tab are redacted", async () => {
  const s = fake(1);
  // The backslashes are literal, as in JSON-encoded or printf-style text.
  const names = [
    `Cookie: sid=${s}`,
    `Set-Cookie: id=${s}`,
    `cookies: {"sid":"${s}"}`,
    `pwd=${s}`,
    `key=${s}`,
    `token=${s}`,
    `Authorization: Basic ${s}`,
    `Proxy-Authorization: ApiKey ${s}`,
    `Bearer ${s}`,
    `--token ${s}`,
    `--password","${s}"`,
  ];
  const texts = [
    `printf 'GET / HTTP/1.1\\r\\nCookie: sid=${s}\\r\\n\\r\\n' | nc h 80`,
    `{"raw":"Host: x\\nCookie: sid=${s}"}`,
    `"{\\"raw\\":\\"\\\\nCookie: sid=${s}\\"}"`,
    ...["\\n", "\\r\\n", "\\t"].flatMap((escape) => names.map((name) => `x${escape}${name}`)),
  ];
  const leaks = [];
  for (const justification of texts) {
    const record = await traced({ justification });
    if (/FAKEvalue/.test(record.justification)) leaks.push(justification);
  }
  assert.deepEqual(leaks, []);
});

test("compound key names after an escaped newline are kept", async () => {
  const prose = "a\\nprimaryKey: id\\r\\ncacheKey=v1\\tsortKey: x\\nmonkey: banana";
  assert.equal((await traced({ justification: prose })).justification, prose);
  const s = fake(1);
  const secret = await traced({ justification: `\\ntokenPrimaryKey=${s}` });
  assert.doesNotMatch(secret.justification, /FAKEvalue/);
});

test("an unusual first cookie name does not expose the later cookies", async () => {
  const s = fake(1);
  const texts = [
    `Cookie: a[b]=1; sid=${s}`,
    `Cookie: a[b][c]=1; sid=${s}`,
    `Cookie: [x]=1; sid=${s}`,
    `Cookie: a{b}=1; sid=${s}`,
    `Cookie: a,b=1; sid=${s}`,
    `Cookie: a:b=1; sid=${s}`,
    `Cookie: ;sid=${s}`,
    `Cookie: =1; sid=${s}`,
    `Cookie: {"a":1}; sid=${s}`,
    `Cookie: "a"=1; sid=${s}`,
    `Cookie: a"b=1; sid=${s}`,
    `Cookie: a'b=1; sid=${s}`,
    `Cookie: a\\b=1; sid=${s}`,
    `Cookie: my pref=1; sid=${s}`,
    `Cookie: a b; sid=${s}`,
    `Cookie: Authorization: Bearer x; b=${s}`,
    `curl -H 'Cookie: a[b]=1; sid=${s}' keep`,
    `{"h":"Cookie: a:b=1; sid=${s}","keep":1}`,
  ];
  const leaks = [];
  for (const justification of texts) {
    const record = await traced({ justification });
    if (/FAKEvalue/.test(record.justification)) leaks.push(justification);
  }
  assert.deepEqual(leaks, []);
});

test("escaped whitespace counts as whitespace at every position of a secret", async () => {
  const s = fake(1);
  // The backslashes are literal, as inside a JSON string.
  const pretty = JSON.stringify({ args: ["-y", "--api-key", s] }, null, 2);
  const forms = (e) => [
    `[${e}  \\"--token\\",${e}  \\"${s}\\"${e}]`,
    `["--token"${e},"${s}"]`,
    `\\"pwd\\":${e} \\"${s}\\"`,
    `\\"pwd\\"${e}:${e}\\"${s}\\"`,
    `password=${e}"${s}"`,
    `\\"apiKey\\":${e}\\"${s}\\"`,
    `Authorization:${e}Basic ${s}`,
    `Authorization: Basic${e}${s}`,
    `Bearer${e}${s}`,
    `--token${e}${s}`,
    `--token ${e}"${s}"`,
    `Cookie:${e} sid=${s}`,
    `Cookie${e}: sid=${s}`,
    `Cookie: a b;${e}sid=${s}`,
    `\\"cookies\\":${e} {\\"sid\\":\\"${s}\\"}`,
    `x${e}pwd=${s}`,
    `x${e}Cookie: sid=${s}`,
  ];
  const texts = [
    JSON.stringify({ content: pretty }),
    JSON.stringify({ content: pretty.replace(/\n/g, "\r\n") }),
    JSON.stringify({ content: JSON.stringify({ args: ["--api-key", s] }, null, "\t") }),
    ...["\\n", "\\r\\n", "\\t", "\\f", "\\v", "\\\\n"].flatMap(forms),
  ];
  const leaks = [];
  for (const justification of texts) {
    const record = await traced({ justification });
    if (/FAKEvalue/.test(record.justification)) leaks.push(justification);
  }
  assert.deepEqual(leaks, []);
});

test("header name/value pairs are redacted, in text and as structured values", async () => {
  const s = fake(1);
  const pairs = [
    ["Cookie", `sid=${s}`],
    ["Set-Cookie", `id=${s}`],
    ["Authorization", `Basic ${s}`],
    ["Proxy-Authorization", s],
  ];
  const texts = pairs.flatMap(([name, value]) => {
    const har = { name, value };
    return [
      JSON.stringify([name, value]),
      JSON.stringify(har),
      JSON.stringify(har, null, 2),
      JSON.stringify(JSON.stringify([[name, value]], null, 2)),
      JSON.stringify(JSON.stringify({ headers: [har] }, null, 2)),
      `(b'${name}', b'${value}')`,
    ];
  });
  const leaks = [];
  for (const justification of texts) {
    const record = await traced({ justification });
    if (/FAKEvalue/.test(record.justification)) leaks.push(justification);
  }
  assert.deepEqual(leaks, []);
  const record = await traced({
    extra: {
      headers: pairs,
      har: pairs.map(([name, value]) => ({ name, value })),
      allowed: ["Cookie", "Host", "Accept"],
    },
  });
  assert.doesNotMatch(JSON.stringify(record), /FAKEvalue/);
  // A header name element marks every later element, harmless or not.
  assert.deepEqual(record.extra.allowed, ["Cookie", "[REDACTED]", "[REDACTED]"]);
});

test("harmless text holding escaped whitespace or header names is kept", async () => {
  const texts = [
    "a\\nname=value\\nb",
    "a\\ntitle: x",
    "[a,\\n b]",
    "run --verbose\\n--output file",
    "\\nprimaryKey:\\n id\\f\\vcacheKey=v1",
    '{"name":"Content-Type","value":"text/plain"}',
  ];
  for (const justification of texts)
    assert.equal((await traced({ justification })).justification, justification);
});

test("a name with no value on its own line does not swallow the next secret name", async () => {
  const s = fake(1);
  // [text, lines split on "\n"; its start, up to the first name]
  const rows = [
    [`token_type: Bearer\naccess_token: ${s}`, "token_type: Bearer"],
    [`token_type: Bearer\naccess_token: "${s}"`, "token_type: Bearer"],
    [`type: bearer\ntoken: ${s}`, "type: bearer"],
    [`auth: Bearer\npassword: ${s}`, "auth: Bearer"],
    [`scheme=Bearer\ntoken=${s}`, "scheme=Bearer"],
    [`scheme=bearer\npwd=${s}`, "scheme=bearer"],
    [`Auth scheme: Bearer\nCookie: sid=${s}`, "Auth scheme: Bearer"],
    [`secret:\n  password: ${s}`, "secret:"],
    [`secret:\n  pwd: ${s}`, "secret:"],
    [`secret:\n  name: x\n  password: ${s}`, "secret:"],
    [`secret:\n  sessionKey:\n  Password: ${s}`, "secret:"],
    [`apiKey:\n  secret: ${s}`, "apiKey:"],
    [`key:\n  password: ${s}`, "key:"],
    [`db_password:\nDB_PWD: ${s}`, "db_password:"],
    [`password:\npwd: ${s}`, "password:"],
    [`API_TOKEN=\nDB_PWD=${s}`, "API_TOKEN="],
    [`API_TOKEN=\nDB_PWD="${s}"`, "API_TOKEN="],
    [`API_TOKEN=\nCOOKIE=${s}`, "API_TOKEN="],
    [`pwd=\nStoken=${s}`, "pwd="],
    [`Cookie:\npwd: ${s}`, "Cookie:"],
    [`Authorization: Basic\npwd=${s}`, "Authorization: Basic"],
    [`login --token\npassword: ${s}`, "login --token"],
    [`login --password\nPassword: ${s}`, "login --password"],
    [`Usage: x --token\npwd=${s}`, "Usage: x --token"],
    [`sessionKey:\n  Password: ${s}`, "sessionKey:"],
    [`secret:\n  --password ${s}`, "secret:"],
    [`primaryKey:\n  password: ${s}`, "primaryKey:"],
    [`cacheKey:\n  pwd: ${s}`, "cacheKey:"],
    [`{"a":"--password",\n"pwd":"${s}"}`, `{"a":"--password",`],
    [`cookie:\n"password": "${s}"`, "cookie:"],
    [`["Authorization",\n"password": "${s}"]`, `["Authorization",`],
  ];
  const problems = [];
  for (const [text, kept] of rows) {
    for (const justification of [
      JSON.stringify({ c: text }),
      JSON.stringify({ c: text.replace(/\n/g, "\r\n") }),
      text,
    ]) {
      const out = (await traced({ justification })).justification;
      if (out.includes("FAKEvalue")) problems.push(justification);
      // Nothing before the first trigger is lost.
      const start = kept.slice(0, kept.search(/[:=]|$/));
      if (!out.includes(start.replaceAll('"', justification === text ? '"' : '\\"')))
        problems.push(`lost: ${justification} -> ${out}`);
    }
  }
  assert.deepEqual(problems, []);
});

test("header pair rules cut lists after a header name and cover raw header arrays", async () => {
  const lists = [
    '["Cookie","Accept"]',
    'vary: ["Cookie","Accept-Encoding"]',
    '["Host","Cookie","Accept"]',
    'omit("Authorization","Cookie")',
    'foo("cookie","strict")',
  ];
  // A list of header names is cut after the first: the price of not judging
  // what follows a name.
  for (const text of lists) {
    for (const justification of [text, JSON.stringify({ c: text })])
      assert.ok((await traced({ justification })).justification.endsWith("[REDACTED]"), text);
  }
  const s = fake(1);
  const secret = [
    ["Cookie", `sid=${s}`],
    ["Authorization", `Bearer ${s}`],
    ["Host", "h", "Cookie", `sid=${s}`, "Accept", "*"],
    ["Host", "h", "Authorization", `Basic ${s}`, "Accept", "*"],
    ["Host", "h", "Set-Cookie", `id=${s}`, "Accept", "*"],
    { name: "Cookie", value: s },
    { key: "Cookie", value: s },
    { key: "Authorization", value: s },
  ];
  for (const value of secret) {
    const text = JSON.stringify(value);
    for (const justification of [text, JSON.stringify({ c: text })]) {
      const out = (await traced({ justification })).justification;
      assert.doesNotMatch(out, /FAKEvalue/, justification);
    }
    const record = await traced({ extra: { value } });
    assert.doesNotMatch(JSON.stringify(record), /FAKEvalue/, text);
  }
  const trailing = await traced({ justification: `["Authorization","${s}",]` });
  assert.doesNotMatch(trailing.justification, /FAKEvalue/);
  const extra = {
    a: ["Cookie", "Accept"],
    b: ["Host", "Cookie", "Accept"],
    c: ["Authorization", "Cookie"],
    d: ["x", "Cookie", "a=b"],
  };
  assert.deepEqual((await traced({ extra })).extra, {
    a: ["Cookie", "[REDACTED]"],
    b: ["Host", "Cookie", "[REDACTED]"],
    c: ["Authorization", "[REDACTED]"],
    d: ["x", "Cookie", "[REDACTED]"],
  });
});

// Ordinary log lines; `$` marks a fake secret, numbered per line.
const SECRET_LINES = [
  "password: $",
  "  password: $",
  "password=$",
  'password="$"',
  "  password: '$'",
  "pwd=$",
  "pwd: $",
  "DB_PWD=$",
  "export DB_PASSWORD=$",
  "token: $",
  "access_token: $",
  "  accessToken: $",
  "refresh_token=$",
  "api_key: $",
  "apiKey: $",
  'API_KEY="$"',
  'API_TOKEN="$"',
  "  clientSecret: $",
  "client-secret: $",
  "secret: $",
  "privateKey: $",
  "Cookie: sid=$",
  "cookie: a=1; sid=$",
  "Set-Cookie: sid=$; Path=/",
  'HTTP_COOKIE="sid=$"',
  "Authorization: Basic $",
  "Authorization: Bearer $",
  "Proxy-Authorization: Basic $",
  "Bearer $",
  "login --token $",
  "cmd --password '$'",
  "--password=$",
  "curl -H 'Cookie: sid=$' u",
  'curl -H "Authorization: Bearer $" u',
  '  "password": "$",',
  '  "pwd": "$",',
  '  "token": "$"',
  '  "Cookie": "sid=$",',
  '  "args": ["--token", "$"],',
  '["Cookie","sid=$"]',
  "url: https://u:$@h/",
  "https://u:$@h/",
];
// Lines without a secret, and what of each must survive ahead of any other line.
const HARMLESS_LINES = [
  ["PWD=/home/u", "PWD="],
  ["SHELL=/bin/zsh", "SHELL=/bin/zsh"],
  ["USER=root", "USER=root"],
  ["status=200", "status=200"],
  ["Accept: */*", "Accept: */*"],
  ["token_type: Bearer", "token_type:"],
];

// A trigger takes everything after it, so a second line is required only when
// neither line holds one.
const holdsNoTrigger = (line) => line.kept !== undefined && !/pwd|token/i.test(line.text);

test("neither secret of any two neighbouring log lines is written", async () => {
  const lines = [
    ...SECRET_LINES.map((line, n) => {
      const secret = `FAKEvalue${n}q`;
      return { text: line.replace("$", secret), secret };
    }),
    ...HARMLESS_LINES.map(([text, kept]) => ({ text, kept })),
  ];
  const leaks = [];
  const lost = [];
  for (const first of lines) {
    const cases = [];
    for (const second of lines) {
      for (const separator of ["\n", "\\n", "\\r\\n"]) {
        const text = `${first.text}${separator}${second.text}`;
        cases.push({ head: first, tail: second, input: text });
        const wrapped = JSON.stringify({ c: text });
        cases.push({ head: first, tail: second, input: wrapped });
      }
    }
    const { extra } = await traced({ extra: { cases: cases.map((item) => item.input) } });
    cases.forEach(({ head, tail, input }, index) => {
      const out = extra.cases[index];
      for (const { secret } of [head, tail]) if (secret && out.includes(secret)) leaks.push(input);
      for (const line of holdsNoTrigger(head) && holdsNoTrigger(tail) ? [head, tail] : [head])
        if (line.kept && !out.includes(line.kept)) lost.push(`${input} -> ${out}`);
    });
  }
  assert.equal(leaks.length, 0, `${leaks.length} cases leak:\n${leaks.slice(0, 40).join("\n")}`);
  assert.equal(lost.length, 0, `${lost.length} harmless lost:\n${lost.slice(0, 40).join("\n")}`);
});

test("a token on the line after Bearer is still redacted", async () => {
  const s = fake(1);
  for (const text of [`Bearer\\n${s}`, `Bearer\\n${s}==`, `Bearer\\n${s} HTTP/1.1`]) {
    for (const justification of [text, JSON.stringify({ c: text })]) {
      const out = (await traced({ justification })).justification;
      assert.doesNotMatch(out, /FAKEvalue/, justification);
    }
  }
});

test("two secrets on one line joined by an escaped tab are both redacted", async () => {
  const [a, b] = [fake(1), fake(2)];
  const texts = [
    `pwd: ${a}\\ttoken: ${b}`,
    `pwd=${a}\\tpassword="${b}"`,
    `password: ${a}\\tapi_key=${b}`,
    `login --token ${a}\\tpwd: ${b}`,
  ];
  for (const text of texts) {
    for (const justification of [text, JSON.stringify({ c: text })]) {
      const out = (await traced({ justification })).justification;
      assert.doesNotMatch(out, /FAKEvalue/, justification);
    }
  }
  // A tab escape that opens no secret name stays inside its value.
  const kept = (await traced({ justification: "password=C:\\temp\\tools\\x" })).justification;
  assert.equal(kept, "password=[REDACTED]");
});

test("an escape inside a secret or a Windows path does not expose its tail", async () => {
  for (const text of ["password=C:\\new\\rest\\nope", "pwd: ab\\ncd\\r\\nef", "token=ab\\nkey"]) {
    const { justification } = await traced({ justification: text });
    assert.match(justification, /^\w+[=:] ?\[REDACTED\]$/, text);
  }
});

// The follow-up inputs. `~` splits every credential word and `§` stands for the
// fake value, so neither a secret shape nor a value exists before run time.
const S = "FAKEzz9";
const b = (template) => template.replaceAll("~", "").replaceAll("§", S);

// A string is written as the justification, an object as the entry's extra.
async function writtenText(input) {
  const dir = await mkdtemp(join(tmpdir(), "csm-trace-"));
  try {
    const file = join(dir, "trace.jsonl");
    const entry = typeof input === "string" ? { justification: input } : { extra: input };
    await appendTrace(baseEntry(entry), { file });
    return await readFile(file, "utf8");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function assertAbsent(inputs) {
  const leaks = [];
  for (const input of inputs) if ((await writtenText(input)).includes(S)) leaks.push(input);
  assert.deepEqual(leaks, []);
}

const FOLLOW_UPS = [
  [
    "FU-034: an upper-case cookie variable after an empty header or key label",
    [
      b("Au~thorization: Be~arer\nCO~OKIE=§"),
      b("Au~thorization: Ba~sic\nCO~OKIE=§"),
      b("pr~imaryKey:\nCO~OKIE=§"),
    ],
  ],
  [
    "FU-035: a token on the line after a scheme followed by a separator",
    [
      b("Be~arer\n: §"),
      b("Be~arer:\n§: x"),
      b("Be~arer\nx=§"),
      b("Be~arer \nS=[§"),
      b("Ba~sic\n§: ok"),
      b("Be~arer\n§=more"),
    ],
  ],
  [
    "FU-036: a flag or name and its value on separate YAML lines",
    [b("args:\n- --to~ken\n- §"), b("to~ken:\n  value: §"), b("co~okies:\n  sid: §")],
  ],
  [
    "FU-037: a bare value before an escaped line with a path-like name",
    [
      b("pw~d: A\\nset/x.to~ken: §"),
      b('pw~d=A\\nset/x.to~ken="§"'),
      b("pw~d: A\\nset/x.to~ken=§"),
      b("pw~d=A\\n./cfg/app.pa~ssword=§"),
    ],
  ],
  [
    "FU-038: a value glued to a second name, and a repeated name after a scheme",
    [b("pw~d=\\n§to~ken=x"), b("Be~arer access_to~ken=§")],
  ],
  [
    "FU-039: header pairs in any order, unterminated or with an unlisted name",
    [
      b('{"value":"§","name":"Co~okie"}'),
      b('{"name":"Au~thorization","secure":true,"value":"§"}'),
      b('["Co~okie","sid=§'),
      b('["X-AP~I-Key","§"]'),
      { [b("h")]: [b("X-AP~I-Key"), S] },
      { [b("h")]: { [b("name")]: b("X-AP~I-Key"), [b("value")]: S } },
    ],
  ],
  [
    "FU-040: hash rockets and deeply or twice encoded JSON",
    [
      b(':pa~ssword => "§"'),
      b('{"a":"\\"{\\\\\\"pa~ssword\\\\\\":\\\\\\"§\\\\\\"}\\""}'),
      b('"{\\n  \\"pa~ssword\\": \\"§\\"\\n}"'),
    ],
  ],
  [
    "FU-041: names behind control, percent and colour escapes",
    [
      b("x\\bAu~thorization: Ba~sic §"),
      b("\\0Co~okie: sid=§"),
      b("%0Apw~d=§"),
      b("\\x0apw~d=§"),
      b("\u001b[31m--to~ken §"),
      b("\\u001b[31mpw~d=§"),
      b("%20--to~ken §"),
      b("\\x0aBe~arer §"),
      b("\\bpa~ssword=§"),
      b("\\0pa~ssword=§"),
      b("\\012pa~ssword=§"),
      b("\\u000apa~ssword=§"),
      b("\\x0apa~ssword=§"),
      b("%0Apa~ssword=§"),
      b("\u001b[31mpa~ssword=§"),
      b("\\u001b[31mpa~ssword=§"),
    ],
  ],
  [
    "FU-042: continuations and newlines between a flag and its value",
    [b("login --to~ken \\\n  §"), b("login --to~ken\n§")],
  ],
  [
    "FU-043: cookies without a separator, short names, dashed values and curl flags",
    [
      b("Co~okie: §"),
      b('sessionCo~okies: "[{\\"sid\\":\\"§\\"}]"'),
      b('sessionCo~okies=[{"v":"§"}]'),
      b("dbPw~d=§"),
      { [b("args")]: [b("--to~ken"), b("--§")] },
      b("curl -b § https://h.invalid"),
      b("curl -p u:§ https://h.invalid"),
      b("curl -U u:§ https://h.invalid"),
      { [b("dbPw~d")]: S },
    ],
  ],
  [
    "FU-044: unusual and very long first cookie names",
    [
      b("Co~okie: a b c:§"),
      b("Co~okie: ") + "n".repeat(300) + b('"x=§'),
      b("Co~okie: ") + "n:".repeat(200) + b("=§"),
      b("Co~okie: my name §"),
    ],
  ],
  [
    "FU-045: a credential word and its value in prose",
    [b("cr~edentials: §"), b("the ap~ikey § was used"), b("cr~edentials §"), b("AP~I key §")],
  ],
  [
    "FU-046: a value-less name before a password line of another syntax",
    [
      b("pa~ssword:\n+pa~ssword: §"),
      b('to~ken:\n$env:AP~I_KEY="§"'),
      b('Be~arer\n"pa~ssword" = "§"'),
      b("--to~ken\\n+pa~ssword: §"),
    ],
  ],
  [
    "FU-047: two secrets joined by an unspaced pipe",
    [b('pw~d=A|pa~ssword="§"'), b("pw~d: A|to~ken=§")],
  ],
];
for (const [name, inputs] of FOLLOW_UPS) test(name, () => assertAbsent(inputs));

test("X-D-3: a field is kept up to its first trigger and nothing after it", async () => {
  const cases = [
    [b("gate passed; pw~d=§ then 12 tests"), b("gate passed; pw~d=[REDACTED]")],
    [b("run --to~ken § --verbose"), b("run --to~ken [REDACTED]")],
    [b("cacheKey=v1 then api_ke~y=§ done"), b("cacheKey=v1 then api_ke~y=[REDACTED]")],
  ];
  for (const [input, expected] of cases)
    assert.equal((await traced({ justification: input })).justification, expected);
  const plain = "primaryKey: id, sort_key=2, partitionKey: tenant";
  assert.equal((await traced({ justification: plain })).justification, plain);
  // An empty value leaves nothing to redact.
  for (const empty of [b('pa~ssword=""'), b('{"to~ken": ""'), b("Co~okie: "), b('"--to~ken"')])
    assert.equal((await traced({ justification: empty })).justification, empty);
});

test("X-D-3: a trigger inside URL userinfo does not leave the start of it", async () => {
  await assertAbsent([
    b("https://u:§to~ken=a@h.invalid"),
    b("https://u:§to~ken=a/b;c@h.invalid"),
    b("https://§to~ken=a/b;c@h.invalid"),
  ]);
});

test("X-D-3: a header-shaped entry keeps the record's own fields", async () => {
  const record = await traced({ name: b("to~ken"), value: S, note: S });
  assert.equal(record.value, "[REDACTED]");
  assert.equal(record.note, "[REDACTED]");
  assert.equal(record.outcome, "ok");
  assert.ok(isUtc(record.ts));
});

test("X-D-3: a name and its separator may be encoded to any depth", async () => {
  await assertAbsent([`${b("to~ken")}${"\\".repeat(600)}n: ${S}`]);
});

test("punctuation-only values are redacted", async () => {
  const cases = [
    [b("pa~ssword=]})"), b("pa~ssword=[REDACTED]")],
    [b("pa~ssword: ....;;;,,,"), b("pa~ssword: [REDACTED]")],
    [b('pa~ssword="...,,,;;;"'), b("pa~ssword=[REDACTED]")],
    [b("Co~okie: ;;;"), b("Co~okie: [REDACTED]")],
  ];
  for (const [input, expected] of cases)
    assert.equal((await traced({ justification: input })).justification, expected);
});

test("a credential word inside a longer lower-case word is no trigger", async () => {
  for (const justification of [
    "csm-scan/lib/tokenizer.mjs: fixed",
    "tokenizer: ok; tests pass",
    "tokens: 1234 used",
  ])
    assert.equal((await traced({ justification })).justification, justification);
  // The listed plurals, and a capital, digit, `_` or `-` after a word, do not block.
  await assertAbsent(
    [
      "co~okies",
      "cr~edentials",
      "pa~sswords",
      "se~crets",
      "ap~iKeys",
      "to~kenValue",
      "se~cret2",
      "pa~ssword_old",
      "to~ken-file",
    ].map((name) => b(`${name}: §`)),
  );
});

test("CO-20: an object field is hidden exactly when its name hides the text after it", async () => {
  const hidden = [
    ..."se~crets pa~sswords us~erPwd ad~minPwd cr~edential cr~edentials ap~iKeys ap~i_keys ke~y Ke~y".split(
      " ",
    ),
    ..."to~kenValue to~ken_value pa~sswordHash pa~ssword_hash se~cretValue cli~ent_se~cret_value".split(
      " ",
    ),
    ..."au~th.to~ken.value au~thorizationHeader co~okieJar cr~edentialId myKe~y license_ke~y".split(
      " ",
    ),
    ..."signingKe~yPem to~ken db~Pwd X-AP~I-Key".split(" "),
  ].map((name) => b(name));
  const readable = ["primaryKey", "cache_key", "tokens", "maxTokens", "monkey", "note", "value"];
  const names = [...hidden, ...readable];
  const { extra } = await traced({
    extra: {
      text: names.map((name) => `${name}=${S}`),
      json: names.map((name) => JSON.stringify({ [name]: S })),
      fields: names.map((name) => ({ [name]: S })),
    },
  });
  const wrong = [];
  for (const [form, list] of Object.entries(extra))
    list.forEach((out, index) => {
      const shown = JSON.stringify(out).includes(S);
      if (shown !== index >= hidden.length) wrong.push(`${form}: ${names[index]}`);
    });
  assert.deepEqual(wrong, []);
});

test("CO-20: a header-shaped object keeps the slot that holds its name", async () => {
  const [header, pwd] = [b("Co~okie"), b("us~erPwd")];
  const { extra } = await traced({
    extra: {
      a: { key: header, value: S },
      b: { name: pwd, value: S },
      c: { name: header, key: S },
      d: { name: "primaryKey", value: "id" },
      e: [pwd, S],
    },
  });
  assert.deepEqual(extra, {
    a: { key: header, value: "[REDACTED]" },
    b: { name: pwd, value: "[REDACTED]" },
    c: { name: header, key: "[REDACTED]" },
    d: { name: "primaryKey", value: "id" },
    e: [pwd, "[REDACTED]"],
  });
});

// R2-T1: what follows a trigger is replaced, so a quote or a space there must not
// be taken to end a URL's password and leave its start in clear.
test("R2-T1: a trigger inside a URL password leaves none of it, whatever follows", async () => {
  const head = [b("https://u:§to~ken="), b("https://§to~ken="), b("x://h/,y://u:§to~ken=")];
  const rest = [
    '"ab,cd@h',
    "'ab;cd@h/x",
    '"a}b@h',
    "x y@h",
    '"a b"c@h',
    b(" Co~okie: a b@h"),
    '{"a b@h',
  ];
  await assertAbsent(head.flatMap((start) => rest.map((end) => start + end)));
  // A path or query before the trigger is no password: the host stays readable.
  const url = b("GET https://h.invalid/a?to~ken=§ then mail ops@h.invalid");
  assert.equal(
    (await traced({ justification: url })).justification,
    b("GET https://h.invalid/a?to~ken=[REDACTED]"),
  );
});

// R4-T1: the user part of one URL must not swallow the `://` of the next, so
// every `://` before the cut is looked at.
test("R4-T1: a trigger in the password of a later URL leaves none of it", async () => {
  const rest = ['"ab,cd@h2', "'ab;cd@h2", "x y@h2", '{"a b@h2'];
  const head = [
    "x://h,y://u:§to~ken=",
    "x://h;y://u:§to~ken=",
    "x://h|y://u:§to~ken=",
    "x://h}y://u:§to~ken=",
    "x://h,y://§to~ken=",
    "redis://cache1.invalid,redis://app:§to~ken=",
    "x://h:1,y://u:§to~ken=",
    "a://h1;b://h2|c://u:§to~ken=",
    "a://h1:1}b+s.2://h2:2,C://u:§to~ken=",
    "a://h/p,b://h,c://u:§to~ken=",
    "a://u@h,b://h?q,c://u:§to~ken=",
    "a://h,b://h#f;c://§to~ken=",
    "1a://h,2b://u:§to~ken=",
  ].map((name) => b(name));
  await assertAbsent(head.flatMap((start) => rest.map((end) => start + end)));
});

// The inputs the comment above isSecretName names.
test("R5-T3: a field and the same words in a string can be judged differently", async () => {
  const [name, header] = [b("to~ken"), b("Co~okie")];
  const record = await traced({
    extra: { flag: { [name]: true }, slot: { key: header } },
    justification: `${name}: true`,
    outcome: `key: ${header}`,
  });
  assert.deepEqual(record.extra, { flag: { [name]: true }, slot: { key: header } });
  assert.equal(record.justification, `${name}: [REDACTED]`);
  assert.equal(record.outcome, "key: [REDACTED]");
});

// The writer redacts what JSON would write for a record, so a value cannot bring
// its own text to the line after redaction.
const written = async (fields) => {
  const dir = await mkdtemp(join(tmpdir(), "csm-trace-"));
  try {
    const file = join(dir, "trace.jsonl");
    const result = await appendTrace({ ...baseEntry(), ...fields }, { file });
    return { line: await readFile(file, "utf8"), entry: result.entry };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};
const secretText = () => b("pa~ssword: §");

test("R6: what an object's own toJSON returns is redacted, nested or for the entry", async () => {
  const text = secretText();
  const held = Object.defineProperty({ b: "plain" }, "__proto__", {
    value: { toJSON: () => text },
    enumerable: true,
  });
  const fn = Object.assign(() => 1, { toJSON: () => text });
  class Own {
    toJSON() {
      return text;
    }
  }
  for (const detail of [{ toJSON: () => text }, [{ toJSON: () => text }], held, fn, new Own()]) {
    const { line } = await written({ detail });
    assert.ok(!line.includes(S), line);
  }
  const { line } = await written({ toJSON: () => ({ a: text }) });
  assert.equal(line, `${JSON.stringify({ a: b("pa~ssword: [REDACTED]") })}\n`);
});

test("R6: an entry whose toJSON returns no object is refused and nothing is written", async () => {
  const dir = await mkdtemp(join(tmpdir(), "csm-trace-"));
  try {
    const file = join(dir, "trace.jsonl");
    for (const value of [secretText(), undefined, [1]])
      await assert.rejects(
        appendTrace({ ...baseEntry(), toJSON: () => value }, { file }),
        /must serialize to an object/,
      );
    await assert.rejects(readFile(file, "utf8"), { code: "ENOENT" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("R6: a boxed String is written as one redacted string", async () => {
  const { entry } = await written({ detail: new String(secretText()) });
  assert.equal(entry.detail, b("pa~ssword: [REDACTED]"));
});

test("R6: dates, URLs and boxed scalars are written as JSON writes them", async () => {
  const password = b("pa~ssword");
  const { entry } = await written({
    detail: [new Date(0), new Date(NaN), new Number(5), new Boolean(false)],
    url: new URL(b("https://u:§@h.invalid/")),
    [password]: new Date(0),
    same: { map: new Map([[1, 2]]), gone: undefined, fn: () => 1, list: [undefined] },
  });
  assert.deepEqual(entry.detail, ["1970-01-01T00:00:00.000Z", null, 5, false]);
  assert.equal(entry.url, "https://u:[REDACTED]@h.invalid/");
  assert.equal(entry[password], "[REDACTED]");
  assert.deepEqual(entry.same, { map: {}, list: [null] });
});

// Numbers under no credential name are written, so a Buffer's bytes are too.
test("R6: a Buffer is written as JSON writes it, its bytes redacted under a secret name", async () => {
  const [password, redacted] = [b("pa~ssword"), "[REDACTED]"];
  const { entry } = await written({
    detail: Buffer.from("ab"),
    [password]: Buffer.from("ab"),
  });
  assert.deepEqual(entry.detail, { type: "Buffer", data: [97, 98] });
  assert.deepEqual(entry[password], { type: redacted, data: [redacted, redacted] });
});

test("R6: a number JSON writes as null is null under a credential name", async () => {
  const name = b("to~ken");
  const { entry } = await written({ detail: { [name]: NaN, name, value: Infinity } });
  assert.deepEqual(entry.detail, { [name]: null, name, value: null });
});

// The header rule reads what is written: a name that JSON leaves out marks nothing.
test("R6: an inherited credential name is not written and marks nothing", async () => {
  const header = Object.assign(Object.create({ name: b("Co~okie") }), { value: "plain" });
  const { entry } = await written({ detail: header });
  assert.deepEqual(entry.detail, { value: "plain" });
});

test("R6: a cycle or a BigInt throws a TypeError and the log is not created", async () => {
  const dir = await mkdtemp(join(tmpdir(), "csm-trace-"));
  try {
    const file = join(dir, "trace.jsonl");
    const cycle = {};
    cycle.self = cycle;
    for (const detail of [cycle, 1n])
      await assert.rejects(appendTrace({ ...baseEntry(), detail }, { file }), TypeError);
    await assert.rejects(readFile(file, "utf8"), { code: "ENOENT" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// A known limit: toJSON runs on the caller's object, so a member it renames or a
// header name it leaves out is judged as written.
test("R6: a toJSON that reads this is judged by what it returns", async () => {
  const [password, header] = [b("pa~ssword"), b("Co~okie")];
  const renamed = {
    [password]: S,
    toJSON() {
      return { v: this[password] };
    },
  };
  const unnamed = {
    name: header,
    value: S,
    toJSON() {
      return { value: this.value };
    },
  };
  const { entry } = await written({ detail: [renamed, unnamed] });
  assert.deepEqual(entry.detail, [{ v: S }, { value: S }]);
});

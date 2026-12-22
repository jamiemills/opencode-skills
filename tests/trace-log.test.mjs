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
    assert.ok(text.includes("https://u:[REDACTED]@host.invalid/x"), "URL host survives");
    JSON.parse(text);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("words that merely end in 'key' are not redacted", async () => {
  const dir = await mkdtemp(join(tmpdir(), "csm-trace-"));
  try {
    const file = join(dir, "trace.jsonl");
    const prose = "monkey: banana, turkey=roast, hotkey: ctrl-c, --token-file path";
    await appendTrace(baseEntry({ justification: prose, extra: { hasToken: true } }), { file });
    const [parsed] = (await readLines(file)).map((line) => JSON.parse(line));
    assert.equal(parsed.justification, prose);
    assert.equal(parsed.extra.hasToken, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("redaction stays fast on long separator-heavy strings", async () => {
  const dir = await mkdtemp(join(tmpdir(), "csm-trace-"));
  try {
    const file = join(dir, "trace.jsonl");
    const hostile = [
      "a.",
      "a-",
      "-",
      "a://",
      "Key",
      '--token",',
      'Cookie: a="',
      "aKey_",
      "cookie:",
      "cookie=a;",
    ]
      .map((s) => s.repeat(60_000))
      .concat(
        `Cookie:${" ".repeat(200_000)}`,
        "\\ncookie:a".repeat(60_000),
        "cookie:a:".repeat(60_000),
      )
      .join(" ");
    const started = Date.now();
    await appendTrace(baseEntry({ justification: hostile }), { file });
    assert.ok(Date.now() - started < 5000, "redaction must not backtrack quadratically");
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
  assert.deepEqual(record.extra.args, ["run", "--token", "[REDACTED]", "--verbose"]);
});

test("compound names such as primaryKey are kept, secret key names are not", async () => {
  const prose =
    'primaryKey: id, cacheKey=v1:users, foreign_key: org_id, {"partitionKey":"tenant"}, ' +
    'cookie: consent banner, ["--token-file","path"], ["--token","--json"]';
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
    assert.match(record.justification, /keep.*this/, "text after the block survives");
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
    if (justification.includes("keep")) assert.match(record.justification, /keep/, justification);
  }
  const lines = await traced({ justification: `Cookie: a=1; b=${s}\nkeep this` });
  assert.equal(lines.justification, "Cookie: [REDACTED]\nkeep this");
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
    else if (justification.includes("keep")) assert.match(record.justification, /keep/);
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
  assert.deepEqual(record.extra.allowed, ["Cookie", "Host", "Accept"]);
});

test("harmless text holding escaped whitespace or header names is kept", async () => {
  const texts = [
    "a\\nname=value\\nb",
    "a\\ntitle: x",
    "[a,\\n b]",
    "run --verbose\\n--output file",
    "--token\\n--output file",
    "--token\\t\\n--output file",
    "\\nprimaryKey:\\n id\\f\\vcacheKey=v1",
    '["Cookie", "Host", "Accept"]',
    '{"name":"Content-Type","value":"text/plain"}',
    'the "Cookie", "Authorization" and "Host" headers',
  ];
  for (const justification of texts)
    assert.equal((await traced({ justification })).justification, justification);
});

test("a name with no value on its own line does not swallow the next secret name", async () => {
  const s = fake(1);
  // [text, lines split on "\n"; the harmless start that must survive]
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
      // A Cookie header legitimately takes the rest of its physical line.
      else if (!out.includes(kept.replaceAll('"', justification === text ? '"' : '\\"')))
        problems.push(`lost: ${justification} -> ${out}`);
    }
  }
  assert.deepEqual(problems, []);
});

test("header pair rules keep harmless lists and cover raw header arrays", async () => {
  const harmless = [
    '["Cookie","Accept"]',
    'vary: ["Cookie","Accept-Encoding"]',
    '["Host","Cookie","Accept"]',
    'omit("Authorization","Cookie")',
    'foo("cookie","strict")',
  ];
  for (const text of harmless) {
    for (const justification of [text, JSON.stringify({ c: text })])
      assert.equal((await traced({ justification })).justification, justification);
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
  assert.deepEqual((await traced({ extra })).extra, extra);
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
// Lines without a secret, and what of each must survive next to any secret line.
const HARMLESS_LINES = [
  ["PWD=/home/u", "PWD="],
  ["SHELL=/bin/zsh", "SHELL=/bin/zsh"],
  ["USER=root", "USER=root"],
  ["status=200", "status=200"],
  ["Accept: */*", "Accept: */*"],
  ["token_type: Bearer", "token_type: Bearer"],
];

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
        cases.push({ head: first, tail: second, real: separator === "\n", input: text });
        const wrapped = JSON.stringify({ c: text });
        cases.push({ head: first, tail: second, real: false, input: wrapped });
      }
    }
    const { extra } = await traced({ extra: { cases: cases.map((item) => item.input) } });
    cases.forEach(({ head, tail, real, input }, index) => {
      const out = extra.cases[index];
      for (const { secret } of [head, tail]) if (secret && out.includes(secret)) leaks.push(input);
      // After an escaped break a bare value or a header may take the line that
      // follows it, so the second line is only required after a real newline.
      for (const line of real ? [head, tail] : [head])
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

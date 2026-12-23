"use strict";

// T002: behavior tests for the opencode plugin wrapper. They use a fake client,
// a fake durable record written to a temp directory, and no network or real
// session. The wrapper is a thin adapter over the T001 core, so these tests pin
// only external behavior: exactly one bounded prompt per idle, the no-progress
// digest stop, the continuation budget, the kill switch, and fail-closed
// silence.
//
// SPIKE NOTE (open question, recorded per T002 / CR-03; do NOT run live here):
// Does `event.type === "session.idle"` actually fire at turn completion in the
// running opencode binary (1.18.32 installed vs 1.15.12 pinned SDK types), and
// does `client.session.prompt` re-enter the same session without recursive
// `session.idle` re-entry, an infinite continuation loop, or an awaited-hook
// deadlock? The SDK type declarations and vendor docs only describe the
// surface; this was never executed. It must be proved with a minimal local
// plugin harness or the T004 pilot before the supervisor is relied on, and a
// failed pilot is a NO-GO. These tests deliberately never start opencode.

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { CsmContinuePlugin } from "../../scripts/opencode-plugin/csm-continue.js";

// The assertions read the default trace path, so an exported override must not apply.
delete process.env.CSM_TRACE_LOG;

const IDLE = Object.freeze({ type: "session.idle", properties: { sessionID: "ses_test" } });
const ACTIVE = Object.freeze([".agents", "csm-build-state", "active.json"]);

const PLUGIN_DIR = join(import.meta.dirname, "..", "..", "scripts", "opencode-plugin");
const WRAPPER_SOURCE = join(PLUGIN_DIR, "csm-continue.js");
const CORE_SOURCE = join(PLUGIN_DIR, "csm-continue-core.mjs");

function workRecord() {
  return {
    schema: "csm-plan/2",
    status: "in_progress",
    control: { status: "in_progress", activeTasks: [] },
    tasks: [{ taskId: "T002", status: "pending" }],
  };
}

async function makeDirectory() {
  return mkdtemp(join(tmpdir(), "csm-continue-plugin-"));
}

async function writeActive(directory, record) {
  const target = join(directory, ...ACTIVE.slice(0, -1));
  await mkdir(target, { recursive: true });
  await writeFile(join(directory, ...ACTIVE), JSON.stringify(record));
}

function fakeClient() {
  const calls = [];
  const client = {
    session: {
      prompt: async (input) => {
        calls.push(input);
        return { info: {}, parts: [] };
      },
    },
  };
  return { client, calls };
}

async function withDirectory(body) {
  const directory = await makeDirectory();
  try {
    return await body(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("one idle with work remaining injects exactly one prompt", async () => {
  await withDirectory(async (directory) => {
    await writeActive(directory, workRecord());
    const { client, calls } = fakeClient();
    const hooks = await CsmContinuePlugin({ client, directory });
    await hooks.event({ event: IDLE });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].path.id, "ses_test");
    const part = calls[0].body.parts[0];
    assert.equal(part.type, "text");
    assert.ok(typeof part.text === "string" && part.text.length > 0);
  });
});

test("a second idle with an unchanged digest injects none", async () => {
  await withDirectory(async (directory) => {
    await writeActive(directory, workRecord());
    const { client, calls } = fakeClient();
    const hooks = await CsmContinuePlugin({ client, directory });
    await hooks.event({ event: IDLE });
    assert.equal(calls.length, 1);
    await hooks.event({ event: IDLE });
    assert.equal(calls.length, 1);
  });
});

test("budget exhaustion injects none", async () => {
  process.env.CSM_CONTINUE_MAX = "1";
  try {
    await withDirectory(async (directory) => {
      await writeActive(directory, workRecord());
      const { client, calls } = fakeClient();
      const hooks = await CsmContinuePlugin({ client, directory });
      await hooks.event({ event: IDLE });
      assert.equal(calls.length, 1);
      // Advance the digest so only the budget can stop the second idle.
      await writeActive(directory, { ...workRecord(), lastCheckpoint: "cycle 1" });
      await hooks.event({ event: IDLE });
      assert.equal(calls.length, 1);
    });
  } finally {
    delete process.env.CSM_CONTINUE_MAX;
  }
});

test("kill switch injects none", async () => {
  process.env.CSM_CONTINUE_KILL = "1";
  try {
    await withDirectory(async (directory) => {
      await writeActive(directory, workRecord());
      const { client, calls } = fakeClient();
      const hooks = await CsmContinuePlugin({ client, directory });
      await hooks.event({ event: IDLE });
      assert.equal(calls.length, 0);
    });
  } finally {
    delete process.env.CSM_CONTINUE_KILL;
  }
});

test("missing client is silent", async () => {
  await withDirectory(async (directory) => {
    await writeActive(directory, workRecord());
    const hooks = await CsmContinuePlugin({ client: { session: {} }, directory });
    await hooks.event({ event: IDLE });
    const bare = await CsmContinuePlugin({ directory });
    await bare.event({ event: IDLE });
  });
});

test("no active run is silent", async () => {
  await withDirectory(async (directory) => {
    const { client, calls } = fakeClient();
    const hooks = await CsmContinuePlugin({ client, directory });
    await hooks.event({ event: IDLE });
    assert.equal(calls.length, 0);
  });
});

// T002 repair: the installed plugin has no repository around it, so the wrapper
// must resolve ONLY its sibling core. Prove no repo-relative import remains, and
// that a copy of the two files loads and runs from a bare temp directory.
test("the wrapper imports only node builtins and its sibling core", async () => {
  const source = await readFile(WRAPPER_SOURCE, "utf8");
  const specifiers = [
    ...source.matchAll(/from\s+["']([^"']+)["']/g),
    ...source.matchAll(/import\(\s*["']([^"']+)["']\s*\)/g),
    ...source.matchAll(/require\(\s*["']([^"']+)["']\s*\)/g),
  ].map((match) => match[1]);
  assert.ok(specifiers.length > 0, "the wrapper must have resolvable imports");
  for (const specifier of specifiers) {
    assert.ok(
      specifier.startsWith("node:") || specifier.startsWith("./"),
      `unexpected import specifier: ${specifier}`,
    );
    assert.ok(!specifier.includes("csm-build"), `repo-relative import must be gone: ${specifier}`);
  }
  assert.ok(!source.includes("../../"), "no parent-relative path may remain in the wrapper");
});

test("an installed copy with no repo present loads and injects one bounded prompt", async () => {
  const installDir = await mkdtemp(join(tmpdir(), "csm-installed-plugin-"));
  const workDir = await mkdtemp(join(tmpdir(), "csm-installed-work-"));
  try {
    // The installed shape: exactly the two plugin files, plus a neutral module
    // marker so Node loads the .js as ESM outside the repository.
    await writeFile(join(installDir, "package.json"), '{"type":"module"}');
    await copyFile(WRAPPER_SOURCE, join(installDir, "csm-continue.js"));
    await copyFile(CORE_SOURCE, join(installDir, "csm-continue-core.mjs"));
    await writeActive(workDir, workRecord());

    const installed = await import(pathToFileURL(join(installDir, "csm-continue.js")).href);
    const { client, calls } = fakeClient();
    const hooks = await installed.CsmContinuePlugin({ client, directory: workDir });
    await hooks.event({ event: IDLE });
    assert.equal(calls.length, 1, "the installed copy must inject exactly one prompt");
    assert.equal(calls[0].path.id, "ses_test");

    await hooks.event({ event: IDLE });
    assert.equal(calls.length, 1, "the installed copy still bounds prompts per idle");
  } finally {
    await rm(installDir, { recursive: true, force: true });
    await rm(workDir, { recursive: true, force: true });
  }
});

// T015 activation wiring: with no explicit pointer, the wrapper auto-discovers
// the newest NON-TERMINAL build state and pairs its plan by runId, so a live run
// is supervised without any manual `active.json`.
async function writeJson(directory, rel, value) {
  const target = join(directory, ...rel.split("/").slice(0, -1));
  await mkdir(target, { recursive: true });
  await writeFile(join(directory, rel), JSON.stringify(value));
}

test("auto-discovers a non-terminal build state and pairs its plan by runId", async () => {
  await withDirectory(async (directory) => {
    await writeJson(directory, ".agents/csm-build-state/run-build.json", {
      schema: "csm-build-state/1",
      runId: "run-pilot-1",
      status: "in_progress",
      control: { currentState: "CHECKPOINT", activeTasks: [] },
      journal: [{ timestamp: new Date().toISOString() }],
    });
    await writeJson(directory, ".agents/plans/2026-01-01-pilot-csm.json", {
      schema: "csm-plan/2",
      runId: "run-pilot-1",
      tasks: [{ taskId: "T001", status: "pending" }],
    });
    const { client, calls } = fakeClient();
    const hooks = await CsmContinuePlugin({ client, directory });
    await hooks.event({ event: IDLE });
    assert.equal(calls.length, 1, "a discovered live run must be continued");
    const text = calls[0].body.parts[0].text;
    assert.ok(text.includes("--record "), "resume command carries the record path");
    assert.ok(text.includes("--plan "), "resume command carries the plan path");
    assert.ok(text.includes("2026-01-01-pilot-csm.json"), "paired plan path is concrete");
  });
});

test("a terminal build state is ignored by discovery", async () => {
  await withDirectory(async (directory) => {
    await writeJson(directory, ".agents/csm-build-state/run-done.json", {
      schema: "csm-build-state/1",
      runId: "run-done",
      status: "complete",
      control: { currentState: "COMPLETE", activeTasks: [] },
    });
    const { client, calls } = fakeClient();
    const hooks = await CsmContinuePlugin({ client, directory });
    await hooks.event({ event: IDLE });
    assert.equal(calls.length, 0, "no continuation once the run is terminal");
  });
});

// T015 freshness gate: a stale abandoned in_progress build state (as several old
// runs sit in this repository) must NOT trigger a continuation; only a recently
// updated run is considered active by auto-discovery.
test("a stale non-terminal build state is ignored; a widened window discovers it", async () => {
  await withDirectory(async (directory) => {
    await writeJson(directory, ".agents/csm-build-state/2026-01-01-stale-build.json", {
      schema: "csm-build-state/1",
      runId: "run-stale",
      status: "in_progress",
      control: { currentState: "CHECKPOINT", activeTasks: [] },
      journal: [{ timestamp: hoursFromNow(-48) }],
    });
    await writeJson(directory, ".agents/plans/2026-01-01-stale-csm.json", {
      schema: "csm-plan/2",
      runId: "run-stale",
      tasks: [{ taskId: "T001", status: "pending" }],
    });

    assert.equal((await idleOnce(directory)).length, 0, "a stale run must not be continued");

    process.env.CSM_CONTINUE_FRESH_MS = String(72 * 60 * 60 * 1000);
    try {
      assert.equal((await idleOnce(directory)).length, 1, "a widened window discovers the run");
    } finally {
      delete process.env.CSM_CONTINUE_FRESH_MS;
    }
  });
});

const hoursFromNow = (hours) => new Date(Date.now() + hours * 60 * 60 * 1000).toISOString();

async function idleOnce(directory) {
  const { client, calls } = fakeClient();
  await (await CsmContinuePlugin({ client, directory })).event({ event: IDLE });
  return calls;
}

const idleFor = (sessionID) => ({ event: { type: "session.idle", properties: { sessionID } } });

// The shape csm-build really writes: its own runId, no planPath, and the source
// plan named by inputs[] and provenance.sourcePlan.
function realBuildState({ runId = "run-build-1", inputs = true, ...extra } = {}) {
  return {
    schema: "csm-build-state/2",
    runId,
    status: "in_progress",
    control: { currentState: "DISPATCH", activeTasks: [] },
    inputs: inputs
      ? [{ name: "plan", artifactId: "art-p", path: ".agents/plans/2026-01-01-real-csm.json" }]
      : [],
    provenance: { sourcePlan: "art-p" },
    journal: [{ timestamp: new Date().toISOString() }],
    ...extra,
  };
}

const realPlan = (statuses = ["pending", "pending"]) => ({
  schema: "csm-plan/2",
  artifactId: "art-p",
  runId: "run-plan-1",
  tasks: statuses.map((status, index) => ({ taskId: `T00${index + 1}`, status })),
});

const REAL_PLAN = ".agents/plans/2026-01-01-real-csm.json";
const RUN_FILE = ".agents/csm-build-state/run.json";

test("E-01: a prompt that resolves after its own turn's idle cannot recurse", async () => {
  await withDirectory(async (directory) => {
    await writeActive(directory, workRecord());
    let prompts = 0;
    let hooks;
    const client = {
      session: {
        // Like the real host: the injected turn finishes, emitting session.idle,
        // before prompt() resolves.
        prompt: async () => {
          prompts += 1;
          if (prompts < 40) await hooks.event({ event: IDLE });
        },
      },
    };
    hooks = await CsmContinuePlugin({ client, directory });
    await hooks.event({ event: IDLE });
    assert.equal(prompts, 1);
  });
});

test("E-01: re-entrant turns that make progress stop at the budget", async () => {
  await withDirectory(async (directory) => {
    await writeActive(directory, workRecord());
    let prompts = 0;
    let hooks;
    const client = {
      session: {
        prompt: async () => {
          prompts += 1;
          await writeActive(directory, { ...workRecord(), lastCheckpoint: `cycle ${prompts}` });
          if (prompts < 40) await hooks.event({ event: IDLE });
        },
      },
    };
    hooks = await CsmContinuePlugin({ client, directory });
    await hooks.event({ event: IDLE });
    assert.equal(prompts, 5);
  });
});

test("E-01: concurrent idles on an unchanged record dispatch once", async () => {
  await withDirectory(async (directory) => {
    await writeActive(directory, workRecord());
    let prompts = 0;
    const client = {
      session: {
        prompt: async () => {
          prompts += 1;
          await new Promise((done) => setTimeout(done, 25));
        },
      },
    };
    const hooks = await CsmContinuePlugin({ client, directory });
    await Promise.all(Array.from({ length: 12 }, (_, i) => hooks.event(idleFor(`ses_${i}`))));
    assert.equal(prompts, 1);
  });
});

test("E-07: a real build state is paired with its plan through inputs and sourcePlan", async () => {
  for (const inputs of [true, false]) {
    await withDirectory(async (directory) => {
      await writeJson(directory, RUN_FILE, realBuildState({ inputs }));
      await writeJson(directory, REAL_PLAN, realPlan());
      const calls = await idleOnce(directory);
      assert.equal(calls.length, 1, `pending plan tasks must be seen (inputs=${inputs})`);
      assert.match(calls[0].body.parts[0].text, /--plan \S+2026-01-01-real-csm\.json/);
    });
  }
});

test("E-07: an unreadable or unrelated plan never reads as no work remaining", async () => {
  for (const content of ["{ truncated", JSON.stringify({ hello: 1 }), null]) {
    await withDirectory(async (directory) => {
      await writeJson(directory, RUN_FILE, realBuildState());
      if (content !== null) {
        await mkdir(join(directory, ".agents", "plans"), { recursive: true });
        await writeFile(join(directory, REAL_PLAN), content);
      }
      const calls = await idleOnce(directory);
      assert.equal(calls.length, 1, `unreadable plan (${content}) is outstanding work`);
      const text = calls[0].body.parts[0].text;
      assert.match(text, /source plan could not be read/);
      assert.ok(!text.includes("<plan-path>"), "no literal placeholder is injected");
    });
  }
});

test("E-08: freshness follows record timestamps, not file mtime", async () => {
  for (const journal of [
    [{ timestamp: hoursFromNow(-48) }],
    [{ timestamp: hoursFromNow(48) }],
    [],
  ]) {
    await withDirectory(async (directory) => {
      // Written now, as a clone or checkout would: the mtime is fresh.
      await writeJson(directory, RUN_FILE, realBuildState({ journal }));
      // Pairable by runId too, so only the freshness gate can keep this inert.
      await writeJson(directory, REAL_PLAN, { ...realPlan(), runId: "run-build-1" });
      assert.equal((await idleOnce(directory)).length, 0, JSON.stringify(journal));
    });
  }
});

test("E-16: plan progress between idles counts as progress", async () => {
  await withDirectory(async (directory) => {
    await writeJson(directory, RUN_FILE, realBuildState());
    await writeJson(directory, REAL_PLAN, realPlan());
    const { client, calls } = fakeClient();
    const hooks = await CsmContinuePlugin({ client, directory });
    await hooks.event({ event: IDLE });
    await writeJson(directory, REAL_PLAN, realPlan(["completed", "pending"]));
    await hooks.event({ event: IDLE });
    assert.equal(calls.length, 2);
  });
});

test("E-16: the budget is per run and survives a plugin restart", async () => {
  process.env.CSM_CONTINUE_MAX = "1";
  try {
    await withDirectory(async (directory) => {
      await writeActive(directory, { ...workRecord(), runId: "run-a" });
      const { client, calls } = fakeClient();
      const hooks = await CsmContinuePlugin({ client, directory });
      await hooks.event({ event: IDLE });
      await writeActive(directory, { ...workRecord(), runId: "run-b" });
      await hooks.event({ event: IDLE });
      assert.equal(calls.length, 2, "another run has its own budget");

      await writeActive(directory, { ...workRecord(), runId: "run-a", lastCheckpoint: "c1" });
      assert.equal((await idleOnce(directory)).length, 0, "a restart does not reset the budget");
    });
  } finally {
    delete process.env.CSM_CONTINUE_MAX;
  }
});

test("E-16: a failed dispatch may be retried but still spends budget", async () => {
  await withDirectory(async (directory) => {
    await writeActive(directory, workRecord());
    let attempts = 0;
    const client = {
      session: {
        prompt: async () => {
          attempts += 1;
          throw new Error("host unavailable");
        },
      },
    };
    const hooks = await CsmContinuePlugin({ client, directory });
    for (let i = 0; i < 9; i += 1) await hooks.event({ event: IDLE });
    assert.equal(attempts, 5);
  });
});

test("E-20a: an unreadable CSM_CONTINUE_RECORD does not fall back to another run", async () => {
  process.env.CSM_CONTINUE_RECORD = "missing.json";
  try {
    await withDirectory(async (directory) => {
      await writeJson(directory, RUN_FILE, realBuildState());
      await writeJson(directory, REAL_PLAN, realPlan());
      assert.equal((await idleOnce(directory)).length, 0);
      assert.match(await readTrace(directory), /record-unreadable/);
    });
  } finally {
    delete process.env.CSM_CONTINUE_RECORD;
  }
});

async function readTrace(directory) {
  return readFile(join(directory, ".agents", "logs", "trace.jsonl"), "utf8");
}

test("E-20a: every decision and dispatch failure is traced", async () => {
  await withDirectory(async (directory) => {
    await writeActive(directory, { ...workRecord(), runId: "run-traced" });
    const client = {
      session: {
        prompt: async () => {
          throw new Error("host unavailable");
        },
      },
    };
    await (await CsmContinuePlugin({ client, directory })).event({ event: IDLE });
    const entries = (await readTrace(directory))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      entries.map((entry) => entry.outcome),
      ["continue:work-remaining", "failed:dispatch-error"],
    );
    for (const entry of entries) {
      assert.equal(entry.runId, "run-traced");
      assert.equal(entry.actor, "csm-continue");
      assert.match(entry.ts, /Z$/);
      for (const field of ["action", "target", "justification"]) assert.ok(entry[field]);
    }
  });
});

// Pins a stated limit: the plugin writes its own trace lines and does not redact them.
test("the plugin's trace record holds a run id as given, without redaction", async () => {
  await withDirectory(async (directory) => {
    const runId = `${["pass", "word"].join("")}: ${randomBytes(6).toString("hex")}`;
    await writeActive(directory, { ...workRecord(), runId });
    assert.equal((await idleOnce(directory)).length, 1);
    const trace = await readTrace(directory);
    assert.ok(trace.includes(runId), "the run id is not on the line as given");
    assert.equal(JSON.parse(trace.trim()).runId, runId);
  });
});

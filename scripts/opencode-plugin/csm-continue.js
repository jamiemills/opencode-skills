import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { dirname, isAbsolute, join, sep } from "node:path";

import {
  BUDGET_STATE_SCHEMA,
  BUDGET_STATE_SEGMENTS,
  decideContinuation,
  evaluateReadiness,
  planMatchesRecord,
  progressDigest,
  runKey,
} from "./csm-continue-core.mjs";

// T002: opencode plugin wrapper over the pure continuation core (T001). It
// subscribes to `session.idle`, locates the active build run's durable record in
// the working directory, computes readiness from that record and its paired
// plan, and injects at most one bounded continuation prompt per idle. Every path
// is fail-closed and never throws into the host: an absent run, an unavailable
// client, or any error leaves the host untouched. Decisions and failures for a
// located run are appended to the repository trace log. Import has no side
// effects, and the wrapper depends ONLY on its sibling core (plus node
// builtins) so the installer can drop both files into the opencode plugins
// directory with no repository present.
//
// Activation wiring (T015): an explicit `CSM_CONTINUE_RECORD` wins, then the
// conventional `.agents/csm-build-state/active.json`, then auto-discovery of the
// newest NON-TERMINAL `.agents/csm-build-state/*.json`. The matching plan is
// resolved from `record.planPath`, `inputs[]`, `provenance.sourcePlan`, else
// paired by `runId` against `.agents/plans/*-csm.json`. This makes the supervisor work without a manual
// pointer while remaining inert when no live run exists.

export const DEFAULT_MAX_CONTINUES = 5;
// Auto-discovery only considers a build state whose own timestamps (not the file
// mtime, which a clone or checkout refreshes) show a recent update, so stale abandoned runs (in_progress records left in a repo) never
// cause spurious continuation prompts. An explicit `active.json` or
// `CSM_CONTINUE_RECORD` pointer bypasses this freshness gate.
export const DEFAULT_FRESH_MS = 6 * 60 * 60 * 1000;
const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;
export const ACTIVE_RECORD_SEGMENTS = Object.freeze([".agents", "csm-build-state", "active.json"]);
const BUILD_STATE_SCHEMAS = new Set(["csm-build-state/1", "csm-build-state/2"]);
const TERMINAL_BUILD_STATES = new Set(["COMPLETE", "BLOCKED", "SUPERSEDED"]);
const TERMINAL_STATUSES = new Set(["complete", "blocked", "superseded"]);

function maxContinuesFrom(env) {
  const parsed = Number.parseInt(env?.CSM_CONTINUE_MAX ?? "", 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_MAX_CONTINUES;
}

const absolute = (directory, value) => (isAbsolute(value) ? value : join(directory, value));

async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return null;
  }
}

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isNonTerminalBuildState(value) {
  if (!isRecord(value) || !BUILD_STATE_SCHEMAS.has(value.schema)) return false;
  if (TERMINAL_BUILD_STATES.has(value?.control?.currentState)) return false;
  if (TERMINAL_STATUSES.has(String(value?.status ?? "").toLowerCase())) return false;
  return true;
}

// Only a live build state depends on its plan to say what is left: null tasks
// there mean unknown work, not finished work. The CLI shares this rule.
export function isPlanUnavailable(record, tasks) {
  return tasks === null && isNonTerminalBuildState(record);
}

// Read an explicit `CSM_CONTINUE_RECORD` override, or the conventional
// `active.json`. Either one, once named or present, is authoritative: if it
// cannot be read, the result carries `unreadable` and nothing else is tried.
async function readExplicitRecord(directory, env) {
  const override = typeof env?.CSM_CONTINUE_RECORD === "string" ? env.CSM_CONTINUE_RECORD : "";
  const path = override
    ? absolute(directory, override)
    : join(directory, ...ACTIVE_RECORD_SEGMENTS);
  if (!override && !existsSync(path)) return null;
  const value = await readJson(path);
  return isRecord(value) ? { record: value, path } : { unreadable: path };
}

// The latest instant the record itself says it was updated, or null.
function updatedAtMs(record) {
  const journal = Array.isArray(record?.journal) ? record.journal : [];
  const stamps = [...journal.map((event) => event?.timestamp), record?.completion?.verifiedAt]
    .map((value) => (typeof value === "string" ? Date.parse(value) : Number.NaN))
    .filter(Number.isFinite);
  return stamps.length > 0 ? Math.max(...stamps) : null;
}

async function findRecord(directory, env) {
  const explicit = await readExplicitRecord(directory, env);
  if (explicit) return explicit;
  const dir = join(directory, ".agents", "csm-build-state");
  let names;
  try {
    names = await readdir(dir);
  } catch {
    return null;
  }
  const parsed = Number.parseInt(env?.CSM_CONTINUE_FRESH_MS ?? "", 10);
  const freshness = Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_FRESH_MS;
  const candidates = [];
  for (const name of names) {
    if (!name.endsWith(".json") || name === "active.json") continue;
    const path = join(dir, name);
    const value = await readJson(path);
    if (!isNonTerminalBuildState(value)) continue;
    const updated = updatedAtMs(value);
    const age = updated === null ? Number.NaN : Date.now() - updated;
    if (!(age <= freshness && age >= -MAX_CLOCK_SKEW_MS)) continue;
    candidates.push({ record: value, path, updated });
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => b.updated - a.updated);
  const best = candidates[0];
  return { record: best.record, path: best.path };
}

// Auto-discover the newest non-terminal build state under
// `.agents/csm-build-state/`. Records that are complete/blocked/superseded are
// ignored so the supervisor stays inert once a run has ended.
export async function discoverBuildState(directory, env = process.env) {
  const found = await findRecord(directory, env);
  return found?.record ? found : null;
}

// A record-declared plan path: relative, and contained in the working tree.
function declaredPath(value) {
  return typeof value === "string" &&
    value.endsWith(".json") &&
    !isAbsolute(value) &&
    !value.split(/[\\/]/).includes("..")
    ? value
    : null;
}

// The plan the record itself points at, if any.
function declaredPlanPath(record) {
  if (typeof record?.planPath === "string" && record.planPath !== "") return record.planPath;
  const inputs = Array.isArray(record?.inputs) ? record.inputs : [];
  const input = inputs.find((entry) => entry?.name === "plan");
  return declaredPath(input?.path) ?? declaredPath(record?.provenance?.sourcePlan);
}

// Resolve the plan paired with a build state: the path the record declares,
// else the `.agents/plans/*-csm.json` named by `provenance.sourcePlan`, else the
// one whose `runId` matches the record.
export async function resolvePlanPath(record, directory) {
  const declared = declaredPlanPath(record);
  if (declared) return absolute(directory, declared);
  const source = record?.provenance?.sourcePlan;
  const runId = record?.runId;
  const dir = join(directory, ".agents", "plans");
  let names;
  try {
    names = await readdir(dir);
  } catch {
    return null;
  }
  let sameRun = null;
  for (const name of names) {
    if (!name.endsWith("-csm.json")) continue;
    const path = join(dir, name);
    const plan = await readJson(path);
    if (!isRecord(plan)) continue;
    if (typeof source === "string" && plan.artifactId === source) return path;
    if (typeof runId === "string" && runId !== "" && plan.runId === runId) sameRun ??= path;
  }
  return sameRun;
}

// Locate the active run's durable record and its optional plan. The returned
// record carries `recordPath`/`planPath` so the resume command is concrete.
export async function locateActiveRecord(directory, env = process.env) {
  const located = await discoverBuildState(directory, env);
  if (!located) return null;
  const planPath = await resolvePlanPath(located.record, directory);
  return {
    record: {
      ...located.record,
      recordPath: located.path,
      ...(planPath ? { planPath } : {}),
    },
    path: located.path,
    planPath: planPath ?? null,
  };
}

// A build-state record carries no tasks of its own; its source plan supplies
// them. Returns null when that plan cannot be read or is not this run's plan.
export async function loadPlanTasks(record, directory) {
  if (typeof record?.planPath !== "string" || record.planPath === "") return null;
  const path = absolute(directory, record.planPath);
  const plan = await readJson(path);
  const pointer = declaredPlanPath({ ...record, planPath: undefined });
  const declared = pointer !== null && path.endsWith(`${sep}${join(pointer)}`);
  return planMatchesRecord(plan, record, { declared }) ? plan.tasks : null;
}

function continuationPrompt(decision, planUnavailable, planPath) {
  if (planUnavailable)
    return `Continue the active build run: work remains. Its source plan could not be read (${
      planPath ?? "no matching plan found"
    }); locate and validate the plan before resuming.`;
  return decision?.command
    ? `Continue the active build run: work remains. Resume with: ${decision.command}`
    : "Continue the active build run: work remains.";
}

async function injectContinuation(client, sessionID, prompt) {
  try {
    await client.session.prompt({
      path: { id: sessionID },
      body: { parts: [{ type: "text", text: prompt }] },
    });
    return null;
  } catch (error) {
    return String(error?.code ?? error?.name ?? "Error");
  }
}

// The shared trace log is anchored to the main worktree, so a linked worktree's
// entries survive its removal.
function traceTarget(directory, env) {
  if (typeof env?.CSM_TRACE_LOG === "string" && isAbsolute(env.CSM_TRACE_LOG))
    return env.CSM_TRACE_LOG;
  let root = directory;
  try {
    const pointer = /^gitdir: (.+?)[\\/]\.git[\\/]worktrees[\\/]/.exec(
      readFileSync(join(directory, ".git"), "utf8"),
    );
    if (pointer) root = pointer[1];
  } catch {
    // a main checkout (`.git` is a directory) or no repository at all
  }
  return existsSync(join(root, ".agents")) ? join(root, ".agents", "logs", "trace.jsonl") : null;
}

// Best-effort: tracing never changes a decision.
function trace(directory, record, outcome, justification) {
  try {
    const target = traceTarget(directory, process.env);
    if (!target) return;
    mkdirSync(dirname(target), { recursive: true });
    const entry = {
      ts: new Date().toISOString(),
      runId: runKey(record) || "unknown",
      actor: "csm-continue",
      action: "continuation-decision",
      target: String(record?.recordPath ?? "record"),
      justification,
      outcome,
      kind: "decision",
      label: "production",
    };
    appendFileSync(target, `${JSON.stringify(entry)}\n`);
  } catch {
    // an unwritable log is not a reason to disturb the host
  }
}

// Persisted budgets. Null means the state exists but cannot be trusted.
function readRuns(path) {
  try {
    const state = JSON.parse(readFileSync(path, "utf8"));
    return state?.schema === BUDGET_STATE_SCHEMA && isRecord(state.runs) ? state.runs : null;
  } catch (error) {
    return error?.code === "ENOENT" ? {} : null;
  }
}

function writeRun(path, key, entry) {
  try {
    const runs = readRuns(path) ?? {};
    mkdirSync(dirname(path), { recursive: true });
    const temporary = `${path}.${process.pid}.tmp`;
    writeFileSync(
      temporary,
      `${JSON.stringify({ schema: BUDGET_STATE_SCHEMA, runs: { ...runs, [key]: entry } })}\n`,
    );
    renameSync(temporary, path);
  } catch {
    // the in-memory budget still bounds this process
  }
}

export async function CsmContinuePlugin({ client, directory } = {}) {
  const dir = typeof directory === "string" && directory !== "" ? directory : process.cwd();
  const maxContinues = maxContinuesFrom(process.env);
  const statePath = join(dir, ...BUDGET_STATE_SEGMENTS);
  const memory = new Map();
  const sessions = new Map();

  const spentBy = (key) => {
    const runs = readRuns(statePath);
    if (runs === null) return null;
    const held = memory.get(key);
    const stored = runs[key];
    if (!held || (stored && stored.continues > held.continues)) return stored ?? { continues: 0 };
    return held;
  };
  const remember = (key, entry) => {
    memory.set(key, entry);
    writeRun(statePath, key, entry);
  };

  async function handleIdle(sessionID) {
    const found = await findRecord(dir, process.env);
    if (!found) return;
    if (!found.record) {
      trace(dir, { recordPath: found.unreadable }, "stop:record-unreadable", "cannot read record");
      return;
    }
    const planPath = await resolvePlanPath(found.record, dir);
    const record = {
      ...found.record,
      recordPath: found.path,
      ...(planPath ? { planPath } : {}),
    };
    const tasks = await loadPlanTasks(record, dir);
    const planUnavailable = isPlanUnavailable(record, tasks);
    const guard = evaluateReadiness({ record, tasks: tasks ?? [], planUnavailable });
    const key = runKey(record);
    const digest = progressDigest(record, tasks);

    // No await from here until the budget is reserved: concurrent sessions must
    // see each other's reservation before any of them dispatches.
    const spent = spentBy(key);
    if (spent === null) {
      trace(dir, record, "stop:budget-state-unreadable", statePath);
      return;
    }
    const decision = decideContinuation({
      record,
      guard,
      budget: { ...spent, maxContinues, digest },
      env: process.env,
    });
    const outcome = `${decision.action}:${decision.reason}`;
    const justification = guard.remaining.join(", ") || "no outstanding work";
    if (decision.action !== "continue") {
      trace(dir, record, outcome, justification);
      return;
    }
    if (typeof client?.session?.prompt !== "function") {
      trace(dir, record, "failed:client-unavailable", justification);
      return;
    }
    const reserved = { continues: (spent.continues ?? 0) + 1, lastDigest: digest };
    remember(key, reserved);
    trace(dir, record, outcome, justification);

    const failure = await injectContinuation(
      client,
      sessionID,
      continuationPrompt(decision, planUnavailable, planPath),
    );
    if (failure === null) return;
    // The attempt stays spent, but an undelivered prompt may be retried.
    const current = spentBy(key);
    if (current?.lastDigest === digest)
      remember(key, { continues: current.continues, lastDigest: spent.lastDigest });
    trace(dir, record, "failed:dispatch-error", failure);
  }

  // One evaluation at a time per session. An idle that arrives while one is
  // running (the injected turn ending before prompt() resolves) is coalesced
  // into a single re-evaluation afterwards instead of recursing.
  async function serialised(sessionID) {
    const running = sessions.get(sessionID);
    if (running) {
      running.again = true;
      return;
    }
    const state = { again: false };
    sessions.set(sessionID, state);
    try {
      do {
        state.again = false;
        await handleIdle(sessionID);
      } while (state.again);
    } finally {
      sessions.delete(sessionID);
    }
  }

  return {
    event: async (input) => {
      try {
        const event = input?.event ?? input;
        if (event?.type !== "session.idle") return;
        const sessionID = event?.properties?.sessionID;
        if (typeof sessionID !== "string" || sessionID === "") return;
        await serialised(sessionID);
      } catch {
        // Fail closed: a plugin error never crashes the host.
      }
    },
  };
}

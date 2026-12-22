#!/usr/bin/env node
"use strict";

// T003 (PART A): runner CLI for the opencode continuation supervisor. It reads
// the active run's durable build-state and source plan and prints, as JSON, the
// decision the plugin would take on its next idle: the same discovery, plan
// pairing, readiness check and persisted budget. It is import-safe (the
// direct-invocation guard prevents execution on import) and performs no writes.

import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import {
  BUDGET_STATE_SCHEMA,
  BUDGET_STATE_SEGMENTS,
  decideContinuation,
  evaluateReadiness,
  planMatchesRecord,
  progressDigest,
  runKey,
} from "./opencode-plugin/csm-continue-core.mjs";
import {
  DEFAULT_MAX_CONTINUES,
  isPlanUnavailable,
  loadPlanTasks,
  locateActiveRecord,
  resolvePlanPath,
} from "./opencode-plugin/csm-continue.js";

const argValue = (argv, name) => {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
};

async function readJson(filePath, label) {
  const raw = await readFile(filePath, "utf8");
  const value = JSON.parse(raw);
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new TypeError(`${label} must be a JSON object`);
  return value;
}

const print = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);

async function spentBy(key) {
  try {
    const state = await readJson(path.resolve(...BUDGET_STATE_SEGMENTS), "budget state");
    if (state.schema !== BUDGET_STATE_SCHEMA) throw new TypeError("unknown budget state");
    return state.runs?.[key] ?? { continues: 0 };
  } catch (error) {
    if (error?.code === "ENOENT") return { continues: 0 };
    throw error;
  }
}

// `--plan` naming the record's own plan is paired exactly as the plugin does it;
// any other file must identify itself as this run's plan.
async function planTasks(record, planFlag, declared) {
  if (planFlag === undefined || (declared && path.resolve(planFlag) === path.resolve(declared)))
    return loadPlanTasks(record, process.cwd());
  const plan = await readJson(record.planPath, "plan").catch(() => null);
  return planMatchesRecord(plan, record) ? plan.tasks : null;
}

export async function runContinuationCli(argv = process.argv.slice(2)) {
  const recordFlag = argValue(argv, "--record");
  const planFlag = argValue(argv, "--plan");
  try {
    let record;
    if (recordFlag === undefined) {
      record = (await locateActiveRecord(process.cwd(), process.env))?.record;
      if (!record) {
        print({ action: "stop", reason: "no-active-run", command: null });
        return 0;
      }
    } else {
      const recordPath = path.resolve(recordFlag);
      record = { ...(await readJson(recordPath, "build-state")), recordPath };
      const declared = await resolvePlanPath(record, process.cwd());
      if (declared) record.planPath = declared;
    }
    const declared = record.planPath;
    if (planFlag !== undefined) record.planPath = path.resolve(planFlag);
    const tasks = await planTasks(record, planFlag, declared);
    const planUnavailable = isPlanUnavailable(record, tasks);
    const parsed = Number.parseInt(process.env.CSM_CONTINUE_MAX ?? "", 10);
    const decision = decideContinuation({
      record,
      guard: evaluateReadiness({ record, tasks: tasks ?? [], planUnavailable }),
      budget: {
        ...(await spentBy(runKey(record))),
        maxContinues: parsed >= 0 ? parsed : DEFAULT_MAX_CONTINUES,
        digest: progressDigest(record, tasks),
      },
      env: process.env,
    });
    print(planUnavailable ? { ...decision, command: null } : decision);
    return 0;
  } catch (error) {
    // Fail closed: an unreadable run is not a reason to continue.
    print({ action: "stop", reason: "unreadable-record", command: null, error: error.message });
    return 1;
  }
}

// Compare real paths: through a symlinked checkout argv[1] and import.meta.url
// differ, and the CLI would exit 0 without running.
function isMain() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) process.exit(await runContinuationCli());

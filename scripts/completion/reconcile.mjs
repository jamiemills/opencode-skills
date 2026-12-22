"use strict";

// T001: reconcile a csm-plan against reality by running each task's declared
// acceptance signal, and write a completion ledger. Signals are parsed into an
// argv (NO shell) and limited to an allowlist of runners: repository Node
// scripts and tests, `make` targets, `test`, `grep` and `rg`. The one repository
// script that launches its own arguments, `with-node22.mjs --exec`, is held to
// the same allowlist. A signal therefore cannot itself name another binary or
// inline code, but running it still executes repository code (which may start
// any process), so reconcile only plans you trust. Completeness is
// dependency-aware and distinguishes passes, skips, and dependency blocks.
// Injectable `runSignal` for unit tests; the CLI runs the real commands.

import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const UNSAFE = /[;&|<>$`(){}[\]\n]/;

const insideRepo = (arg) =>
  !arg.startsWith("-") && !arg.startsWith("/") && !arg.split(/[\\/]/).includes("..");
const NODE_TEST_FLAG = /^--(test|test-concurrency=\d+|test-name-pattern=.*|test-only)$/;

const onlyCsmEnv = (env) => Object.keys(env).every((key) => key.startsWith("CSM_"));

function takeEnv(tokens) {
  const env = {};
  let index = 0;
  while (index < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[index])) {
    const eq = tokens[index].indexOf("=");
    env[tokens[index].slice(0, eq)] = tokens[index].slice(eq + 1);
    index += 1;
  }
  return { env, rest: tokens.slice(index) };
}

// By the file Node would actually open, so another spelling of the path (case on
// macOS, a symlink) is still recognised.
function isNodeWrapper(script) {
  let file = resolve(ROOT, script);
  try {
    file = realpathSync.native(file);
  } catch {
    // no such file: judge the name as written
  }
  return basename(file).toLowerCase() === "with-node22.mjs";
}

// `--print` launches nothing; `--exec` launches the rest of the line, which must
// be an allowed command itself, optionally behind `env CSM_*=...`.
function allowedWrapperArgs(args) {
  if (args[0] === "--print") return args.length === 1;
  if (args[0] !== "--exec") return false;
  let [name, ...rest] = args.slice(1);
  if (name === "env") {
    const inner = takeEnv(rest);
    if (!onlyCsmEnv(inner.env)) return false;
    [name, ...rest] = inner.rest;
  }
  return Boolean(RUNNERS.get(name)?.(rest));
}

// Which argument lists each runner accepts.
const RUNNERS = new Map([
  [
    "node",
    (args) =>
      args[0] === "--test"
        ? args.every((arg) => NODE_TEST_FLAG.test(arg) || insideRepo(arg))
        : args.length > 0 &&
          insideRepo(args[0]) &&
          (!isNodeWrapper(args[0]) || allowedWrapperArgs(args.slice(1))),
  ],
  ["make", (args) => args.every((arg) => /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(arg))],
  ["test", () => true],
  ["grep", () => true],
  [
    "rg",
    (args) => !args.some((arg) => arg.startsWith("--pre") || arg.startsWith("--hostname-bin")),
  ],
]);

export function parseSignalCommand(signal) {
  const match = String(signal ?? "").match(/`([^`]+)`/);
  return match ? match[1] : null;
}

export function splitCommand(command) {
  const text = String(command ?? "").trim();
  if (text === "") throw new TypeError("empty signal command");
  if (UNSAFE.test(text)) throw new TypeError(`unsafe signal command: ${text}`);
  const tokens =
    text
      .match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g)
      ?.map((token) => token.replace(/^["']|["']$/g, "")) ?? [];
  const { env, rest } = takeEnv(tokens);
  const [name, ...args] = rest;
  if (!name) throw new TypeError("empty signal command");
  if (!RUNNERS.get(name)?.(args) || !onlyCsmEnv(env))
    throw new TypeError(`refused signal command: ${text}`);
  return { file: name === "node" ? process.execPath : name, args, env };
}

export function classify(result) {
  if (result?.skipped) return "partial";
  return result?.ok ? "complete" : "pending";
}

export function reconcilePlan({ plan, runSignal, sampledAt = new Date().toISOString() }) {
  const ordered = (plan.tasks ?? []).toSorted((a, b) => a.ordinal - b.ordinal);
  // Pass 1: each task's OWN signal outcome, independent of ordering.
  const evaluated = ordered.map((task) => {
    const signal = parseSignalCommand(task.acceptanceSignal);
    let result = { ok: false, code: null };
    if (signal) {
      try {
        result = runSignal(signal) ?? result;
      } catch (error) {
        result = { ok: false, code: null, error: String(error?.message ?? error) };
      }
    }
    return { task, signal, exitCode: result.code ?? null, own: classify(result) };
  });
  // Pass 2: a complete task whose dependencies are not all complete becomes
  // `blocked-deps`. Resolve to a fixpoint so a task never spuriously depends on
  // an un-evaluated higher-ordinal task (ordinal order is not dependency order).
  const statusById = new Map(evaluated.map((e) => [e.task.taskId, e.own]));
  const depsOf = new Map(evaluated.map((e) => [e.task.taskId, e.task.dependsOn ?? []]));
  // A task in or behind a dependency cycle (a self dependency included) can never
  // be satisfied: peel off every task whose dependencies are clear; the rest stay.
  const stuck = new Set(depsOf.keys());
  for (let changed = true; changed;) {
    changed = false;
    for (const id of stuck) {
      if (depsOf.get(id).some((dep) => stuck.has(dep))) continue;
      stuck.delete(id);
      changed = true;
    }
  }
  for (const id of stuck) statusById.set(id, "blocked-deps");
  for (let changed = true; changed;) {
    changed = false;
    for (const [id, status] of statusById) {
      if (status !== "complete") continue;
      if (depsOf.get(id).every((dep) => statusById.get(dep) === "complete")) continue;
      statusById.set(id, "blocked-deps");
      changed = true;
    }
  }
  const tasks = evaluated.map(({ task, signal, exitCode }) => ({
    taskId: task.taskId,
    title: task.title,
    signal,
    status: statusById.get(task.taskId),
    exitCode,
  }));
  const count = (s) => tasks.filter((task) => task.status === s).length;
  return {
    planId: plan.planId,
    planDigest: plan.digest ?? null,
    sampledAt,
    total: tasks.length,
    complete: count("complete"),
    partial: count("partial"),
    blockedDeps: count("blocked-deps"),
    pending: count("pending"),
    tasks,
  };
}

export function defaultRunSignal(timeoutMs = 120_000) {
  return (command) => {
    let parsed;
    try {
      parsed = splitCommand(command);
    } catch (error) {
      return { ok: false, code: null, error: String(error.message) };
    }
    const result = spawnSync(parsed.file, parsed.args, {
      cwd: ROOT,
      env: { ...process.env, ...parsed.env },
      encoding: "utf8",
      timeout: timeoutMs,
    });
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
    const skipped = /^# skipped [1-9]/m.test(output);
    return { ok: result.status === 0, code: result.status, skipped };
  };
}

async function main(argv) {
  const planPath = argv[argv.indexOf("--plan") + 1];
  const out = argv[argv.indexOf("--out") + 1];
  if (!argv.includes("--plan") || !argv.includes("--out") || !planPath || !out) {
    process.stderr.write(
      "usage: node scripts/completion/reconcile.mjs --plan <path> --out <path>\n",
    );
    process.exit(2);
  }
  const plan = JSON.parse(readFileSync(resolve(ROOT, planPath), "utf8"));
  const ledger = reconcilePlan({ plan, runSignal: defaultRunSignal() });
  writeFileSync(resolve(ROOT, out), `${JSON.stringify(ledger, null, 2)}\n`);
  process.stdout.write(
    `ledger: ${ledger.complete} complete, ${ledger.partial} partial, ${ledger.blockedDeps} blocked-deps, ${ledger.pending} pending -> ${out}\n`,
  );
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

if (isMain()) void main(process.argv);

"use strict";

// T005: pure completion-evidence predicate over a single csm-plan record. It
// inspects one plan artifact and never reads build-state, so a "completed"
// task or a "complete" plan cannot be asserted without the durable evidence
// (per-task executionReceipt, advanced control cursor, completionReview) that
// the taxonomy requires.

import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// A receipt is real evidence only when it is an object carrying the command
// that ran and the exit code it produced; digest/recordedAt are optional.
function isExecutionReceipt(value) {
  return isObject(value) && typeof value.command === "string" && typeof value.exitCode === "number";
}

const squash = (text) => text.replace(/\s+/g, " ").trim();

// When the acceptance signal names commands in backticks, the receipt must be
// for one of them (or quote the whole signal). A prose-only signal names no
// command to compare against.
function matchesSignal(command, signal) {
  if (typeof signal !== "string") return true;
  const named = [...signal.matchAll(/`([^`]+)`/g)].map((match) => squash(match[1]));
  return named.length === 0 || [...named, squash(signal)].includes(squash(command));
}

// The cursor is unadvanced when no cycle has run or no checkpoint was recorded.
function cursorUnadvanced(control) {
  return control.cycle === 0 || !control.lastCheckpoint || control.lastCheckpoint === "none";
}

export function evaluateCompletionEvidence(plan) {
  const source = isObject(plan) ? plan : {};
  const control = isObject(source.control) ? source.control : {};
  const tasks = Array.isArray(source.tasks) ? source.tasks : [];
  const violations = [];
  const seen = new Set();

  const push = (code, detail, taskId, taskKey) => {
    const key = `${code}\u0000${taskKey ?? ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    violations.push(taskId === undefined ? { code, detail } : { code, taskId, detail });
  };

  tasks.forEach((task, index) => {
    if (!isObject(task) || task.status !== "completed") return;
    const receipt = task.executionReceipt;
    const name = task.taskId ?? "(unknown)";
    const reject = (code, detail) => push(code, detail, task.taskId, task.taskId ?? index);
    if (!isExecutionReceipt(receipt)) {
      reject(
        "completed-task-missing-receipt",
        `completed task ${name} has no valid executionReceipt`,
      );
    } else if (receipt.exitCode !== 0) {
      reject(
        "completed-task-failed-receipt",
        `completed task ${name} has a receipt with exitCode ${receipt.exitCode}`,
      );
    } else if (!matchesSignal(receipt.command, task.acceptanceSignal)) {
      reject(
        "completed-task-receipt-command-mismatch",
        `completed task ${name} has a receipt for a command its acceptanceSignal does not name`,
      );
    }
  });

  const open = tasks.filter((task) => !isObject(task) || task.status !== "completed");
  if (source.status === "complete" && open.length > 0) {
    push(
      "complete-with-open-tasks",
      `plan is complete but task(s) ${open.map((task) => task?.taskId ?? "(unknown)").join(", ")} are not completed`,
    );
  }

  if (source.status === "complete" && cursorUnadvanced(control)) {
    push(
      "complete-with-unadvanced-cursor",
      'plan is complete but control.cycle is 0 or control.lastCheckpoint is falsy/"none"',
    );
  }

  if (source.status === "complete" && source.completionReview == null) {
    push("complete-with-null-completion-review", "plan is complete but completionReview is null");
  }

  const allCompleted =
    tasks.length > 0 && tasks.every((task) => isObject(task) && task.status === "completed");
  if (allCompleted && cursorUnadvanced(control)) {
    push(
      "bulk-completion",
      'every task is completed while control.cycle is 0 or control.lastCheckpoint is falsy/"none"',
    );
  }

  return { ok: violations.length === 0, violations };
}

export function runCompletionEvidenceCli({ argv = process.argv.slice(2) } = {}) {
  const index = argv.indexOf("--record");
  const recordPath = index >= 0 ? argv[index + 1] : undefined;
  if (!recordPath) throw new TypeError("usage: completion-evidence --record <plan.json>");
  const plan = JSON.parse(readFileSync(recordPath, "utf8"));
  return evaluateCompletionEvidence(plan);
}

function isDirectInvocation() {
  return Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;
}

if (isDirectInvocation()) {
  try {
    const result = runCompletionEvidenceCli({});
    process.stdout.write(`${JSON.stringify(result)}\n`);
    process.exit(result.ok ? 0 : 2);
  } catch (error) {
    process.stderr.write(`${error?.message ?? error}\n`);
    process.exit(1);
  }
}

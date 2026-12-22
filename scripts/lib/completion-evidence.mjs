"use strict";

// T005: pure completion-evidence predicate over a single csm-plan record. It
// inspects one plan artifact and never reads build-state, so a "completed"
// task or a "complete" plan cannot be asserted without the durable evidence
// (per-task executionReceipt, advanced control cursor, completionReview) that
// the taxonomy requires.

import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// A receipt is real evidence only when it is an object carrying the command
// that ran and the exit code it produced; digest/recordedAt are optional.
function isExecutionReceipt(value) {
  return isObject(value) && typeof value.command === "string" && typeof value.exitCode === "number";
}

const squash = (text) => text.replace(/\s+/g, " ").trim();

const PROGRAMS = new Set(
  "bash bun cargo cd deno docker eslint git go gradle grep jest make mvn node npm npx pnpm pytest python python3 rg ruff sh test tox tsc vitest yarn".split(
    " ",
  ),
);

// What a signal says right before or after a command, as opposed to a file name
// or a piece of output.
const RUN_BEFORE = /(?:^|\b)(?:run|runs|running) $/i;
const RUN_AFTER = /^ (?:exits?|exited|passes|succeeds|runs|is (?:green|clean))\b/;

const FILE_NAME = /^[\w./-]+\.(?:json|jsonl|md|txt|ya?ml|toml|log|csv|html|xml|lock|png)$/i;

// Backticks also quote file names, identifiers, code and output. A fragment is
// "command" (a known program or a script), "other" (certainly not a command),
// or "unknown" (it could be either, such as a bare program name).
function classify(fragment, before = "", after = "") {
  const words = fragment.split(" ").filter((word) => !/^(?:!|[A-Za-z_]\w*=.*)$/.test(word));
  const [program = "", ...rest] = words;
  if (PROGRAMS.has(program) || /^(?:\.\/|(?:scripts|bin)\/)|\.(?:sh|bash)$/.test(program))
    return "command";
  if (FILE_NAME.test(fragment) || /^[\w-]+\.\w+$/.test(fragment)) return "other";
  if (!/^[\w./-]+$/.test(program) || /^(?:exit|return|returns|true|false|null|\d+)$/.test(program))
    return "other";
  if (/^[=<>!+*|&]/.test(rest[0] ?? "")) return "other";
  if (rest.some((word) => /^--?[A-Za-z]/.test(word))) return "command";
  return RUN_BEFORE.test(before) || RUN_AFTER.test(after) ? "command" : "unknown";
}

// A command written without backticks counts only when the signal names it
// whole: not as the prefix of a longer command, and a single word only where it
// opens the signal or follows "run".
function namesUnquoted(signal, command) {
  if (classify(command) !== "command") return false;
  const prose = squash(signal.replace(/`[^`]*`/g, " ` "));
  const escaped = command.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const start = command.includes(" ") ? "(?<![^\\s(])" : "(?<=^|\\b[Rr]un(?:ning)? )";
  const end =
    "(?=$|[,;:)]|\\.(?:\\s|$)| (?:passes|exits|succeeds|runs|returns|prints|reports|writes|shows|is|must|should|and|then)\\b)";
  return new RegExp(`${start}${escaped}${end}`).test(prose);
}

// When the acceptance signal quotes anything in backticks, the receipt must be
// for a command it names (or quote the whole signal). Quoted commands come
// first. Without one, an unquoted command or a fragment that could be a command
// counts. A prose-only signal names nothing to compare against.
function matchesSignal(command, signal) {
  if (typeof signal !== "string") return true;
  const quoted = [...signal.matchAll(/`([^`]+)`/g)];
  if (quoted.length === 0) return true;
  const ran = squash(command);
  if (ran === squash(signal)) return true;
  const named = quoted.map((match) => {
    const text = squash(match[1]);
    const before = signal.slice(0, match.index).replace(/\s+/g, " ");
    const after = signal.slice(match.index + match[0].length).replace(/\s+/g, " ");
    return { text, kind: classify(text, before, after) };
  });
  const commands = named.filter(({ kind }) => kind === "command");
  if (commands.length > 0) return commands.some(({ text }) => text === ran);
  return (
    named.some(({ text, kind }) => kind === "unknown" && text === ran) || namesUnquoted(signal, ran)
  );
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

if (isMain()) {
  try {
    const result = runCompletionEvidenceCli({});
    process.stdout.write(`${JSON.stringify(result)}\n`);
    process.exit(result.ok ? 0 : 2);
  } catch (error) {
    process.stderr.write(`${error?.message ?? error}\n`);
    process.exit(1);
  }
}

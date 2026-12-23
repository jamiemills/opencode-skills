import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { digest } from "../../../lib/schema-runtime/index.mjs";

// Per-cycle completion enforcement is two layers, both inside the loop:
//
//   1. an independent evaluator subagent owns the continue|complete|blocked
//      verdict and journals it as a binding receipt (EVALUATOR_CONTRACT);
//   2. this deterministic guard owns the mechanical veto — it exits non-zero
//      while any work remains, so completion never depends on model obedience.
//
// The guard is intentionally status-only: it answers "is outstanding work left
// in the durable record?", never "is the evidence good?" (that stays with the
// evaluator and the existing gates). It is run in-loop, never in CI or a
// Makefile, and it fails closed: unreadable or malformed records are treated as
// not-done, never as done.
export const TERMINAL_TASK_STATUSES = Object.freeze([
  "complete",
  "completed",
  "done",
  "closed",
  "superseded",
  "abandoned",
  "skipped",
  "verified",
]);
const TERMINAL = new Set(TERMINAL_TASK_STATUSES);

export const EVALUATOR_VERDICTS = Object.freeze(["continue", "complete", "blocked"]);
export const EVALUATOR_RECEIPT_SCHEMA = "csm-evaluator-receipt/1";
export const EVALUATOR_RECEIPT_KIND = "evaluator-verdict";
const RECEIPT_KIND_PREFIX = `${EVALUATOR_RECEIPT_KIND}/`;

const normalize = (value) =>
  String(value === undefined || value === null ? "" : value).toLowerCase();

// "Ready"/"in_progress" describe a live loop, not leftover work; terminal
// statuses are done. Every other lifecycle value (blocked, failed, pending,
// ...) counts as outstanding. The lifecycle is read from completion first, then
// control, then the record — csm-plan carries control.status, csm-build-state
// carries completion.status and keeps its own in-flight top-level status.
const IN_FLIGHT_STATUSES = new Set(["", "ready", "in_progress", "in-progress"]);
function lifecycleStatus(record) {
  const completion =
    record?.completion && typeof record.completion === "object" ? record.completion.status : "";
  if (completion) return completion;
  const control =
    record?.control && typeof record.control === "object" ? record.control.status : "";
  if (control) return control;
  const top = record?.status;
  const normalized = normalize(top);
  return IN_FLIGHT_STATUSES.has(normalized) ? "" : top;
}

const taskId = (task) => (task && (task.taskId || task.id)) || "?";

// A record with no recognizable work shape (no tasks array, no activeTasks set,
// no lifecycle status) is not evidence of completion. The guard fails closed on
// it and reports work remaining rather than vacuously declaring done.
function hasRecognizableWorkShape(record) {
  if (!record || typeof record !== "object" || Array.isArray(record)) return false;
  if (Array.isArray(record.tasks)) return true;
  if (Array.isArray(record.control?.activeTasks)) return true;
  if (
    record.control &&
    typeof record.control === "object" &&
    normalize(record.control.status) !== ""
  )
    return true;
  if (
    record.completion &&
    typeof record.completion === "object" &&
    normalize(record.completion.status) !== ""
  )
    return true;
  if (normalize(record.status) !== "") return true;
  return false;
}

// Pending work in either record shape: csm-plan/* and csm-build-state/* both
// expose tasks[] (the build loop also passes the source plan's tasks in), and
// csm-build-state always exposes control.activeTasks.
export function openTasks(record, tasks = []) {
  const recordTasks = Array.isArray(record?.tasks) ? record.tasks : [];
  const planTasks = Array.isArray(tasks) ? tasks : [];
  return [...recordTasks, ...planTasks].filter((task) => !TERMINAL.has(normalize(task?.status)));
}

export function evaluateLoopGuard(record, { tasks = [] } = {}) {
  const remaining = [];
  if (!hasRecognizableWorkShape(record)) remaining.push("record:unrecognized");
  const open = openTasks(record, tasks);
  if (open.length > 0) remaining.push(`tasks:${open.map(taskId).join(",")}`);
  const active = Array.isArray(record?.control?.activeTasks) ? record.control.activeTasks : [];
  if (active.length > 0) remaining.push(`activeTasks:${active.join(",")}`);
  const state = normalize(lifecycleStatus(record));
  if (state !== "" && !TERMINAL.has(state)) remaining.push(`lifecycle:${state}`);
  return Object.freeze({
    status: remaining.length > 0 ? "continue" : "complete",
    remaining: Object.freeze(remaining),
    exitCode: remaining.length > 0 ? 2 : 0,
  });
}

export function assertLoopGuard(record, options = {}) {
  const result = evaluateLoopGuard(record, options);
  if (result.exitCode !== 0)
    throw Object.assign(new Error(`loop-guard: work remains (${result.remaining.join(", ")})`), {
      code: "loop-guard",
      remaining: result.remaining,
    });
  return result;
}

// A durable, content-bound evaluator receipt. Its digest is the schema-runtime
// digest, so the descriptor can be journaled in a build state's artifacts[] and
// revalidated by validateBuildState without a second digest implementation.
export function createEvaluatorReceipt({
  verdict,
  evidence,
  runId,
  cycle = 0,
  evaluatorId = "independent-evaluator",
  inputDigests = [],
} = {}) {
  if (!EVALUATOR_VERDICTS.includes(verdict))
    throw Object.assign(
      new TypeError(`evaluator verdict must be one of ${EVALUATOR_VERDICTS.join("|")}`),
      { code: "invalid-verdict" },
    );
  if (typeof evidence !== "string" || !evidence.trim())
    throw Object.assign(new TypeError("evaluator verdict requires evidence"), {
      code: "missing-evidence",
    });
  const body = {
    schema: EVALUATOR_RECEIPT_SCHEMA,
    runId,
    cycle,
    evaluatorId,
    verdict,
    evidence,
    inputDigests: Array.isArray(inputDigests) ? [...inputDigests] : [],
  };
  return Object.freeze({ ...body, receiptDigest: digest(body) });
}

const refusal = (code, message) => Object.assign(new Error(message), { code });

// A raw receipt is trusted only when its digest still matches its body and it
// was issued for this run. It is never relabelled to another run.
function assertReceiptForRun(receipt, runId) {
  const { receiptDigest, ...body } = receipt ?? {};
  if (
    body.schema !== EVALUATOR_RECEIPT_SCHEMA ||
    !EVALUATOR_VERDICTS.includes(body.verdict) ||
    typeof body.evidence !== "string" ||
    !body.evidence.trim() ||
    !Number.isInteger(body.cycle) ||
    body.cycle < 0 ||
    receiptDigest !== digest(body)
  )
    throw refusal("invalid-evaluator-receipt", "evaluator receipt is invalid or was modified");
  if (typeof runId !== "string" || body.runId !== runId)
    throw refusal(
      "evaluator-receipt-run-mismatch",
      `evaluator receipt was issued for run ${body.runId ?? "(none)"}, not ${runId ?? "(none)"}`,
    );
}

// The cycle the build is on: the declared Control.cycle, or the number of SELECT
// events in the journal (less one) when that is higher.
export function buildCycle(record) {
  const declared = Number.isInteger(record?.control?.cycle) ? record.control.cycle : 0;
  const selected = (record?.journal ?? []).filter((event) => event?.to === "SELECT").length;
  return Math.max(declared, selected - 1, 0);
}

// The descriptor schema is closed, so the receipt cycle (`-c<n>`) and the journal
// position at recording time (`-j<n>`) travel in the digest-covered artifactId.
const DESCRIPTOR_STAMP = /-c(\d+)(?:-j(\d+))?$/;
// Events that may follow a journaled verdict without making it stale.
const AFTER_VERDICT = new Set(["CHECKPOINT", "COMPLETE"]);

// A journaled verdict is pinned to its journal position. Without one only the
// cycle number can date it, so that must be exactly the cycle the build is on.
function assertFreshVerdict(descriptor, record, { journaled }) {
  const stamp = DESCRIPTOR_STAMP.exec(descriptor.artifactId);
  const position = stamp?.[2];
  const stale =
    !stamp ||
    Number(stamp[1]) < buildCycle(record) ||
    (position === undefined && Number(stamp[1]) > buildCycle(record)) ||
    (journaled && position === undefined) ||
    (position !== undefined &&
      (record?.journal ?? [])
        .slice(Number(position))
        .some((event) => !AFTER_VERDICT.has(event.to)));
  if (stale)
    throw refusal(
      "stale-evaluator-receipt",
      `completion refused: the evaluator verdict is not for the current work; record a new verdict for cycle ${buildCycle(record)}`,
    );
}

export function evaluatorReceiptDescriptor(
  receipt,
  { runId = receipt?.runId, path = ".agents/build/evaluator-verdict.json" } = {},
) {
  // Only an intact receipt becomes a descriptor, and only for its own run.
  assertReceiptForRun(receipt, runId);
  const body = {
    schema: "csm-build-artifact/1",
    artifactId: `art-eval-${receipt.receiptDigest.slice(-12)}-c${receipt.cycle}`,
    kind: `${RECEIPT_KIND_PREFIX}${receipt.verdict}`,
    runId,
    owner: "csm-build",
    digest: receipt.receiptDigest,
    path,
    contentType: "application/json",
    lifecycleStatus: "completed",
    sourceArtifactIds: [...(receipt.inputDigests ?? [])],
    rollbackArtifactId: null,
  };
  return { ...body, descriptorDigest: digest(body) };
}

export function isEvaluatorReceipt(descriptor) {
  if (
    !descriptor ||
    descriptor.schema !== "csm-build-artifact/1" ||
    typeof descriptor.kind !== "string" ||
    !descriptor.kind.startsWith(RECEIPT_KIND_PREFIX) ||
    typeof descriptor.descriptorDigest !== "string"
  )
    return false;
  const body = Object.fromEntries(
    Object.entries(descriptor).filter(([key]) => key !== "descriptorDigest"),
  );
  return descriptor.descriptorDigest === digest(body);
}

export function evaluatorVerdictOf(descriptor) {
  if (typeof descriptor?.kind !== "string" || !descriptor.kind.startsWith(RECEIPT_KIND_PREFIX))
    return null;
  const verdict = descriptor.kind.slice(RECEIPT_KIND_PREFIX.length);
  return EVALUATOR_VERDICTS.includes(verdict) ? verdict : null;
}

export function findEvaluatorVerdict(record) {
  const evidence = record?.completion?.evidence ?? [];
  const candidates = [...(Array.isArray(record?.artifacts) ? record.artifacts : []), ...evidence];
  return candidates.filter((descriptor) => isEvaluatorReceipt(descriptor)).at(-1) ?? null;
}

// Journal the evaluator's binding verdict into the durable build state. The
// caller keeps the original value; a clone is returned.
export function recordEvaluatorReceipt(value, receipt, options = {}) {
  let descriptor = receipt;
  if (isEvaluatorReceipt(receipt)) {
    if (receipt.runId !== value?.runId)
      throw refusal(
        "evaluator-receipt-run-mismatch",
        `evaluator receipt belongs to run ${receipt.runId}, not ${value?.runId}`,
      );
  } else {
    assertReceiptForRun(receipt, value?.runId);
    const built = evaluatorReceiptDescriptor(receipt, { ...options, runId: value.runId });
    const body = Object.fromEntries(
      Object.entries(built).filter(([key]) => key !== "descriptorDigest"),
    );
    body.artifactId = `${body.artifactId}-j${value?.journal?.length ?? 0}`;
    descriptor = { ...body, descriptorDigest: digest(body) };
  }
  const next = structuredClone(value);
  next.artifacts = [...(next.artifacts ?? []), descriptor];
  return next;
}

// The completion gate the loop must pass before writing COMPLETE:
//   - deterministic: no open tasks, no active tasks, terminal lifecycle;
//   - binding: when required, a journaled `complete` evaluator verdict.
export function assertCompletionGate({
  record,
  tasks = [],
  evaluatorReceipt = null,
  requireEvaluator = false,
} = {}) {
  const guard = assertLoopGuard(record, { tasks });
  if (!requireEvaluator) return { verdict: null, descriptor: null };
  let descriptor;
  if (!evaluatorReceipt) descriptor = findEvaluatorVerdict(record);
  else if (isEvaluatorReceipt(evaluatorReceipt)) descriptor = evaluatorReceipt;
  else {
    assertReceiptForRun(evaluatorReceipt, record?.runId);
    descriptor = evaluatorReceiptDescriptor(evaluatorReceipt);
  }
  if (!descriptor)
    throw Object.assign(
      new Error("completion refused: a binding evaluator verdict receipt is required"),
      { code: "evaluator-verdict-required" },
    );
  if (!isEvaluatorReceipt(descriptor))
    throw Object.assign(new Error("completion refused: evaluator receipt is invalid"), {
      code: "invalid-evaluator-receipt",
    });
  if (descriptor.runId !== record?.runId)
    throw refusal(
      "evaluator-receipt-run-mismatch",
      `completion refused: evaluator verdict belongs to run ${descriptor.runId}`,
    );
  const verdict = evaluatorVerdictOf(descriptor);
  if (verdict !== "complete")
    throw Object.assign(
      new Error(`completion refused: evaluator verdict is ${verdict ?? "unknown"}`),
      { code: "evaluator-verdict-required", verdict },
    );
  assertFreshVerdict(descriptor, record, { journaled: !evaluatorReceipt });
  return { verdict, descriptor, guard };
}

const argValue = (argv, name) => {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
};

// T006: best-effort in-loop tracing. The shared trace log lives under scripts/,
// which is not part of the packed skill payload, so the specifier is assembled
// at runtime and imported under a guard. A missing writer or a failed write is
// swallowed: tracing is advisory and must never change the guard verdict or the
// process exit code.
const TRACE_LOG_SPECIFIER = ["..", "..", "scripts", "lib", "trace-log.mjs"].join("/");
let traceWriterPromise;

function loadTraceWriter() {
  if (traceWriterPromise === undefined)
    traceWriterPromise = import(TRACE_LOG_SPECIFIER).catch(() => null);
  return traceWriterPromise;
}

function traceRunId(record) {
  if (typeof record?.runId === "string" && record.runId.length > 0) return record.runId;
  if (typeof process.env.CSM_RUN_ID === "string" && process.env.CSM_RUN_ID.length > 0)
    return process.env.CSM_RUN_ID;
  return `run-csm-build-${Date.now().toString(36)}-${process.pid.toString(36)}`;
}

async function emitTrace(kind, entry) {
  try {
    const writer = await loadTraceWriter();
    if (!writer) return;
    const write = kind === "decision" ? writer.recordDecision : writer.appendTrace;
    if (typeof write === "function") await write(entry);
  } catch {
    // tracing is best-effort; never affect the guard verdict or exit code
  }
}

async function traceGuardEvaluation(record, target, result) {
  const justification =
    result.remaining.length > 0
      ? `outstanding work: ${result.remaining.join(", ")}`
      : "no outstanding work";
  const base = {
    runId: traceRunId(record),
    actor: "csm-build",
    target,
    justification,
    outcome: result.status,
  };
  await emitTrace("action", { ...base, action: "loop-guard" });
  await emitTrace("decision", { ...base, action: "loop-guard-decision" });
}

async function readRecord(path, label) {
  const raw = await readFile(path, "utf8");
  const value = JSON.parse(raw);
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new TypeError(`${label} must be a JSON object`);
  return value;
}

const realPathOrNull = (path) => {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
};

// Is `plan` the source plan of this build? The record names it by path
// (inputs[name=plan].path, or a path in provenance.sourcePlan), by artifactId,
// or shares its runId. Relative paths are read from the repository that holds
// the record. Source digests are not compared: a plan is edited as it runs.
function isOwnPlan(record, plan, { planPath, recordPath }) {
  const sourcePlan = record.provenance?.sourcePlan;
  if (typeof plan.artifactId === "string" && plan.artifactId === sourcePlan) return true;
  if (typeof plan.runId === "string" && plan.runId === record.runId) return true;
  const supplied = realPathOrNull(planPath);
  const marker = `${sep}.agents${sep}`;
  const absoluteRecord = resolve(recordPath);
  const markerIndex = absoluteRecord.lastIndexOf(marker);
  const root =
    markerIndex < 0 ? process.cwd() : absoluteRecord.slice(0, markerIndex) || dirname(sep);
  const named = [
    ...(Array.isArray(record.inputs) ? record.inputs : [])
      .filter((input) => input?.name === "plan")
      .map((input) => input.path),
    sourcePlan,
  ];
  return named.some(
    (path) =>
      typeof path === "string" && path !== "" && realPathOrNull(resolve(root, path)) === supplied,
  );
}

export async function runLoopGuardCli(argv = process.argv.slice(2)) {
  const recordPath = argValue(argv, "--record");
  const planPath = argValue(argv, "--plan");
  let record;
  let tasks = [];
  let emptyPlan = false;
  try {
    if (!recordPath) throw new TypeError("--record is required");
    record = await readRecord(recordPath, "record");
    // Every record with any work shape is judged as a build state, whatever its
    // schema says: dropping or changing the schema must not drop the checks. A
    // record with no work shape already fails as unrecognized.
    const isBuildState =
      typeof record.schema === "string" && record.schema.startsWith("csm-build-state/");
    const bound = isBuildState || hasRecognizableWorkShape(record);
    if (bound && !planPath)
      throw new TypeError(
        `--plan is required for ${isBuildState ? "a build-state record" : "a record with work to check"} (source-plan tasks must be checked)`,
      );
    if (planPath) {
      const plan = await readRecord(planPath, "plan");
      if (bound) {
        if (!Array.isArray(plan.tasks)) throw new TypeError("--plan has no tasks array");
        if (!isOwnPlan(record, plan, { planPath, recordPath }))
          throw new TypeError("--plan is not the source plan of this build-state record");
        // As in the plan guard, a plan without a task has proved nothing.
        emptyPlan = plan.tasks.length === 0;
      }
      tasks = Array.isArray(plan.tasks) ? plan.tasks : [];
    }
  } catch (error) {
    // Fail closed: an unreadable or malformed record is not-done.
    console.error(`loop-guard: unreadable record (${error.message})`);
    await emitTrace("action", {
      runId: traceRunId(null),
      actor: "csm-build",
      action: "loop-guard",
      target: recordPath ?? "record",
      justification: `unreadable record: ${error.message}`,
      outcome: "blocked",
    });
    return 2;
  }
  const evaluated = evaluateLoopGuard(record, { tasks });
  const result = emptyPlan
    ? { status: "continue", remaining: [...evaluated.remaining, "plan:no-tasks"], exitCode: 2 }
    : evaluated;
  await traceGuardEvaluation(record, recordPath ?? "record", result);
  if (result.exitCode !== 0) {
    console.error(`loop-guard: work remains (${result.remaining.join(", ")})`);
    return 2;
  }
  return 0;
}

// Compare real paths: Node resolves symlinks for import.meta.url but not for
// argv[1], and a mismatch here would silently exit 0 without running the guard.
function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}
if (isMainModule()) process.exit(await runLoopGuardCli());

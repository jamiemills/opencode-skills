import { mkdir } from "node:fs/promises";
import { dirname, extname, isAbsolute, resolve, sep } from "node:path";
import { createHash } from "node:crypto";
import { createSchemaValidator, canonicalize, digest } from "../../../lib/schema-runtime/index.mjs";
import {
  assertNoSymlinkComponents,
  atomicWrite,
  readDurableJson,
} from "../../../lib/durable-json/index.mjs";
import schema from "../schemas/csm-plan.schema.json" with { type: "json" };
import schemaV2 from "../schemas/csm-plan.v2.schema.json" with { type: "json" };

export const PLAN_SCHEMA = "csm-plan/1";
export const PLAN_SCHEMA_V2 = "csm-plan/2";
// Dual-revision reader contract: /1 stays byte-frozen and /2 is additive, so
// every consumer accepts both emitted ids (the registry knows both revisions).
export const PLAN_SCHEMAS = Object.freeze([PLAN_SCHEMA, PLAN_SCHEMA_V2]);
export const PLAN_PATH_PATTERN = ".agents/plans/<date>-<goal-slug>-csm.json";
const validator = createSchemaValidator({ schemas: [schema, schemaV2] });

// Evaluator contract (P2a doc constant; enforced in-loop by P3/P4). The
// per-cycle evaluator reads only durable state + the goal/acceptance contract,
// emits exactly one binding continue|complete|blocked verdict with evidence,
// and its verdict is journaled as a receipt before the cursor advances.
export const EVALUATOR_CONTRACT = Object.freeze({
  format: "csm-evaluator-contract/1",
  inputs: Object.freeze(["control", "goal", "acceptance"]),
  outputs: Object.freeze(["continue", "complete", "blocked"]),
  evidence: "required with every verdict",
  binding:
    "the verdict binds the loop cursor; a non-passing verdict cannot advance to a terminal state",
  receipt: "journaled",
});
const STATES = new Set([
  "INTAKE",
  "DISCOVER",
  "RESEARCH",
  "DRAFT",
  "CRITIQUE",
  "REMEDIATE",
  "VERIFY",
  "SAVED",
  "STOP",
  "NOT_STARTED",
  "RECOVER",
  "VALIDATE",
  "SELECT",
  "DISPATCH",
  "INTEGRATE",
  "REVIEW",
  "REPAIR",
  "CHECKPOINT",
  "COMPLETE",
  "BLOCKED",
  "PAUSED",
]);

const identity = (value, prefix) =>
  `${prefix}-${createHash("sha256").update(canonicalize(value)).digest("hex").slice(0, 32)}`;

// A terminal plan is immutable whether it closed successfully or was closed as
// superseded by a successor plan.
const TERMINAL_PLAN_STATUSES = new Set(["complete", "superseded"]);
const isTerminalPlanStatus = (status) => TERMINAL_PLAN_STATUSES.has(status);

const APPLICABILITY_SIGNALS = new Map([
  ["boundary_change", ["boundary", "observable_behavior", "seam"]],
  ["public_contract", ["contract", "parity", "observable_behavior"]],
  ["ownership_or_persistence", ["ownership", "invariant", "rollback_recovery"]],
  ["invariant_or_consistency", ["invariant", "observable_behavior"]],
  ["external_side_effect", ["boundary", "observable_behavior", "rollback_recovery"]],
  ["migration_or_rollback", ["parity", "rollback_recovery", "unresolved_risks"]],
  ["cross_boundary_coordination", ["boundary", "ownership", "seam"]],
  ["architecture_or_refactor", ["boundary", "ownership", "seam", "unresolved_risks"]],
  ["security_or_authority", ["boundary", "contract", "unresolved_risks"]],
]);
const APPLICABILITY_OBLIGATIONS = new Set([
  "boundary",
  "ownership",
  "contract",
  "invariant",
  "observable_behavior",
  "seam",
  "parity",
  "rollback_recovery",
  "unresolved_risks",
]);
const APPLICABILITY_MODES = new Set(["risk-first", "explicit-opt-in", "lightweight-bypass"]);
const EVIDENCE_SOURCES = new Set(["brief", "plan", "repository", "ddd"]);
const APPLICABILITY_DECISIONS = new Set(["lightweight", "warranted", "mixed"]);

export const EVALUATOR_RECEIPT_FORMAT = "csm-plan-evaluator-receipt/1";

// Terminal task and lifecycle statuses across record shapes (csm-plan/* and
// csm-build-state/*). `blocked` is deliberately NOT terminal: it is outstanding
// work that must surface to the user, never a silent close.
const TERMINAL_STATUSES = new Set([
  "complete",
  "completed",
  "done",
  "closed",
  "superseded",
  "abandoned",
  "skipped",
  "verified",
]);

export const isTerminalWorkStatus = (status) => TERMINAL_STATUSES.has(status);

const completionError = (code, message, details = {}) =>
  Object.assign(new Error(message), { code, ...details });

// Content binding: a receipt is only trustworthy when its stored
// `receiptDigest` is the digest of its own body. This refuses a fabricated
// `{ verdict: "complete" }` object and any receipt tampered with after signing.
export function verifyEvaluatorReceipt(receipt) {
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) return false;
  if (typeof receipt.receiptDigest !== "string" || receipt.receiptDigest === "") return false;
  const { receiptDigest, ...body } = receipt;
  return receiptDigest === digest(body);
}

// The task list a verdict is about. `spikeCandidate` is left out because closing
// a plan clears it after the receipt has been checked.
function boundTasks(tasks) {
  if (!Array.isArray(tasks)) return tasks ?? [];
  return tasks.map((task) => {
    if (!isRecord(task)) return task;
    const { spikeCandidate: _cleared, ...bound } = task;
    return bound;
  });
}

// The record identity and contract an evaluator verdict is about.
export function evaluatorReceiptInputs(value) {
  return {
    schema: value?.schema ?? null,
    artifactId: value?.artifactId ?? null,
    runId: value?.runId ?? null,
    controlDigest: digest(value?.control ?? {}),
    goalDigest: digest(value?.goal ?? {}),
    acceptanceDigest: digest(value?.acceptanceCriteria ?? []),
    tasksDigest: digest(boundTasks(value?.tasks)),
  };
}

function latestEvaluatorReceipt(value) {
  const journal = value?.journal ?? [];
  for (let index = journal.length - 1; index >= 0; index -= 1) {
    const receipt = journal[index]?.receipt;
    if (receipt?.format === EVALUATOR_RECEIPT_FORMAT) return receipt;
  }
  return null;
}

// A receipt must have been evaluated for this record. The control digest has to
// match the current control, except for a receipt journaled in this record
// during the current cycle: the cursor legitimately moves after journaling.
function receiptDescribes(value, receipt) {
  const expected = evaluatorReceiptInputs(value);
  const actual = receipt.inputs ?? {};
  if (
    ["schema", "artifactId", "runId", "goalDigest", "acceptanceDigest"].some(
      (key) => actual[key] !== expected[key],
    )
  )
    return false;
  // Receipts issued before the task list was bound carry no task digest.
  if (actual.tasksDigest !== undefined && actual.tasksDigest !== expected.tasksDigest) return false;
  if (actual.controlDigest === expected.controlDigest) return true;
  return (value.journal ?? []).some(
    (event) =>
      event.receipt?.receiptDigest === receipt.receiptDigest && event.cycle === value.control.cycle,
  );
}

// The receipt that permits `value` to become complete: the supplied one, else
// the latest journaled one. Throws unless it is intact, about this record and
// `complete`.
export function requirePassingReceipt(value, supplied) {
  const receipt = supplied ?? latestEvaluatorReceipt(value);
  if (!receipt)
    throw completionError(
      "missing-evaluator-receipt",
      "a plan cannot be closed without a passing evaluator receipt; run the per-cycle evaluator first",
    );
  if (
    receipt.format !== EVALUATOR_RECEIPT_FORMAT ||
    typeof receipt.verdict !== "string" ||
    !verifyEvaluatorReceipt(receipt) ||
    !receipt.inputs ||
    typeof receipt.inputs !== "object"
  )
    throw completionError(
      "invalid-evaluator-receipt",
      "evaluator receipt has an invalid shape or content binding",
    );
  if (receipt.verdict !== "complete")
    throw completionError(
      "evaluator-not-passing",
      `evaluator verdict ${receipt.verdict} does not permit closure`,
      { verdict: receipt.verdict },
    );
  if (!receiptDescribes(value, receipt))
    throw completionError(
      "evaluator-receipt-mismatch",
      "evaluator receipt was not evaluated for this plan in its current cycle",
    );
  return receipt;
}

function assertNoOpenPlanWork(value) {
  const tasks = value.tasks ?? [];
  if (tasks.length === 0)
    throw completionError("empty-plan", "a plan with no tasks cannot be completed");
  const openTasks = tasks
    .filter((task) => !isTerminalWorkStatus(String(task.status).toLowerCase()))
    .map((task) => ({ taskId: task.taskId, status: task.status }));
  const activeTasks = value.control.activeTasks ?? [];
  if (openTasks.length || activeTasks.length)
    throw completionError(
      "pending-work",
      `plan work remains (tasks=${openTasks.map((task) => task.taskId).join(",")}, active=${activeTasks.length})`,
      { openTasks, activeTasks },
    );
}

// Dependencies must name other tasks of the same plan and form no cycle;
// otherwise the execution graph can never be scheduled.
function dependencyErrors(tasks) {
  const errors = [];
  const graph = new Map(tasks.map((task) => [task?.taskId, []]));
  for (const [index, task] of tasks.entries()) {
    const dependsOn = task?.dependsOn;
    if (dependsOn === undefined || dependsOn === null) continue;
    if (!Array.isArray(dependsOn)) {
      errors.push(`/tasks/${index}/dependsOn must be an array of task IDs`);
      continue;
    }
    for (const id of dependsOn)
      if (id === task.taskId) errors.push(`/tasks/${index}/dependsOn names the task itself`);
      else if (!graph.has(id))
        errors.push(`/tasks/${index}/dependsOn ${id} does not resolve to a plan task`);
      else graph.get(task.taskId).push(id);
  }
  // Repeatedly drop tasks whose dependencies are all dropped; a rest is cyclic.
  let pending = [...graph.keys()];
  const resolved = new Set();
  for (let before = -1; pending.length !== before;) {
    before = pending.length;
    pending = pending.filter((id) => {
      if (!graph.get(id).every((dependency) => resolved.has(dependency))) return true;
      resolved.add(id);
      return false;
    });
  }
  if (pending.length) errors.push(`/tasks dependsOn contains a cycle: ${pending.join(", ")}`);
  return errors;
}

// Every mutation of a digest-bearing record re-derives the digest, or the
// persisted result would be refused by readPlanArtifact.
function refreshDigest(value) {
  if (value.digest === undefined) return value;
  const { digest: _stale, ...body } = value;
  value.digest = digest(body);
  return value;
}

// Required obligations are derived only from the matched signals; this is the
// single source of truth shared by validation and the closure rules so the two
// cannot drift. Exported additively for the csm-plan closure loop.
export function requiredApplicabilityObligations(applicability) {
  const signals = applicability?.matchedSignals ?? [];
  return [...new Set(signals.flatMap((signal) => APPLICABILITY_SIGNALS.get(signal) ?? []))];
}

// A completed plan must not retain `required`/`missing` obligations: the
// applicability closure record is the durable receipt that every obligation was
// resolved (satisfied or not_applicable) or that a recorded reason justified
// closing them without DDD artifacts.
const APPLICABILITY_CLOSURE_KEYS = new Set(["format", "closedAt", "reason", "spikeCandidates"]);

function applicabilityClosureErrors(record) {
  const closure = record.closure;
  if (closure === undefined) return [];
  const errors = [];
  if (!closure || typeof closure !== "object" || Array.isArray(closure))
    return ["/applicability/closure must be a csm-applicability-closure/1 object"];
  for (const key of Object.keys(closure))
    if (!APPLICABILITY_CLOSURE_KEYS.has(key))
      errors.push(`/applicability/closure unknown key ${key}`);
  if (closure.format !== "csm-applicability-closure/1")
    errors.push("/applicability/closure format is invalid");
  if (typeof closure.closedAt !== "string" || !closure.closedAt.trim())
    errors.push("/applicability/closure closedAt must be a non-empty timestamp");
  if (closure.reason !== null && (typeof closure.reason !== "string" || !closure.reason.trim()))
    errors.push("/applicability/closure reason must be null or a non-empty string");
  if (
    closure.spikeCandidates !== undefined &&
    (!Array.isArray(closure.spikeCandidates) ||
      closure.spikeCandidates.some(
        (entry) =>
          !entry ||
          typeof entry !== "object" ||
          Array.isArray(entry) ||
          typeof entry.taskId !== "string" ||
          typeof entry.candidate !== "string" ||
          !entry.candidate.trim(),
      ))
  )
    errors.push("/applicability/closure spikeCandidates has an invalid shape");
  if (
    closure.reason === null &&
    record.dddArtifacts?.length === 0 &&
    record.decision !== "lightweight"
  )
    errors.push("/applicability/closure requires a reason when dddArtifacts is empty");
  return errors;
}

function applicabilityErrors(value) {
  if (value?.applicability === null || value?.applicability === undefined) return [];
  const record = value.applicability;
  const errors = [];
  const allowed = new Set([
    "format",
    "decision",
    "mode",
    "matchedSignals",
    "evidence",
    "obligations",
    "taskApplicability",
    "dddArtifacts",
    "unresolvedRisks",
    "bypass",
    "reclassificationHistory",
    "closure",
  ]);
  if (!record || typeof record !== "object" || Array.isArray(record))
    return ["/applicability must be a csm-applicability/1 object"];
  if (record.format !== "csm-applicability/1") errors.push("/applicability format is invalid");
  for (const key of Object.keys(record))
    if (!allowed.has(key)) errors.push(`/applicability unknown key ${key}`);
  if (!["lightweight", "warranted", "mixed"].includes(record.decision))
    errors.push("/applicability decision is invalid");
  if (!APPLICABILITY_MODES.has(record.mode)) errors.push("/applicability mode is invalid");
  if (
    !Array.isArray(record.matchedSignals) ||
    record.matchedSignals.some((signal) => !APPLICABILITY_SIGNALS.has(signal))
  )
    errors.push("/applicability matchedSignals must contain canonical signals");
  else if (new Set(record.matchedSignals).size !== record.matchedSignals.length)
    errors.push("/applicability matchedSignals must not contain duplicates");
  if (!Array.isArray(record.evidence)) errors.push("/applicability evidence must be an array");
  else
    for (const [index, item] of record.evidence.entries()) {
      if (
        !item ||
        typeof item !== "object" ||
        Array.isArray(item) ||
        Object.keys(item).some((key) => !["source", "locator", "observation"].includes(key)) ||
        !EVIDENCE_SOURCES.has(item.source) ||
        typeof item.locator !== "string" ||
        !item.locator.trim() ||
        typeof item.observation !== "string" ||
        !item.observation.trim()
      )
        errors.push(`/applicability/evidence/${index} is malformed`);
    }
  if (!Array.isArray(record.obligations))
    errors.push("/applicability obligations must be an array");
  if (!record.taskApplicability || typeof record.taskApplicability !== "object")
    errors.push("/applicability taskApplicability is required");
  const obligations = new Map();
  for (const [index, item] of (record.obligations ?? []).entries()) {
    if (
      !item ||
      typeof item !== "object" ||
      Array.isArray(item) ||
      Object.keys(item).some((key) => !["id", "status"].includes(key)) ||
      !APPLICABILITY_OBLIGATIONS.has(item.id) ||
      !["required", "satisfied", "missing", "not_applicable", "unverified"].includes(item.status)
    ) {
      errors.push(`/applicability/obligations/${index} is malformed`);
    } else if (obligations.has(item.id))
      errors.push(`/applicability/obligations/${index} is duplicated`);
    else obligations.set(item.id, item.status);
  }
  const taskApplicability = record.taskApplicability;
  if (
    taskApplicability &&
    (Array.isArray(taskApplicability) ||
      Object.keys(taskApplicability).some((key) => !["warranted", "lightweight"].includes(key)) ||
      !Array.isArray(taskApplicability.warranted) ||
      !Array.isArray(taskApplicability.lightweight))
  )
    errors.push(
      "/applicability taskApplicability must contain only warranted and lightweight arrays",
    );
  else if (taskApplicability) {
    const taskIds = [...taskApplicability.warranted, ...taskApplicability.lightweight];
    if (taskIds.some((task) => typeof task !== "string" || !/^T\d{3}$/.test(task)))
      errors.push("/applicability task slices contain malformed task IDs");
    if (new Set(taskIds).size !== taskIds.length)
      errors.push("/applicability task slices must not duplicate or overlap task IDs");
  }
  if (
    !Array.isArray(record.dddArtifacts) ||
    record.dddArtifacts.some(
      (item) =>
        !item ||
        typeof item !== "object" ||
        Array.isArray(item) ||
        Object.keys(item).some(
          (key) => !["report", "graph", "runId", "reportRunId", "graphRunId"].includes(key),
        ) ||
        ["report", "graph", "runId", "reportRunId", "graphRunId"].some(
          (key) =>
            typeof item[key] !== "string" ||
            !item[key].trim() ||
            isAbsolute(item[key]) ||
            /^[A-Za-z]:[\\/]/.test(item[key]) ||
            item[key]
              .replaceAll("\\", "/")
              .split("/")
              .some((part) => part === ".." || part === ""),
        ) ||
        item.runId !== item.reportRunId ||
        item.runId !== item.graphRunId,
    )
  )
    errors.push(
      "/applicability dddArtifacts must contain matching relative report/graph references",
    );
  if (
    !Array.isArray(record.unresolvedRisks) ||
    record.unresolvedRisks.some((risk) => typeof risk !== "string" || !risk.trim())
  )
    errors.push("/applicability unresolvedRisks must be an array of non-empty strings");
  if (
    !record.bypass ||
    typeof record.bypass !== "object" ||
    Array.isArray(record.bypass) ||
    Object.keys(record.bypass).some((key) => !["requested", "rationale"].includes(key)) ||
    typeof record.bypass.requested !== "boolean" ||
    (record.bypass.rationale !== null &&
      (typeof record.bypass.rationale !== "string" || !record.bypass.rationale.trim()))
  )
    errors.push("/applicability bypass has an invalid shape");
  if (record.bypass?.requested) {
    if (record.matchedSignals?.length)
      errors.push("/applicability bypass cannot hide matched signals");
    if (!record.bypass.rationale?.trim()) errors.push("/applicability bypass requires a rationale");
    if (record.mode !== "lightweight-bypass" || record.decision !== "lightweight")
      errors.push("/applicability bypass must use lightweight-bypass/lightweight");
  } else if (record.bypass?.rationale !== null)
    errors.push("/applicability non-requested bypass must have a null rationale");
  if (record.mode === "explicit-opt-in" && record.decision !== "warranted")
    errors.push("/applicability explicit-opt-in mode must be warranted");
  if (
    record.mode === "lightweight-bypass" &&
    (!record.bypass?.requested || record.decision !== "lightweight")
  )
    errors.push("/applicability lightweight-bypass mode requires a requested lightweight bypass");
  if (
    record.reclassificationHistory !== undefined &&
    (!Array.isArray(record.reclassificationHistory) ||
      record.reclassificationHistory.some(
        (entry) =>
          !entry ||
          typeof entry !== "object" ||
          Array.isArray(entry) ||
          Object.keys(entry).some((key) => !["from", "to", "reason"].includes(key)) ||
          !APPLICABILITY_DECISIONS.has(entry.from) ||
          !APPLICABILITY_DECISIONS.has(entry.to) ||
          typeof entry.reason !== "string" ||
          !entry.reason.trim(),
      ))
  )
    errors.push("/applicability reclassificationHistory has an invalid shape");
  errors.push(...applicabilityClosureErrors(record));
  const required = requiredApplicabilityObligations(record);
  if (["warranted", "mixed"].includes(record.decision)) {
    if (!record.obligations?.length) errors.push("warranted applicability requires obligations");
    for (const id of required)
      if (!obligations.has(id) || obligations.get(id) === "missing")
        errors.push(`/applicability missing required obligation ${id}`);
    const warranted = record.taskApplicability?.warranted;
    const lightweight = record.taskApplicability?.lightweight;
    if (!Array.isArray(warranted) || (record.decision === "warranted" && warranted.length === 0))
      errors.push("warranted applicability requires warranted task slices");
    if (record.decision === "mixed" && (!warranted?.length || !lightweight?.length))
      errors.push("mixed applicability requires both task slices");
    for (const tasks of [warranted, lightweight])
      if (tasks && (!Array.isArray(tasks) || tasks.some((task) => !/^T\d{3}$/.test(task))))
        errors.push("/applicability task slices contain malformed task IDs");
  }
  const planTaskIds = new Set((value.tasks ?? []).map((task) => task.taskId));
  for (const task of [
    ...(record.taskApplicability?.warranted ?? []),
    ...(record.taskApplicability?.lightweight ?? []),
  ])
    if (!planTaskIds.has(task))
      errors.push(`/applicability task slice ${task} does not resolve to a plan task`);
  const hasSignals = record.matchedSignals?.length > 0;
  const hasWarrantedTasks = record.taskApplicability?.warranted?.length > 0;
  const hasLightweightTasks = record.taskApplicability?.lightweight?.length > 0;
  if (record.decision === "mixed" && record.mode !== "risk-first")
    errors.push("/applicability mixed decisions must use risk-first mode");
  if (hasSignals && record.decision === "lightweight")
    errors.push("/applicability matched signals cannot produce a lightweight decision");
  if (hasWarrantedTasks && record.decision === "lightweight")
    errors.push("/applicability warranted tasks cannot produce a lightweight decision");
  if (hasWarrantedTasks && hasLightweightTasks && record.decision !== "mixed")
    errors.push("/applicability mixed task slices require a mixed decision");
  if (
    record.decision === "warranted" &&
    !hasSignals &&
    !hasWarrantedTasks &&
    record.mode !== "explicit-opt-in"
  )
    errors.push("/applicability warranted decisions require a signal, task, or explicit opt-in");
  if (record.mode === "explicit-opt-in" && hasSignals)
    errors.push("/applicability explicit opt-in cannot include matched signals");
  if (record.mode === "lightweight-bypass" && (hasWarrantedTasks || hasSignals))
    errors.push("/applicability lightweight bypass cannot contain warranted scope");
  if (!hasWarrantedTasks && hasLightweightTasks && record.decision === "warranted")
    errors.push("/applicability lightweight-only task scope cannot be warranted");
  return errors;
}

const isRecord = (item) => Boolean(item) && typeof item === "object" && !Array.isArray(item);

function semanticErrors(input) {
  const errors = [];
  let value = input;
  // The checks below read task fields; report a malformed list instead of
  // throwing on it.
  const tasks = input?.tasks;
  if (tasks !== undefined && (!Array.isArray(tasks) || !tasks.every(isRecord))) {
    errors.push("/tasks must be an array of task objects");
    value = { ...input, tasks: Array.isArray(tasks) ? tasks.filter(isRecord) : [] };
  }
  const validTransition = (transition) => {
    if (typeof transition !== "string") return false;
    const candidate = transition.replace(/^On a future explicit csm-build invocation,\s*/, "");
    if (["none (terminal)", "none; closed as superseded"].includes(candidate)) return true;
    const match = candidate.match(/^([A-Z_]+)\s*->\s*([A-Z_]+)$/);
    return Boolean(match && STATES.has(match[1]) && STATES.has(match[2]));
  };
  if (value?.control?.status !== value?.status) errors.push("/control/status must match status");
  errors.push(...applicabilityErrors(value));
  const isV2 = value?.schema === PLAN_SCHEMA_V2 || value?.schemaRevision === 2;
  if (!isV2) {
    for (const key of ["completionContract", "continuationPolicy"])
      if (value?.[key] !== undefined) errors.push(`/${key} is only valid on ${PLAN_SCHEMA_V2}`);
    for (const [index, task] of (value?.tasks ?? []).entries())
      if (task && Object.hasOwn(task, "executionReceipt"))
        errors.push(`/tasks/${index}/executionReceipt is only valid on ${PLAN_SCHEMA_V2}`);
  }
  if (value?.control && !STATES.has(value.control.currentState))
    errors.push("/control/currentState is not a known lifecycle state");
  if (value?.control && !validTransition(value.control.nextTransition))
    errors.push("/control/nextTransition is not a valid lifecycle transition");
  if (value?.control?.currentState === "PAUSED" && value.status !== "paused")
    errors.push("PAUSED plans must have paused status");
  if (value?.control?.currentState === "COMPLETE" && value.status !== "complete")
    errors.push("COMPLETE plans must have complete status");
  if (value?.status === "paused" && value.control?.currentState !== "PAUSED")
    errors.push("paused plans must have a PAUSED cursor");
  if (value?.status === "complete" && value.control?.currentState !== "COMPLETE")
    errors.push("complete plans must have a COMPLETE cursor");
  if (value?.status === "paused" && value.control?.nextTransition !== "PAUSED -> RECOVER")
    errors.push("paused plans must transition through PAUSED -> RECOVER");
  if (value?.status === "superseded") {
    if (!value?.supersession) errors.push("superseded plans require a typed supersession pointer");
    if (value?.control?.currentState !== "STOP")
      errors.push("superseded plans must close on a STOP cursor");
    if (value?.control?.nextTransition !== "none; closed as superseded")
      errors.push("superseded plans must not be resumable or replaced");
  } else if (value?.supersession) {
    errors.push("a supersession pointer is only valid on a superseded plan");
  }
  const finalJournalState = value?.journal?.at(-1)?.nextState;
  if (
    value?.journal?.length &&
    STATES.has(finalJournalState) &&
    finalJournalState !== value.control.currentState
  )
    errors.push("plan cursor must match the final journal state");
  if (value?.status === "complete" && finalJournalState !== "COMPLETE")
    errors.push("complete plans must end with a COMPLETE journal state");
  const ids = new Set();
  for (const [index, task] of (value?.tasks ?? []).entries()) {
    if (ids.has(task.taskId)) errors.push(`/tasks/${index}/taskId collides with an existing task`);
    ids.add(task.taskId);
    if (task.ordinal !== index + 1) errors.push(`/tasks/${index}/ordinal must be ${index + 1}`);
  }
  errors.push(...dependencyErrors(value?.tasks ?? []));
  const sequences = (value?.journal ?? []).map((event) => event.sequence);
  if (sequences.some((sequence, index) => sequence !== index))
    errors.push("/journal sequence must be append-only and contiguous");
  for (const event of value?.journal ?? []) {
    if (!STATES.has(event.nextState) && !["closed", "completion gate"].includes(event.nextState))
      errors.push(`/journal nextState ${event.nextState} is unknown`);
    if (!validTransition(event.transition))
      errors.push(`/journal transition ${event.transition} is invalid`);
  }
  if (
    value?.status === "paused" &&
    (value.control.currentState !== "PAUSED" || value.journal.at(-1)?.nextState !== "PAUSED")
  )
    errors.push("paused plans must end their cursor and journal at PAUSED");
  if (
    value?.status === "complete" &&
    (value?.control?.currentState !== "COMPLETE" ||
      !["none (terminal)", "none; closed as superseded"].includes(value?.control?.nextTransition))
  )
    errors.push("terminal plans cannot be resumed or replaced");
  return errors;
}

// A /2 record whose history starts on or after this instant may not claim
// completion over open or missing tasks; older records stay readable. An
// unreadable first timestamp does not earn the exemption.
const COMPLETE_TASKS_RULE_FROM = Date.parse("2026-10-01T00:00:00Z");

function completionErrors(value) {
  if (value?.schema !== PLAN_SCHEMA_V2 || value.status !== "complete") return [];
  if (Date.parse(value.journal?.[0]?.timestamp) < COMPLETE_TASKS_RULE_FROM) return [];
  const tasks = Array.isArray(value.tasks) ? value.tasks : [];
  if (tasks.length === 0) return ["/tasks a complete plan must have at least one task"];
  return tasks.flatMap((task, index) =>
    isTerminalWorkStatus(String(task?.status).toLowerCase())
      ? []
      : [`/tasks/${index}/status must be terminal on a complete plan`],
  );
}

export function validatePlanArtifact(value) {
  const schemaId = value?.schema === PLAN_SCHEMA_V2 ? PLAN_SCHEMA_V2 : PLAN_SCHEMA;
  const result = validator.validate(schemaId, value);
  const errors = result.errors.map((error) => `${error.instancePath || "/"} ${error.message}`);
  errors.push(...semanticErrors(value));
  errors.push(...completionErrors(value));
  return { valid: errors.length === 0, errors };
}

export function createPlanArtifact(input, { producerVersion = "csm-plan/1" } = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new TypeError("plan input must be an object");
  const producedAt = input.provenance?.producedAt ?? new Date().toISOString();
  const runId = input.runId ?? identity({ planId: input.planId, producedAt }, "run");
  const status = input.status ?? input.control?.status ?? "ready";
  const schemaId =
    input.schema === PLAN_SCHEMA_V2 || input.schemaRevision === 2 ? PLAN_SCHEMA_V2 : PLAN_SCHEMA;
  const schemaRevision = schemaId === PLAN_SCHEMA_V2 ? 2 : 1;
  const control = {
    currentState: "NOT_STARTED",
    cycle: 0,
    commits: "disabled",
    lastCheckpoint: "none",
    lastModelRun: "",
    nextTransition: "On a future explicit csm-build invocation, NOT_STARTED -> RECOVER",
    activeTasks: [],
    blockers: [],
    resume: {
      instruction:
        "re-read control, latest journal, recovery notes, requirements, and working-tree diff",
    },
    ...structuredClone(input.control ?? {}),
    status,
  };
  const payload = {
    schema: schemaId,
    schemaRevision,
    artifactId: input.artifactId ?? identity({ runId, planId: input.planId }, "art"),
    runId,
    planId: input.planId,
    status,
    control,
    goal: structuredClone(input.goal ?? {}),
    acceptanceCriteria: structuredClone(input.acceptanceCriteria ?? []),
    currentStateEvidence: structuredClone(input.currentStateEvidence ?? {}),
    applicability: input.applicability === undefined ? null : structuredClone(input.applicability),
    assumptionsAndDecisions: structuredClone(input.assumptionsAndDecisions ?? []),
    rdRecord: structuredClone(input.rdRecord ?? []),
    discoveredRequirements: structuredClone(input.discoveredRequirements ?? []),
    design: structuredClone(input.design ?? {}),
    executionGraph: structuredClone(input.executionGraph ?? {}),
    tasks: structuredClone(input.tasks ?? []),
    verificationStrategy: structuredClone(input.verificationStrategy ?? {}),
    risksAndRecovery: structuredClone(input.risksAndRecovery ?? {}),
    critiqueResolution: structuredClone(input.critiqueResolution ?? []),
    journal: structuredClone(input.journal ?? []),
    completionReview: input.completionReview ?? null,
    inputs: structuredClone(input.inputs ?? []),
    provenance: {
      producer: "csm-plan",
      producerVersion,
      producedAt,
      sourceDigests: [...(input.provenance?.sourceDigests ?? [])],
    },
    projection: { profile: "csm-plan-human/1", legacyMarkdownStatus: "history-only" },
  };
  if (input.supersession !== undefined) payload.supersession = structuredClone(input.supersession);
  // Additive /2-only contract fields. Like `supersession`, they are carried
  // unconditionally and the frozen /1 schema rejects them, so a /1
  // createPlanArtifact call that supplies them fails closed rather than
  // silently dropping work.
  if (input.completionContract !== undefined)
    payload.completionContract = structuredClone(input.completionContract);
  if (input.continuationPolicy !== undefined)
    payload.continuationPolicy = structuredClone(input.continuationPolicy);
  payload.digest = digest(payload);
  const result = validatePlanArtifact(payload);
  if (!result.valid) throw new TypeError(`invalid plan artifact: ${result.errors.join(", ")}`);
  return payload;
}

export function serializePlanArtifact(value) {
  const result = validatePlanArtifact(value);
  if (!result.valid) throw new TypeError(`invalid plan artifact: ${result.errors.join(", ")}`);
  return `${canonicalize(value)}\n`;
}

export async function writePlanArtifact(path, value) {
  if (extname(path) !== ".json")
    throw Object.assign(new TypeError("plans must be persisted as canonical JSON"), {
      code: "migration-required",
    });
  const absolute = resolve(path);
  const marker = `${sep}.agents${sep}plans${sep}`;
  const markerIndex = absolute.lastIndexOf(marker);
  const root = markerIndex < 0 ? null : absolute.slice(0, markerIndex);
  const filename = absolute.slice(markerIndex + marker.length);
  if (!root || !/^\d{4}-\d{2}-\d{2}-[a-z0-9][a-z0-9-]*-csm\.json$/.test(filename))
    throw Object.assign(new TypeError(`plans must use ${PLAN_PATH_PATTERN}`), {
      code: "non-canonical-path",
    });
  if (value?.provenance?.producer !== "csm-plan")
    throw Object.assign(new TypeError("plan owner must be csm-plan"), {
      code: "ownership-mismatch",
    });
  // Same rule as every durable write: user-controllable symlinks are refused,
  // root-owned system links (macOS /tmp and /var) are not.
  try {
    await assertNoSymlinkComponents(absolute, { allowMissingLeaf: true });
  } catch (error) {
    if (error.code === "symlink") error.code = "symlink-path";
    throw error;
  }
  await mkdir(dirname(absolute), { recursive: true });
  try {
    try {
      const existing = await readDurableJson(absolute);
      if (isTerminalPlanStatus(existing.status))
        throw Object.assign(new Error("terminal plan cannot be replaced"), {
          code: "terminal-replacement",
        });
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "terminal-replacement") throw error;
      if (error.code === "terminal-replacement") throw error;
    }
    // Writes are exclusive-create, so this can only refuse a new record: a /2
    // plan is not born complete with open work or without a passing verdict.
    const bornComplete = value.schema === PLAN_SCHEMA_V2 && value.status === "complete";
    // Ahead of validation, so open work is refused by its own error code. A
    // malformed record is left for validation to report.
    if (
      bornComplete &&
      isRecord(value.control) &&
      Array.isArray(value.tasks) &&
      value.tasks.every(isRecord)
    )
      assertNoOpenPlanWork(value);
    const serialized = serializePlanArtifact(value);
    if (bornComplete) requirePassingReceipt(value);
    await atomicWrite(absolute, serialized, {
      root,
      exclusive: true,
      mode: 0o600,
    });
  } catch (error) {
    if (error.code === "EEXIST") error.code = "collision";
    throw error;
  }
  return { path: absolute, digest: digest(value) };
}

export async function readPlanArtifact(path) {
  if (extname(path) !== ".json")
    throw Object.assign(
      new Error("legacy Markdown plan requires migration-required reconstruction"),
      { code: "migration-required" },
    );
  const value = await readDurableJson(path);
  const result = validatePlanArtifact(value);
  if (!result.valid)
    throw Object.assign(new Error(result.errors.join(", ")), {
      code: "schema-invalid",
      errors: result.errors,
    });
  if (
    value.digest !== undefined &&
    value.digest !==
      digest(Object.fromEntries(Object.entries(value).filter(([key]) => key !== "digest")))
  )
    throw Object.assign(new Error("plan digest does not match content"), {
      code: "digest-mismatch",
    });
  if (value.owner !== undefined && value.owner !== "csm-plan")
    throw Object.assign(new Error("plan owner does not match csm-plan"), {
      code: "ownership-mismatch",
    });
  if (value.path !== undefined && resolve(value.path) !== resolve(path))
    throw Object.assign(new Error("plan path identity does not match artifact path"), {
      code: "identity-mismatch",
    });
  if (value.provenance?.digest !== undefined) {
    const payload = structuredClone(value);
    delete payload.provenance.digest;
    if (value.provenance.digest !== digest(payload))
      throw Object.assign(new Error("plan provenance digest does not match content"), {
        code: "digest-mismatch",
      });
  }
  if (value.provenance?.owner !== undefined && value.provenance.owner !== "csm-plan")
    throw Object.assign(new Error("plan provenance owner does not match csm-plan"), {
      code: "ownership-mismatch",
    });
  if (value.provenance?.path !== undefined && resolve(value.provenance.path) !== resolve(path))
    throw Object.assign(new Error("plan provenance path does not match artifact path"), {
      code: "identity-mismatch",
    });
  return value;
}

export function appendPlanJournal(value, event) {
  const result = validatePlanArtifact(value);
  if (!result.valid) throw new TypeError(`invalid plan artifact: ${result.errors.join(", ")}`);
  if (isTerminalPlanStatus(value.status))
    throw Object.assign(new Error("terminal plan is immutable"), { code: "terminal-immutable" });
  if (
    !event ||
    typeof event !== "object" ||
    Array.isArray(event) ||
    typeof event.timestamp !== "string" ||
    typeof event.transition !== "string" ||
    typeof event.evidence !== "string" ||
    !STATES.has(event.nextState)
  )
    throw Object.assign(new TypeError("journal event has an invalid shape"), {
      code: "invalid-event",
    });
  const transition = event.transition.match(/^([A-Z_]+)\s*->\s*([A-Z_]+)$/);
  if (
    !transition ||
    transition[1] !== value.control.currentState ||
    transition[2] !== event.nextState
  )
    throw Object.assign(new Error("journal transition does not match the lifecycle cursor"), {
      code: "invalid-transition",
    });
  // Completion is gated on the record, not the caller: no open work on either
  // revision, and on /2 also a passing receipt, which is journaled with it.
  let receipt;
  if (event.nextState === "COMPLETE") {
    assertNoOpenPlanWork(value);
    if (value.schema === PLAN_SCHEMA_V2) receipt = requirePassingReceipt(value, event.receipt);
  }
  const next = structuredClone(value);
  next.journal.push({
    ...structuredClone(event),
    ...(receipt ? { receipt: structuredClone(receipt) } : {}),
    sequence: next.journal.length,
  });
  next.control.currentState = event.nextState;
  if (event.nextState === "COMPLETE") {
    next.status = next.control.status = "complete";
    next.control.nextTransition = "none (terminal)";
  } else if (event.nextState === "PAUSED") {
    next.status = next.control.status = "paused";
    next.control.nextTransition = "PAUSED -> RECOVER";
  } else if (value.status === "paused") {
    next.status = next.control.status = "in_progress";
    next.control.nextTransition = event.transition;
  } else {
    next.control.nextTransition = event.transition;
  }
  const final = validatePlanArtifact(next);
  if (!final.valid)
    throw new TypeError(`invalid resulting plan artifact: ${final.errors.join(", ")}`);
  return refreshDigest(next);
}

export function resumePlanArtifact(
  value,
  { timestamp = new Date().toISOString(), evidence = "resume requested" } = {},
) {
  const result = validatePlanArtifact(value);
  if (!result.valid) throw new TypeError(`invalid plan artifact: ${result.errors.join(", ")}`);
  if (isTerminalPlanStatus(value.status))
    throw Object.assign(new Error("terminal plan is immutable"), { code: "terminal-immutable" });
  if (value.status !== "paused" || value.control.currentState !== "PAUSED")
    throw Object.assign(new Error("only a paused plan can resume"), { code: "not-paused" });
  const next = structuredClone(value);
  next.status = "in_progress";
  next.control.status = "in_progress";
  next.control.currentState = "RECOVER";
  next.control.nextTransition = "PAUSED -> RECOVER";
  next.journal.push({
    sequence: next.journal.length,
    timestamp,
    cycle: next.control.cycle,
    transition: "PAUSED -> RECOVER",
    tasks: [...next.control.activeTasks],
    evidence,
    nextState: "RECOVER",
  });
  return refreshDigest(next);
}

export const validatePlan = validatePlanArtifact;
export const createPlan = createPlanArtifact;
export const readPlan = readPlanArtifact;
export const writePlan = writePlanArtifact;
export const resumePlan = resumePlanArtifact;

export { semanticErrors };

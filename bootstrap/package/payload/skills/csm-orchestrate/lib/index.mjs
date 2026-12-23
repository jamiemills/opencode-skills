"use strict";

import { randomUUID } from "node:crypto";

import { createSchemaValidator, digest } from "../../../lib/schema-runtime/index.mjs";
import { compileApproach } from "./phase-compiler.mjs";
import {
  createHostInvocationAdapter,
  validateDurableTerminalRecords,
  validateHandoffRef,
  wasNotDispatched,
  authorizeDispatch,
} from "./invocation.mjs";
import { aggregateGates, reconcileRequirementEvidence } from "./evidence-gates.mjs";
import {
  coordinateFinalReview,
  reviewAcceptance,
  validateInjectedFinalReview,
} from "./adversarial-final-review.mjs";
import { HOST_REVIEW } from "./review-token.mjs";
import {
  autonomyGate,
  claimCursorOwnership,
  classifyResume,
  createParentCursor,
  evaluateRunRemainder,
  selectParallelBatch,
  loadCursor,
  persistCursor,
  persistTerminalReceipt,
  environmentSecrets,
  redactTraceValue,
  retryDecision,
} from "./recovery.mjs";
import { assertSchema } from "./contracts.mjs";
import { redactSecretValues } from "./telemetry.mjs";
import { createLifecycleHookRunner } from "./lifecycle-hooks.mjs";
import { createProgressTracker } from "./progress.mjs";
import {
  approvedHostIsolationOptOut,
  collectEffectiveIsolation,
  declaredIsolation,
  effectiveIsolationFloor,
  HOST_ISOLATION_OPT_OUT_SCOPE,
  isKnownIsolation,
  preflightSkillRoutes,
  isolationRouting,
  TRUSTED_IN_PROCESS,
} from "./skill-executor-preflight.mjs";
import { resolveVerifiedSandboxRuntime } from "./verified-sandbox-runtime.mjs";

import {
  abortFailure,
  childReceipt,
  childRunIdForNode,
  defaultGate,
  dispatchIntentFailure,
  durableReceiptId,
  invocationApproval,
  jsonProjection,
  materialDigest,
  normalizeEvidence,
  progressByReceipt,
  raceDeadline,
  retryChildRunIdForNode,
  slug,
  stepCapFailure,
  terminalReceipt,
  unique,
} from "./run-helpers.mjs";
import {
  externalRefsFor,
  reconcileResult,
  spliceRemediationPhase,
  upstreamRefsFor,
  validateReviewArtifacts,
} from "./run-artifacts.mjs";
import { saveCursor } from "./run-cursor.mjs";

const RUN_ID = /^run-[a-z0-9][a-z0-9-]{1,127}$/;

// Text from errors and workers may quote a credential. It is redacted before it
// is cut, since a cut value no longer matches the shape the redactors go by, and
// the cut drops the start of a redaction marker rather than leave part of one.
const redact = (value) =>
  redactSecretValues(redactTraceValue(String(value), "", environmentSecrets()));

function redactThenCut(value, limit) {
  const text = redact(value);
  return text.length > limit ? text.slice(0, limit).replace(/\[[REDACT]{0,8}$/i, "") : text;
}

// Every node failure reaches the gate, the supersession record and the result
// through this, whichever step wrote its message.
const redactFailure = (failed) =>
  failed?.failure?.message == null
    ? failed
    : { ...failed, failure: { ...failed.failure, message: redact(failed.failure.message) } };

// The receipt schema's own date-time check, so that the receipt records every
// approval time it can hold.
const DATE_TIME_SCHEMA = "urn:csm:orchestrate:date-time";
const dateTimeFormat = createSchemaValidator({
  schemas: [{ $id: DATE_TIME_SCHEMA, type: "string", format: "date-time" }],
});
const isDateTime = (value) => dateTimeFormat.validate(DATE_TIME_SCHEMA, value).valid;

// The run receipt records an approval in a closed shape. A refused approval may
// not fit it: it is then recorded as invalid, or (when a field cannot be written
// at all) as not supplied, so that the refusal still ends in a receipt.
function receiptableApproval(approval) {
  if (!approval) return approval;
  const { approvalId, scope, approvedDigest, approvedAt, expiresAt, status } = approval;
  const writable =
    /^approval-[a-z0-9][a-z0-9-]{1,127}$/.test(approvalId) &&
    Array.isArray(scope) &&
    scope.length > 0 &&
    new Set(scope).size === scope.length &&
    scope.every((item) => typeof item === "string" && item) &&
    /^sha256:[a-f0-9]{64}$/.test(approvedDigest) &&
    isDateTime(approvedAt) &&
    isDateTime(expiresAt) &&
    // The dispatch check also has to read the expiry.
    !Number.isNaN(Date.parse(expiresAt));
  if (!writable) return null;
  return ["pending", "approved", "expired", "consumed", "invalid"].includes(status)
    ? approval
    : { ...approval, status: "invalid" };
}

// RK7: a resolver that holds artifacts only in its own process (it says so with
// `processLocal: true`) knows nothing of them on a later resume. For such a
// resolver, a node whose cursor records that the live run already validated them
// falls back to the durable child response on "missing". Every other resolver's
// "missing" answer stands, so a deleted artifact fails the resume.
function revalidatingResolver(live, result) {
  if (live?.processLocal !== true || typeof live.resolve !== "function") return live;
  const records = new Map();
  for (const item of result?.evidence ?? []) {
    const path = item?.source?.path ?? item?.path;
    if (path) records.set(path, item);
  }
  for (const ref of result?.outputArtifactRefs ?? []) if (ref?.path) records.set(ref.path, ref);
  return {
    async resolve(path, expected = {}) {
      const resolved = await live.resolve(path, expected);
      const record = records.get(path);
      if (resolved?.status !== "missing" || !record) return resolved;
      // The evidence schema forbids extra properties, so add only the schema a
      // live resolver would have echoed back.
      return {
        status: "resolved",
        path,
        owner: expected.expectedOwner ?? record.owner,
        fileDigest: expected.expectedFileDigest ?? record.digest,
        value: record.schema ? record : { ...record, schema: record.source?.schema },
      };
    },
  };
}

// T008 (P6): compile the single evaluator-directed bounded remainder phase from
// the nodes the failed phase never reached. The remainder is a fresh immutable
// phase (new identity, dependencies re-rooted) so the original failed path stays
// closed and resumable; it carries no further remediation budget of its own.
function buildRemainderPhase({ phase, pendingNodes, runId, graphRevision, ordinal }) {
  const unfinished = [...pendingNodes];
  if (!unfinished.length) return null;
  const routeNodes = Object.freeze(
    unfinished.map((node) =>
      Object.freeze({
        ...node,
        dependencies: Object.freeze([]),
      }),
    ),
  );
  const phaseId = `phase-${slug(runId)}-remainder-${ordinal}`;
  const readOnly = routeNodes.every((node) =>
    (node.sideEffects ?? []).every((effect) => effect === "read-only"),
  );
  return Object.freeze({
    ...phase,
    schema: "csm-orchestrate-phase/2",
    phaseId,
    parentPhaseId: phase.phaseId,
    graphRevision,
    insertion: Object.freeze({
      mode: "insert",
      ordinal,
      insertedAfter: phase.phaseId,
    }),
    order: ordinal,
    immutable: true,
    route: routeNodes[0].skill,
    routeNodes,
    handoffEdges: Object.freeze([]),
    dependencies: Object.freeze([]),
    requirementIds: Object.freeze([
      ...new Set(routeNodes.flatMap((node) => node.requirementIds ?? [])),
    ]),
    acceptanceSignals: Object.freeze([...phase.acceptanceSignals]),
    acceptanceSignalIds: Object.freeze([...phase.acceptanceSignalIds]),
    approvalScope: Object.freeze([
      ...new Set(routeNodes.flatMap((node) => node.approvalScope ?? [])),
    ]),
    evidence: Object.freeze(routeNodes.flatMap((node) => node.evidence ?? [])),
    sideEffects: Object.freeze([...new Set(routeNodes.flatMap((node) => node.sideEffects ?? []))]),
    idempotency: Object.freeze({
      key: digest({ runId, phaseId, remainderOf: phase.phaseId }),
      mode: readOnly ? "read-only" : "required",
    }),
    checkpoint: Object.freeze({ phaseId, state: "planned", next: "validate-inputs" }),
    remediationBudget: 0,
    status: "planned",
  });
}

export function createOrchestrator(defaults = {}) {
  return Object.freeze({
    run: (input) => orchestrate({ ...defaults, ...input }),
  });
}

async function runOrchestrationInternal({
  approach,
  runId = approach?.runId,
  host,
  capabilities,
  signals = {},
  approvals,
  now = () => new Date(),
  cursorStore,
  technicalGate,
  functionalGate,
  adversarialReview,
  finalReview,
  remediationFactory,
  maxAttempts = 2,
  timeoutMs = 30_000,
  maxSteps = Infinity,
  maxParallelism = 4,
  dynamicProposal = null,
  dynamicApproved = false,
  dynamicRouteKind = "research",
  reviewTimeoutMs = 300_000,
  maxOutputSize = 2 * 1024 * 1024,
  retryBackoffMs = 1000,
  signal = null,
  telemetryEmitter = null,
  effectiveConfigDigest = null,
  inputArtifactRefs = [],
  artifactResolver,
  childArtifactResolver = artifactResolver,
  schemaRegistry,
  executorRegistry,
  executorBindings = {},
  executorAdapter = null,
  finalReviewExecutor = null,
  verifiedSandboxEnabled = true,
  verifiedSandboxRuntime = null,
  producerExecutorId = null,
  reviewArtifactRoot = null,
  skillProgressRollupDir = null,
  progressPollIntervalMs = 2000,
  onProgress = null,
  lifecycleHooks = null,
  enforceSkillFirstRouting = false,
  hostIsolationOptOut = null,
  executorInput,
  parentPhaseId = null,
  phaseIdOverride = null,
  remainderPolicy = null,
  // T010: optional injected Jev decision adapter for guarded route selection.
  decisionAdapter = null,
} = {}) {
  if (!RUN_ID.test(runId ?? "")) throw new TypeError("canonical parent runId is required");
  if (telemetryEmitter && !effectiveConfigDigest)
    effectiveConfigDigest = digest({ runId, timestamp: Date.now() });
  const emitTelemetry = (event) => {
    if (!telemetryEmitter || typeof telemetryEmitter.emit !== "function") return;
    try {
      telemetryEmitter.emit({
        runId,
        attempt: 0,
        effectiveConfigDigest: effectiveConfigDigest ?? undefined,
        fencingToken: null,
        ...event,
      });
      if (progressTracker) void progressTracker.observeTelemetry().catch(() => undefined);
      return true;
    } catch (error) {
      if (typeof telemetryEmitter.getLossRecords !== "function")
        telemetryLosses.push({
          schema: "csm-orchestrate-telemetry-loss/1",
          eventType: "telemetry_loss",
          runId,
          phaseId: event.phaseId ?? null,
          edgeId: event.edgeId ?? null,
          childRunId: event.childRunId ?? null,
          attempt: event.attempt ?? 0,
          sequence: null,
          code: error?.code ?? "telemetry-write-failed",
          message: error?.message ?? "telemetry event could not be written",
        });
      return false;
    }
  };
  const hooks = lifecycleHooks ? createLifecycleHookRunner(lifecycleHooks) : null;
  // Marks the worker lifecycle events of a node an earlier run already touched,
  // so that they are not dropped as duplicates of that run's events.
  const resumeKey = `resume-${randomUUID()}`;
  // T010: cancellation is emitted at most once per run, whichever abort site
  // observes it first, so operators always get a visible cancellation signal
  // without duplicate events from repeated abort checks.
  let cancellationEmitted = false;
  const emitCancellation = (reason, context = {}) => {
    if (cancellationEmitted) return;
    cancellationEmitted = true;
    emitTelemetry({
      eventType: "cancellation",
      phaseId: context.phaseId ?? null,
      edgeId: context.edgeId ?? null,
      childRunId: context.childRunId ?? null,
      payload: { reason },
    });
    hooks?.run("cancel", { runId, reason, phaseId: context.phaseId ?? null });
  };
  let progressTracker = null;
  const telemetryLosses = [];
  const workerLeases = new Map();
  const emitTerminalReceipt = async (...args) => {
    const receipt = await durableReceiptId(terminalReceipt(...args), cursorStore);
    if (progressTracker) {
      progressByReceipt.set(receipt, progressTracker);
      void progressTracker.associateReceipt(receipt.receiptId, receipt.phaseId).catch((error) => {
        telemetryLosses.push({
          schema: "csm-orchestrate-telemetry-loss/1",
          eventType: "telemetry_loss",
          runId: receipt.runId,
          phaseId: receipt.phaseId,
          edgeId: null,
          childRunId: null,
          attempt: 0,
          sequence: null,
          code: "receipt-association-failed",
          message: String(error?.message ?? error),
        });
      });
    }
    emitTelemetry({
      phaseId: receipt.phaseId,
      eventType: "terminal",
      payload: { receiptId: receipt.receiptId, status: receipt.outcome.status },
    });
    hooks?.run("worker-stop", {
      runId: receipt.runId,
      childRunId: receipt.childRunId ?? null,
      status: receipt.outcome.status,
    });
    const losses = [...telemetryLosses, ...(telemetryEmitter?.getLossRecords?.() ?? [])].map(
      (loss) => ({ ...loss, message: redact(loss.message) }),
    );
    if (!losses.length) return receipt;
    const surfaced = Object.freeze({ ...receipt, telemetryLosses: losses });
    if (progressTracker) progressByReceipt.set(surfaced, progressTracker);
    return surfaced;
  };
  progressTracker = createProgressTracker({
    runId,
    graphRevision: 1,
    store: cursorStore,
    now: () => new Date(now()).toISOString(),
    onUpdate: onProgress,
  });
  if (!executorAdapter && (!host || typeof host.invokeSiblingSkill !== "function"))
    return await (async () => {
      await progressTracker.persist();
      return emitTerminalReceipt(runId, "phase-intake", null, "BLOCKED", [], [], {
        reason: "executor-required",
      });
    })();
  if (
    !cursorStore ||
    typeof cursorStore.saveCursor !== "function" ||
    typeof cursorStore.loadCursor !== "function"
  ) {
    await progressTracker.persist();
    return emitTerminalReceipt(runId, "phase-intake", null, "BLOCKED", [], [], {
      reason: "durable-cursor-required",
    });
  }
  // T002: skill-first routing enforcement fires before any graph work: when
  // enforced, orchestrate must dispatch to csm skills through an executor
  // adapter. The host invocation adapter is incidental/test-only.
  if (enforceSkillFirstRouting && !executorAdapter)
    return emitTerminalReceipt(runId, "phase-intake", null, "BLOCKED", [], [], {
      reason: "executor-adapter-required",
      failure: {
        class: "policy",
        code: "executor-adapter-required",
        message:
          "skill-first routing is enforced: orchestrate must dispatch to csm skills via an executor adapter. Host invocation is available for incidental tasks and testing only (pass enforceSkillFirstRouting: false to allow).",
      },
    });
  // T010: reconcile stale per-worker leases left by a prior interrupted run.
  // Replayed workers are surfaced as visible observational events; a verified
  // terminal child result is still preferred over re-execution by the resume
  // classifier, so reconciliation never triggers duplicate side effects.
  // A run can end before a node writes its cursor (a missing upstream input),
  // so a terminal receipt of this run id also marks an earlier run. Read before
  // this run publishes its own.
  let earlierRun = false;
  try {
    earlierRun = ((await cursorStore.loadTerminalRecords?.(runId)) ?? []).length > 0;
  } catch {
    // An unreadable history leaves the cursor as the only sign.
  }
  if (typeof cursorStore.reconcileStaleWorkers === "function") {
    try {
      const stale = await cursorStore.reconcileStaleWorkers({ at: new Date(now()).toISOString() });
      for (const worker of stale ?? []) {
        emitTelemetry({
          eventType: "reconciliation",
          payload: {
            workerId: worker.workerId,
            reason: "stale-worker-lease",
            expiresAt: worker.expiresAt ?? null,
          },
        });
        emitTelemetry({
          eventType: "worker.replayed",
          workerId: worker.workerId,
          taskId: worker.taskId ?? null,
          attempt: worker.attempt ?? 0,
          payload: { reason: "stale-lease-reconciled" },
        });
      }
    } catch {
      // Observability is best-effort and must never fail a run.
    }
  }
  let graph = await compileApproach(approach, {
    capabilities,
    signals,
    parentPhaseId,
    phaseIdOverride,
    // T010: absent/null adapter leaves the compile options byte-identical.
    ...(decisionAdapter ? { decisionAdapter } : {}),
  });
  // T003: opt-in hybrid dynamic mode. A model-proposed worker set is validated
  // and compiled into a canonical csm-orchestrate-phase/2 phase appended to the
  // graph BEFORE preflight, so its nodes run through the same executeNode /
  // cursor / gate path as every other phase. The plan/execute-plan route is
  // refused by assertDynamicModeAllowed.
  if (dynamicProposal) {
    try {
      const { compileDynamicPhase } = await import("./dynamic-scheduler.mjs");
      const dynamicPhase = compileDynamicPhase(dynamicProposal, {
        capabilities,
        runId,
        approved: dynamicApproved === true,
        routeKind: dynamicRouteKind,
        graphRevision: graph.graphRevision,
        ordinal: graph.phases.length,
      });
      graph = Object.freeze({ ...graph, phases: Object.freeze([...graph.phases, dynamicPhase]) });
      emitTelemetry({
        eventType: "reconciliation",
        payload: {
          dynamicProposal: true,
          phaseId: dynamicPhase.phaseId,
          nodes: dynamicPhase.routeNodes.length,
        },
      });
    } catch (error) {
      return emitTerminalReceipt(runId, "phase-intake", null, "BLOCKED", [], [], {
        reason: error?.code ?? "dynamic-proposal-rejected",
        failure: {
          class: "policy",
          code: error?.code ?? "dynamic-proposal-rejected",
          message: redact(error?.message ?? error),
        },
      });
    }
  }
  if (executorAdapter && (!executorRegistry || typeof executorRegistry.resolveExact !== "function"))
    return emitTerminalReceipt(runId, "phase-intake", null, "BLOCKED", [], [], {
      reason: "unsupported-handler",
      failure: {
        class: "policy",
        code: "unsupported-handler",
        message: "in-process executor registry is required",
      },
    });
  if (executorRegistry) {
    const executorPreflight = preflightSkillRoutes(
      graph.phases.flatMap((phase) => phase.routeNodes),
      executorRegistry,
      executorBindings,
      { requireBindings: Boolean(executorAdapter), capabilities },
    );
    if (!executorPreflight.ok)
      return emitTerminalReceipt(runId, "phase-intake", null, "BLOCKED", [], [], {
        reason: executorPreflight.failure.failure.code,
        failure: executorPreflight.failure.failure,
      });
  }
  progressTracker = createProgressTracker({
    runId,
    graphRevision: graph.graphRevision,
    store: cursorStore,
    now: () => new Date(now()).toISOString(),
    onUpdate: onProgress,
  });
  // F-001: adopt the run-level progress fence token before reload so a resumed
  // run (fence row written by a prior dispatch) does not crash with
  // StaleFenceError. Peeking reads the current token without creating any
  // cursor/fence rows; stores without fences or peek support skip it.
  try {
    const token = await cursorStore.peekFencingToken?.(`progress:progress-${slug(runId)}`);
    if (Number.isInteger(token) && token >= 1) progressTracker.setFencingToken(token);
  } catch {
    /* peek is advisory */
  }
  try {
    // Persisted progress also marks an earlier run: it is written before any
    // node is dispatched, so it survives a run killed before its receipt.
    if ((await progressTracker.reload()).revision > 0) earlierRun = true;
  } catch (error) {
    emitTelemetry({
      phaseId: "phase-intake",
      edgeId: null,
      eventType: "reconciliation",
      payload: {
        status: "progress-reload-skipped",
        reason: redactThenCut(error?.message ?? error, 200),
      },
    });
  }
  await progressTracker.materialize(graph.phases);
  const adapter =
    // F-002/T002: when skill-first routing is enforced, executorAdapter is
    // required — the orchestrator must dispatch to csm skills, not host scripts.
    // The host invocation adapter remains available for incidental tasks and
    // testing (enforceSkillFirstRouting: false).
    executorAdapter ??
    (enforceSkillFirstRouting
      ? null // will be caught by the BLOCKED check below
      : createHostInvocationAdapter({
          host,
          capabilities,
          artifactResolver,
          schemaRegistry,
          cursorStore,
          now,
        }));

  const preflight = autonomyGate({
    host: host ?? executorAdapter,
    permissions: graph.phases.flatMap((phase) => phase.approvalScope),
    approvals,
    idempotency: graph.phases.map((phase) => phase.idempotency),
    route: graph.phases.flatMap((phase) => phase.routeNodes),
    evaluation: { signals, technicalGate, functionalGate },
  });
  if (!preflight.enabled) {
    for (const progressItem of progressTracker.snapshot.items)
      if (progressItem.state === "pending" || progressItem.state === "active")
        await progressTracker.update(progressItem.itemId, {
          state: "blocked",
          blocker: { code: "AUTONOMY_PREFLIGHT", message: "autonomy preflight blocked execution" },
        });
    return emitTerminalReceipt(runId, "phase-intake", null, "BLOCKED", [], [], {
      reason: "autonomy-preflight-blocked",
      missing: preflight.missing,
    });
  }
  let dispatchedSteps = 0;
  const dispatchBlocked = () => {
    if (signal?.aborted) {
      emitCancellation("aborted");
      return abortFailure();
    }
    return dispatchedSteps >= maxSteps ? stepCapFailure() : null;
  };
  const beginDispatchIntent = async (cursorId, phaseId, childRunId, ownership = null) => {
    if (typeof cursorStore?.createDispatchIntent !== "function") return null;
    let fencingToken = 1;
    if (typeof cursorStore.claimCursor === "function") {
      // Claim against the revision this node last wrote: another writer in
      // between makes the claim fail instead of silently taking over.
      const revision =
        ownership?.revision ??
        (typeof cursorStore.getCursorMeta === "function"
          ? (await cursorStore.getCursorMeta(cursorId))?.revision
          : null) ??
        0;
      const claim = await cursorStore.claimCursor(cursorId, revision, {
        runId,
        phaseId,
        childRunId,
      });
      fencingToken = claim?.fencingToken ?? 1;
      if (ownership) {
        ownership.revision = claim?.revision ?? revision + 1;
        ownership.fencingToken = fencingToken;
      }
      progressTracker.setFencingToken(fencingToken);
    }
    return cursorStore.createDispatchIntent(cursorId, childRunId, fencingToken);
  };
  const resolveDispatchIntent = async (intent, status) => {
    if (!intent || typeof cursorStore?.resolveDispatchIntent !== "function") return;
    if (status?.failure?.code === "reconciliation-required") return;
    try {
      await cursorStore.resolveDispatchIntent(
        intent.intentId,
        status === "completed" ? "completed" : status === "failed" ? "failed" : "cancelled",
      );
    } catch {
      /* resolution is advisory; the terminal receipt stays authoritative */
    }
  };
  const capOutputSize = (result) =>
    Buffer.byteLength(JSON.stringify(result)) > maxOutputSize
      ? {
          status: "failed",
          failure: {
            class: "policy",
            code: "output-size-exceeded",
            message: "result exceeded maxOutputSize",
          },
        }
      : result;
  const capabilityEntries = Array.isArray(capabilities)
    ? capabilities
    : (capabilities?.skills ?? []);
  const capabilityForSkill = (skill) =>
    capabilityEntries.find((capability) => capability.skill === skill) ?? null;
  const verifiedSandboxInvocable = typeof verifiedSandboxRuntime?.invoke === "function";
  const sandboxApprovals = new Set();
  // T004/T003: resolve the effective isolation for a node from the executor
  // adapter's per-invocation report (precedence adapter > declared > refuse).
  // T003: on the executor-adapter dispatch seam the absence of a report must
  // never silently inherit the static declaration. A custom adapter may omit
  // `effectiveIsolation`; the bound executor/handler is still consulted, and
  // when nothing can report, the trusted-in-process floor is assumed while any
  // higher declared requirement (verified-sandbox) fails closed as unknown.
  // T002: the host invocation adapter is the incidental/test seam. An
  // incidental/trusted route still runs, but a route whose declared requirement
  // exceeds the in-process floor is refused unless the caller binds an explicit
  // approved opt-out.
  const resolveNodeIsolation = async (request, node) => {
    if (verifiedSandboxEnabled !== true) return { action: "invoke", enabled: false };
    const capability = capabilityForSkill(node.skill);
    const declared = declaredIsolation(capability);
    const gateWith = (effective, runtimeInvocable = verifiedSandboxInvocable) =>
      isolationRouting({
        adapter: { effectiveIsolation: () => effective },
        request,
        capability,
        node,
        enabled: true,
        runtimeInvocable,
      });
    // Attestation is only available from a verified sandbox, so requiring it
    // removes the in-process shortcuts below.
    const attested = capability?.execution?.attestation === "required";
    if (!executorAdapter) {
      const weak = declared === null || declared === TRUSTED_IN_PROCESS;
      if (weak && !attested) return { action: "invoke" };
      if (
        approvedHostIsolationOptOut(hostIsolationOptOut, {
          runId,
          skill: node.skill,
          // A weak tier names no requirement a scope could waive: only the
          // explicit host-isolation scope counts. Never null, which a
          // malformed scope would match.
          required: weak ? HOST_ISOLATION_OPT_OUT_SCOPE : declared,
        })
      )
        return { action: "invoke", enabled: true, optedOut: true };
      return gateWith(effectiveIsolationFloor({ report: null, capability }), false);
    }
    const binding = node.executor ?? executorBindings[node.skill];
    // The adapter's own reporter is authoritative (unknown is refused).
    if (typeof adapter?.effectiveIsolation === "function") {
      const report = await collectEffectiveIsolation({
        reporters: [(req) => adapter.effectiveIsolation(req)],
        request,
      });
      return gateWith(report);
    }
    // An isolation-aware bound executor that cannot resolve a known mode before
    // dispatch (e.g. it derives its mode from the invocation input at invoke
    // time) defers to its own internal gate; a known report is enforced here.
    const bindingReporter =
      typeof binding?.effectiveIsolation === "function"
        ? (req) => binding.effectiveIsolation(req)
        : typeof binding?.handler?.effectiveIsolation === "function"
          ? (req) => binding.handler.effectiveIsolation(req)
          : null;
    if (bindingReporter) {
      const report = await collectEffectiveIsolation({ reporters: [bindingReporter], request });
      if (!report || !isKnownIsolation(report.isolation)) {
        // Unknown report: the executor may resolve its mode at invoke time
        // (csm-autoresearch derives generated vs trusted from the invocation
        // input), so the seam delegates and the EXECUTOR's own gate is
        // authoritative for its route. The shipped in-process adapter re-gates
        // internally and fails closed (isolation-unavailable); a custom adapter
        // that omits a reporter and does not re-gate is its own responsibility.
        // A known report is enforced here instead.
        return { action: "invoke" };
      }
      return gateWith(report);
    }
    // No reporter at all: an incidental node has nothing to enforce, a
    // trusted-in-process requirement is satisfied by the in-process floor, and
    // a higher declared requirement is unverifiable and fails closed.
    if (declared === null && !attested) return { action: "invoke" };
    return gateWith(effectiveIsolationFloor({ report: null, capability }));
  };
  const invokeAdapter = async (request, cursorId, dispatchIntentId, routing = null) => {
    dispatchedSteps += 1;
    const invocationOptions = cursorId ? { cursorId } : {};
    if (signal) invocationOptions.signal = signal;
    if (dispatchIntentId) invocationOptions.dispatchIntentId = dispatchIntentId;
    if (routing?.action === "sandbox") {
      const refused = await authorizeDispatch(request, {
        now: now(),
        consumed: sandboxApprovals,
        cursorStore,
        cursorId,
        signal,
      });
      if (refused) return refused;
      try {
        return await verifiedSandboxRuntime.invoke(
          {
            request,
            effectiveIsolation: routing.gate,
            emitEgress: (event) =>
              emitTelemetry({
                phaseId: request.phaseId,
                edgeId: request.edgeId,
                childRunId: request.childRunId,
                eventType: "egress.decision",
                attempt: request.retry?.attempt ?? 0,
                taskId: event.taskId ?? null,
                workerId: event.workerId ?? null,
                invocationId: event.invocationId ?? request.invocationId,
                payload: event.payload ?? {
                  decision: event.decision ?? null,
                  targetHost: event.targetHost ?? null,
                  reasonCode: event.reasonCode ?? null,
                },
              }),
          },
          invocationOptions,
        );
      } catch (error) {
        return {
          status: "blocked",
          failure: {
            class: "policy",
            code: "isolation-unavailable",
            message: `${request.skill}: verified-sandbox runtime failed: ${String(
              error?.message ?? error,
            )}`,
          },
        };
      }
    }
    return adapter.invoke(request, invocationOptions);
  };
  // mid-invocation progress poller: child skill-progress records with a
  // mid-range percent roll onto the active item while the child runs, so the
  // rendered bar moves during real phase work. Terminal (100%) records stay
  // with the post-return rollup: the exact-1 clamp would reset the bar on a
  // non-verified item. Inert unless skillProgressRollupDir is configured.
  const startProgressPoll = (pollChildRunId, pollPhase, pollNode) => {
    if (!skillProgressRollupDir) return () => {};
    let pollGeneration = 0; // F-009: in-flight ticks must not write after stop
    const timer = setInterval(() => {
      const generation = ++pollGeneration;
      try {
        void (async () => {
          const { rollupChildProgress, findChildSkillProgress } =
            await import("./progress-rollup.mjs");
          if (generation !== pollGeneration) return; // superseded tick
          const childRecord = await findChildSkillProgress(skillProgressRollupDir, pollChildRunId);
          if (generation !== pollGeneration) return;
          if (!childRecord || childRecord.overallPercent >= 100) return;
          const rollupResult = await rollupChildProgress({
            progressTracker,
            phaseId: pollPhase.phaseId,
            nodeId: pollNode.nodeId,
            record: childRecord,
          });
          if (rollupResult.status === "rolled-up")
            emitTelemetry({
              phaseId: pollPhase.phaseId,
              edgeId: `edge-${slug(pollNode.nodeId)}`,
              childRunId: pollChildRunId,
              eventType: "skill-progress-rollup",
              payload: {
                fraction: rollupResult.fraction,
                evidenceRef: rollupResult.evidenceRef,
              },
            });
        })().catch(() => {});
      } catch {}
    }, progressPollIntervalMs);
    timer.unref?.();
    return () => {
      pollGeneration += 1;
      clearInterval(timer);
    };
  };
  const childReceipts = [];
  const allEvidence = [];
  const phaseResults = [];
  const completedNodeIds = new Set();
  const validatedOutputs = new Map();
  let activeGraph = graph;
  let terminalApproval = null;
  let phaseIndex = 0;
  const executedPhaseIds = new Set();
  const reviewIds = [];
  const remediationLineage = [];
  // T008 (P6): the per-run remainder budget is run-local (never a global lock)
  // so concurrent runs cannot starve each other, and the single-entry authority
  // is preserved.
  const boundedRemainderPolicy = remainderPolicy ?? { maxRemainders: 0 };
  let remainderPhaseCount = 0;
  // A hard node failure that was continued by a remainder phase still decides
  // the run outcome: the failed node was never redone.
  let supersededFailure = null;
  const receiptExtensions = () => ({
    schema: "csm-orchestrate-receipt-extension/2",
    graphRevision: activeGraph.graphRevision,
    phaseSummaries: phaseResults.map(({ phase, gate, review }) => ({
      phaseId: phase.phaseId,
      parentPhaseId: phase.parentPhaseId,
      graphRevision: phase.graphRevision,
      gateStatus: gate.status,
      reviewStatus: review.status,
    })),
    remediationLineage,
    reviewIds: unique(reviewIds),
    evidenceRefs: unique(allEvidence.map((item) => item.evidenceId)),
    acceptanceRefs: unique([
      ...allEvidence.map((item) => item.evidenceId),
      ...phaseResults.flatMap(({ phase }) => phase.requirementIds),
    ]),
    childReceipts: [...childReceipts],
    sourceLineage: allEvidence.map((item) => item.source).filter(Boolean),
    phaseContracts: phaseResults.map(({ phase }) => phase),
    phaseResults: phaseResults.map(({ gate, review }) => ({ gate, review })),
  });

  while (true) {
    while (phaseIndex < activeGraph.phases.length) {
      if (executedPhaseIds.has(activeGraph.phases[phaseIndex].phaseId)) {
        phaseIndex += 1;
        continue;
      }
      const index = phaseIndex;
      phaseIndex += 1;
      const phase = activeGraph.phases[index];
      let phaseEvidence = [];
      let phaseTechnical = [];
      let phaseFunctional = [];
      let phaseFailure = null;
      let phaseFailureNode = null;
      const workerIdentities = new Map();
      const executeNode = async (node) => {
        const progressId = progressTracker.itemId(phase.phaseId, node.nodeId);
        // A verified item is final. An unsuccessful one reopens when its node is
        // dispatched or accepted again.
        const updateProgressItem = async (patch) => {
          const current = progressTracker.snapshot.items.find((item) => item.itemId === progressId);
          if (current?.state === "verified") return;
          const next = { ...patch };
          if (next.attempt !== undefined) next.attempt = Math.max(next.attempt, current.attempt);
          if (
            next.state === "active" &&
            ["failed", "blocked", "incomplete"].includes(current.state)
          )
            await progressTracker.reopen(progressId, next);
          else await progressTracker.update(progressId, next);
        };
        const cursorId = `cursor-${slug(runId)}-${slug(phase.phaseId)}-${slug(node.nodeId)}`;
        // Ownership is read before the cursor document so that any later writer
        // is detected by the compare-and-swap on our own writes.
        const { store: ownedCursorStore, ownership } = await claimCursorOwnership(
          cursorId,
          cursorStore,
        );
        const savedCursor = await loadCursor(cursorId, cursorStore, {
          runId,
          phaseId: phase.phaseId,
          routeNodeId: node.nodeId,
          edgeId: `edge-${slug(node.nodeId)}`,
        });
        const firstChildRunId = childRunIdForNode(runId, phase.phaseId, node.nodeId, index);
        const childRunId = savedCursor?.childRunId ?? firstChildRunId;
        const taskId = `task-${slug(node.nodeId)}`;
        const resumed = Boolean(savedCursor) || earlierRun;
        // The first child's id, also when the cursor now names a retry child: a
        // node keeps one worker row across retries and resumes.
        const workerId = `worker-${slug(firstChildRunId)}`;
        const identity = {
          taskId,
          workerId,
          childRunId,
          attempt: savedCursor?.attempt || 1,
          payload: resumed ? { idempotencyKey: resumeKey } : {},
        };
        workerIdentities.set(node.nodeId, identity);
        // Lets a finished worker row move again when a resume dispatches the
        // node or accepts its durable result.
        if (resumed)
          emitTelemetry({
            eventType: "worker.replayed",
            phaseId: phase.phaseId,
            edgeId: `edge-${slug(node.nodeId)}`,
            childRunId,
            taskId,
            workerId,
            attempt: identity.attempt,
            payload: { skill: node.skill, reason: "resumed", ...identity.payload },
          });
        let terminalRecords =
          typeof cursorStore.loadTerminalRecords === "function"
            ? await cursorStore.loadTerminalRecords(childRunId)
            : [];
        const approval =
          typeof approvals === "function"
            ? await approvals({ phase, node, childRunId })
            : (approvals?.[node.skill] ?? approvals);
        emitTelemetry({
          phaseId: phase.phaseId,
          edgeId: `edge-${slug(node.nodeId)}`,
          childRunId,
          eventType: "approval",
          payload: { skill: node.skill, approvalId: approval?.approvalId ?? "denied" },
        });
        let upstreamArtifactRefs;
        let nodeInputArtifactRefs;
        try {
          upstreamArtifactRefs = upstreamRefsFor(node, phase, validatedOutputs);
          nodeInputArtifactRefs = await externalRefsFor(
            node,
            inputArtifactRefs,
            childArtifactResolver,
            schemaRegistry,
          );
        } catch (error) {
          return {
            node,
            approval,
            failure: {
              status: "blocked",
              failure: {
                class: "policy",
                code: "invalid-upstream-handoff",
                message: error.message,
              },
            },
          };
        }
        const request = {
          schema: "csm-orchestrate-invocation/2",
          invocationId: `invocation-${slug(childRunId)}`,
          parentRunId: runId,
          childRunId,
          phaseId: phase.phaseId,
          edgeId: `edge-${slug(node.nodeId)}`,
          skill: node.skill,
          skillDigest: node.capabilityDigest,
          ...Object.fromEntries(
            [
              "contractDigest",
              "handlerDigest",
              "receiptSchemaDigest",
              "evidenceSchemaDigest",
              "effectiveConfigDigest",
            ]
              .filter((field) => (node.executor ?? executorBindings[node.skill])?.[field])
              .map((field) => [field, (node.executor ?? executorBindings[node.skill])[field]]),
          ),
          sideEffects: node.sideEffects,
          inputArtifactRefs: nodeInputArtifactRefs,
          upstreamArtifactRefs,
          acceptanceSignalIds: phase.acceptanceSignalIds,
          outputArtifactRefs: [],
          permissions: node.approvalScope.length ? node.approvalScope : ["read"],
          approval: invocationApproval(approval),
          timeoutMs,
          cancellation: { requested: false },
          retry: {
            attempt: savedCursor?.attempt || 1,
            idempotencyKey:
              savedCursor?.idempotencyKey ?? `${phase.idempotency.key}:${node.nodeId}`,
          },
          status: "ready",
          ...(executorInput
            ? {
                input: jsonProjection(
                  typeof executorInput === "function"
                    ? await executorInput({
                        phase,
                        node,
                        childRunId,
                        attempt: savedCursor?.attempt || 1,
                      })
                    : (executorInput[node.skill] ?? executorInput),
                ),
              }
            : {}),
        };
        request.requestDigest = materialDigest(request);
        const durableAttempt =
          typeof cursorStore.loadChildAttemptByKey === "function"
            ? await cursorStore.loadChildAttemptByKey(request.retry.idempotencyKey)
            : null;
        if (durableAttempt?.state === "terminal" && durableAttempt.response)
          terminalRecords = [
            ...terminalRecords,
            {
              childRunId,
              status: durableAttempt.response.status,
              result: durableAttempt.response,
            },
          ];
        const durableError = await validateDurableTerminalRecords(terminalRecords, request, {
          artifactResolver: artifactResolver ?? childArtifactResolver,
          schemaRegistry,
        });
        if (durableError)
          return {
            node,
            approval,
            failure: {
              status: "blocked",
              failure: {
                class: "policy",
                code: "invalid-durable-terminal-child",
                message: durableError,
              },
            },
          };
        // "validated" is only written after artifact reconciliation succeeded.
        const validatedBefore =
          savedCursor?.checkpointState === "validated" && savedCursor.childRunId === childRunId;
        const resume = savedCursor
          ? classifyResume({ cursor: savedCursor, phase, child: node, terminalRecords })
          : { action: "restart", reason: "no-cursor" };
        if (["blocked"].includes(resume.action))
          return {
            node,
            approval,
            failure: {
              status: "blocked",
              failure: {
                class: "policy",
                code: resume.reason,
                message: `resume blocked: ${resume.reason}`,
              },
            },
          };
        if (savedCursor && typeof cursorStore.recordReconciliation === "function") {
          if (resume.action === "reconcile") {
            try {
              await cursorStore.recordReconciliation(childRunId, "RESOLVED-COMPLETED", {
                reason: resume.reason,
              });
              emitTelemetry({
                phaseId: phase.phaseId,
                edgeId: request.edgeId,
                childRunId,
                eventType: "reconciliation",
                attempt: savedCursor.attempt || 1,
                payload: { status: "RESOLVED-COMPLETED", reason: resume.reason },
              });
            } catch {
              /* already durably resolved; the terminal record remains authoritative */
            }
          } else if (!terminalRecords.length && resume.reason !== "never-dispatched") {
            try {
              await cursorStore.recordReconciliation(childRunId, "UNKNOWN", {
                reason: resume.reason,
              });
              emitTelemetry({
                phaseId: phase.phaseId,
                edgeId: request.edgeId,
                childRunId,
                eventType: "reconciliation",
                attempt: savedCursor.attempt || 1,
                payload: { status: "UNKNOWN", reason: resume.reason },
              });
            } catch (error) {
              return {
                node,
                approval,
                failure: {
                  status: "blocked",
                  failure: {
                    class: "policy",
                    code: "reconciliation-required",
                    message: error?.message ?? "durable reconciliation failed",
                  },
                },
              };
            }
          }
        }
        // Every write of this node's cursor is compare-and-swapped and fenced; a
        // lost race blocks the node instead of overwriting the other writer.
        const writeCursor = async (fields) => {
          try {
            await saveCursor({ runId, phase, node, store: ownedCursorStore, now, ...fields });
            return null;
          } catch (error) {
            if (!["CasMismatchError", "StaleFenceError"].includes(error?.name)) throw error;
            return { node, approval, failure: dispatchIntentFailure(error) };
          }
        };
        // Lets a later resume restart a node whose host was never called.
        const markNotDispatched = (fields) =>
          writeCursor({
            ...fields,
            state: "dispatching",
            terminalIntent: { state: "not-dispatched" },
          });
        const initialCursorFields = {
          childRunId,
          attempt: savedCursor?.attempt || 1,
          approval,
          // RK4: persist the node-suffixed idempotency key so a resumed run
          // reloads the same durable child attempt (reconcile) instead of
          // missing it (resume) and regressing terminal progress.
          idempotencyKey: request.retry.idempotencyKey,
        };
        const lostCursor = await writeCursor({ ...initialCursorFields, state: "dispatching" });
        if (lostCursor) return lostCursor;
        let activeIdempotencyKey = request.retry.idempotencyKey;
        const durableResult =
          resume.action === "reconcile"
            ? terminalRecords.find((record) => record.status === "completed")?.result
            : null;
        let result = durableResult ? capOutputSize(durableResult) : null;
        let routeIsolation = { action: "invoke" };
        if (!result && resume.action === "reconcile")
          return {
            node,
            approval,
            failure: {
              status: "incomplete",
              failure: { class: "missing", code: "terminal-child-result-missing" },
            },
          };
        if (!result) {
          routeIsolation = await resolveNodeIsolation(request, node);
          if (routeIsolation.action === "blocked") {
            await markNotDispatched(initialCursorFields);
            return {
              node,
              approval,
              failure: { status: "blocked", failure: routeIsolation.failure.failure },
            };
          }
          const blocked = dispatchBlocked();
          if (blocked) {
            await markNotDispatched(initialCursorFields);
            return { node, approval, failure: blocked };
          }
          await updateProgressItem({
            state: "active",
            childRunId,
            attempt: savedCursor?.attempt || 1,
          });
          emitTelemetry({
            phaseId: phase.phaseId,
            edgeId: request.edgeId,
            childRunId,
            eventType: "dispatch",
            attempt: request.retry.attempt,
            payload: { skill: request.skill, invocationId: request.invocationId },
          });
          hooks?.run("worker-start", {
            runId,
            phaseId: phase.phaseId,
            childRunId,
            skill: request.skill,
            attempt: request.retry.attempt,
          });
          emitTelemetry({
            eventType: "task.created",
            phaseId: phase.phaseId,
            edgeId: request.edgeId,
            childRunId,
            taskId,
            workerId,
            invocationId: request.invocationId,
            attempt: request.retry.attempt,
            payload: { skill: request.skill, ...identity.payload },
          });
          emitTelemetry({
            eventType: "worker.started",
            phaseId: phase.phaseId,
            edgeId: request.edgeId,
            childRunId,
            taskId,
            workerId,
            invocationId: request.invocationId,
            attempt: request.retry.attempt,
            payload: { skill: request.skill, ...identity.payload },
          });
          hooks?.run("task-create", { runId, taskId, workerId, skill: request.skill });
          hooks?.run("tool-exec", {
            runId,
            taskId,
            invocationId: request.invocationId,
            phase: "start",
          });
          hooks?.run("checkpoint", { runId, taskId, state: "dispatching" });
          // T004: per-worker lease — fail fast on a duplicate live claim and
          // track the lease so it is released regardless of outcome.
          if (typeof cursorStore.claimWorker === "function") {
            try {
              const lease = await cursorStore.claimWorker({
                workerId,
                runId,
                taskId,
                attempt: request.retry.attempt ?? 0,
                leaseMs: 60_000,
              });
              // Sustained heartbeat so a long dispatch never lets the lease
              // expire between claim and release.
              let timer = null;
              if (typeof cursorStore.heartbeatWorker === "function") {
                timer = setInterval(() => {
                  try {
                    const beat = cursorStore.heartbeatWorker({
                      workerId,
                      leaseToken: lease.leaseToken,
                      leaseMs: 60_000,
                    });
                    if (beat && typeof beat.then === "function") beat.catch(() => {});
                  } catch {
                    // heartbeat is best-effort
                  }
                }, 20_000);
                if (typeof timer.unref === "function") timer.unref();
              }
              workerLeases.set(node.nodeId, {
                workerId,
                leaseToken: lease.leaseToken,
                timer,
              });
            } catch (error) {
              await markNotDispatched(initialCursorFields);
              return {
                node,
                approval,
                failure: {
                  status: "blocked",
                  failure: {
                    class: "policy",
                    code: "worker-lease-held",
                    message: String(error?.message ?? error),
                  },
                },
              };
            }
          }
          let dispatchIntent = null;
          try {
            dispatchIntent = await beginDispatchIntent(
              cursorId,
              phase.phaseId,
              childRunId,
              ownership,
            );
          } catch (error) {
            await markNotDispatched(initialCursorFields);
            return { node, approval, failure: dispatchIntentFailure(error) };
          }
          // mid-invocation rollup poller: child skill-progress partial records
          // land while the child runs; without this the bar cannot move during
          // real phase work (terminal records stay with the post-return rollup)
          const stopPoll = startProgressPoll(childRunId, phase, node);
          let neverDispatched = false;
          try {
            const response = await invokeAdapter(
              request,
              cursorId,
              dispatchIntent?.intentId,
              routeIsolation,
            );
            neverDispatched = wasNotDispatched(response);
            result = jsonProjection(capOutputSize(response));
          } finally {
            stopPoll?.();
          }
          await resolveDispatchIntent(dispatchIntent, result.status);
          if (neverDispatched) await markNotDispatched(initialCursorFields);
        } else
          await updateProgressItem({
            state: "active",
            childRunId,
            attempt: savedCursor?.attempt || 1,
          });
        let attempt = savedCursor?.attempt || 1;
        let invocationChildRunId = childRunId;
        while (result.status === "failed" || result.status === "incomplete") {
          if (result.failure?.class === "timeout") {
            emitTelemetry({
              phaseId: phase.phaseId,
              edgeId: request.edgeId,
              childRunId,
              eventType: "timeout",
              attempt,
              payload: { skill: request.skill, code: result.failure?.code ?? null },
            });
          }
          const decision = retryDecision({
            failure: result.failure,
            attempt,
            maxAttempts,
            retryability: node.sideEffects.every((effect) => effect === "read-only")
              ? "safe"
              : "bounded",
            idempotencyMode: node.idempotency.mode,
            sideEffects: node.sideEffects,
          });
          if (decision.action !== "retry") break;
          const retryBlocked = dispatchBlocked();
          if (retryBlocked) {
            // Without this cursor the resume would find only the failed attempt
            // and stay blocked on it.
            const next = decision.nextAttempt;
            await markNotDispatched({
              childRunId: retryChildRunIdForNode(runId, phase.phaseId, node.nodeId, index, next),
              attempt: next,
              idempotencyKey: `${phase.idempotency.key}:${node.nodeId}:${next}`,
            });
            return { node, approval, failure: retryBlocked };
          }
          attempt = decision.nextAttempt;
          identity.attempt = attempt;
          const retryChild = retryChildRunIdForNode(
            runId,
            phase.phaseId,
            node.nodeId,
            index,
            attempt,
          );
          const retryApproval =
            typeof approvals === "function"
              ? await approvals({ phase, node, childRunId: retryChild, attempt })
              : (approvals?.[node.skill] ?? approvals);
          emitTelemetry({
            phaseId: phase.phaseId,
            edgeId: `edge-${slug(node.nodeId)}`,
            childRunId: retryChild,
            eventType: "approval",
            payload: { skill: node.skill, approvalId: retryApproval?.approvalId ?? "denied" },
          });
          const retryIdempotencyKey = `${phase.idempotency.key}:${node.nodeId}:${attempt}`;
          const retryCursorFields = {
            childRunId: retryChild,
            attempt,
            approval: invocationApproval(retryApproval),
            idempotencyKey: retryIdempotencyKey,
          };
          const lostRetryCursor = await writeCursor({
            ...retryCursorFields,
            state: "dispatching",
            terminalIntent: {
              state: "retry-selected",
              childRunId: retryChild,
              attempt,
              idempotencyKey: retryIdempotencyKey,
            },
          });
          if (lostRetryCursor) return lostRetryCursor;
          activeIdempotencyKey = retryIdempotencyKey;
          await updateProgressItem({
            state: "active",
            childRunId: retryChild,
            attempt,
          });
          emitTelemetry({
            phaseId: phase.phaseId,
            edgeId: request.edgeId,
            childRunId: retryChild,
            eventType: "retry",
            attempt,
            payload: {
              skill: request.skill,
              invocationId: `invocation-${slug(retryChild)}`,
              priorFailureCode: result.failure?.code ?? null,
            },
          });
          if (retryBackoffMs > 0 && !signal?.aborted) {
            // F-027: attempt is already the NEXT attempt number, so the first
            // retry waits 1x retryBackoffMs (the old code slept 2x). The await
            // is part of run control flow, so the timer must hold the loop.
            const delay = retryBackoffMs * Math.pow(2, attempt - 2);
            await new Promise((resolve) => setTimeout(resolve, delay));
          }
          let retryIntent = null;
          try {
            retryIntent = await beginDispatchIntent(cursorId, phase.phaseId, retryChild, ownership);
          } catch (error) {
            await markNotDispatched(retryCursorFields);
            return { node, approval, failure: dispatchIntentFailure(error) };
          }
          const stopRetryPoll = startProgressPoll(retryChild, phase, node);
          let retryNeverDispatched = false;
          try {
            const retryRequest = {
              ...request,
              childRunId: retryChild,
              invocationId: `invocation-${slug(retryChild)}`,
              approval: invocationApproval(retryApproval),
              retry: {
                attempt,
                idempotencyKey: retryIdempotencyKey,
              },
            };
            retryRequest.requestDigest = materialDigest(retryRequest);
            const response = await invokeAdapter(
              retryRequest,
              cursorId,
              retryIntent?.intentId,
              routeIsolation,
            );
            retryNeverDispatched = wasNotDispatched(response);
            result = jsonProjection(capOutputSize(response));
          } finally {
            stopRetryPoll?.();
          }
          await resolveDispatchIntent(retryIntent, result.status);
          if (retryNeverDispatched) await markNotDispatched(retryCursorFields);
          invocationChildRunId = retryChild;
          terminalApproval = retryApproval;
        }
        const receipt = childReceipt(result, node, invocationChildRunId);
        let failure =
          result.status === "completed" && !receipt
            ? { status: "blocked", failure: { class: "policy", code: "child-identity-mismatch" } }
            : result.status === "completed"
              ? null
              : result;
        const evidence = normalizeEvidence(result, node, invocationChildRunId);
        let outputRefs = [];
        if (result.status === "completed") {
          try {
            outputRefs = (result.outputArtifactRefs ?? []).map((ref) => {
              const declared = node.outputs.find(
                (output) =>
                  output.name === (ref.outputName ?? ref.name) && output.kind === ref.kind,
              );
              if (!declared) throw new TypeError("undeclared child output ref");
              const error = validateHandoffRef(ref, {
                owner: node.skill,
                runId: invocationChildRunId,
                schema: declared.schema,
                schemaRevision: declared.schemaRevision,
              });
              if (error) throw new TypeError(error);
              return {
                ...ref,
                outputName: ref.outputName ?? ref.name,
                requirementIds: [...node.requirementIds],
              };
            });
          } catch (error) {
            failure = {
              status: "blocked",
              failure: { class: "policy", code: "undeclared-child-output", message: error.message },
            };
          }
        }
        const reconciliation =
          result.status === "completed" && !failure
            ? await reconcileResult(
                result,
                node,
                invocationChildRunId,
                // A resume validates against the real resolver too: the durable
                // child response is the child's claim, not proof of an artifact.
                resume?.action === "reconcile" && validatedBefore
                  ? revalidatingResolver(childArtifactResolver, result)
                  : childArtifactResolver,
                schemaRegistry,
              )
            : { evidence: [], failures: [] };
        if (reconciliation.failures.length)
          failure = { status: "incomplete", failure: reconciliation.failures[0] };
        // A reconciled node was already recorded terminal/verified by the prior
        // run. Re-deriving its evidence must never regress that terminal
        // progress (which would crash): return the failure cleanly instead.
        if (failure && resume?.action === "reconcile") return { node, approval, failure };
        if (failure)
          await updateProgressItem({
            state:
              failure.status === "blocked"
                ? "blocked"
                : failure.status === "failed"
                  ? "failed"
                  : "incomplete",
            blocker: {
              code: redactThenCut(failure.failure?.code ?? "CHILD_FAILURE", 64)
                .toUpperCase()
                .replace(/[^A-Z0-9_]/g, "_")
                // A code starts with a letter; a redaction marker does not.
                .replace(/^[^A-Z]+/, ""),
              message: redactThenCut(
                failure.failure?.message ?? failure.failure?.code ?? "child failed",
                500,
              ),
            },
          });
        const technical = [
          ...(technicalGate
            ? await technicalGate({ phase, node, result })
            : defaultGate(result, "technical")),
        ];
        const functional = [
          ...(functionalGate
            ? await functionalGate({ phase, node, result })
            : defaultGate(result, "functional")),
        ];
        const reconciledEvidence = reconciliation.evidence ?? [];
        if (!failure && result.status === "completed") {
          const lostValidatedCursor = await writeCursor({
            childRunId: invocationChildRunId,
            attempt,
            state: "validated",
            // RK4: keep the key of the attempt that produced this result,
            // otherwise a resume reloads a different durable terminal attempt.
            idempotencyKey: activeIdempotencyKey,
          });
          if (lostValidatedCursor) return lostValidatedCursor;
        }
        if (!failure && result.status === "completed") {
          // A true completed-run resume reloads the node's progress item as
          // terminal; re-marking it active would regress terminal progress (and
          // throw). Keep the terminal state and its already-persisted evidence.
          const currentItem = progressTracker.snapshot.items.find(
            (item) => item.itemId === progressId,
          );
          const terminal = ["verified", "failed", "blocked", "incomplete"].includes(
            currentItem?.state,
          );
          if (!terminal)
            await progressTracker.update(progressId, {
              state: "active",
              childRunId: invocationChildRunId,
              attempt,
              evidenceRefs: [...evidence, ...reconciledEvidence]
                .map((item) => item.evidenceId)
                .filter(Boolean),
            });
        }
        // roll up child skill-progress AFTER the per-node update: that update
        // replaces evidenceRefs and resets verifiedFraction, so a rollup run
        // earlier would be silently discarded
        if (skillProgressRollupDir) {
          try {
            const { rollupChildProgress, findChildSkillProgress } =
              await import("./progress-rollup.mjs");
            const childRecord = await findChildSkillProgress(
              skillProgressRollupDir,
              invocationChildRunId,
            );
            if (childRecord) {
              const rollupResult = await rollupChildProgress({
                progressTracker,
                phaseId: phase.phaseId,
                nodeId: node.nodeId,
                record: childRecord,
              });
              if (rollupResult.status === "rolled-up")
                emitTelemetry({
                  phaseId: phase.phaseId,
                  edgeId: `edge-${slug(node.nodeId)}`,
                  childRunId: invocationChildRunId,
                  eventType: "skill-progress-rollup",
                  payload: {
                    fraction: rollupResult.fraction,
                    evidenceRef: rollupResult.evidenceRef,
                  },
                });
            }
          } catch {}
        }
        return {
          node,
          approval,
          result,
          receipt,
          evidence: [...evidence, ...reconciledEvidence],
          technical,
          functional,
          outputRefs,
          failure,
        };
      };
      const pending = new Map(phase.routeNodes.map((node) => [node.nodeId, node]));
      while (pending.size && !phaseFailure) {
        const blocked = dispatchBlocked();
        if (blocked) {
          phaseFailure = blocked;
          phaseFailureNode = null;
          break;
        }
        const ready = [...pending.values()]
          .filter((node) =>
            (node.dependencies ?? []).every((dependency) => completedNodeIds.has(dependency)),
          )
          .toSorted((a, b) => a.ordering - b.ordering);
        if (!ready.length) {
          phaseFailure = {
            status: "blocked",
            failure: { class: "policy", code: "route-dependency-incomplete" },
          };
          phaseFailureNode = null;
          break;
        }
        const batch = selectParallelBatch(ready, { maxParallelism, capabilities });
        let batchResults;
        try {
          batchResults = await Promise.all(batch.map(executeNode));
        } catch (error) {
          // A rejected node aborts the results loop; release every lease the
          // failed batch claimed so none is leaked until TTL/reconcile.
          for (const held of workerLeases.values()) {
            if (held.timer) clearInterval(held.timer);
            if (typeof cursorStore.releaseWorker === "function") {
              try {
                await cursorStore.releaseWorker({
                  workerId: held.workerId,
                  leaseToken: held.leaseToken,
                  state: "failed",
                });
              } catch {
                // best effort
              }
            }
          }
          workerLeases.clear();
          throw error;
        }
        const results = batchResults.toSorted((a, b) => a.node.ordering - b.node.ordering);
        if (!phaseFailure && signal?.aborted) {
          emitCancellation("aborted", { phaseId: phase.phaseId });
          phaseFailure = abortFailure();
          phaseFailureNode = null;
        }
        for (const item of results) {
          pending.delete(item.node.nodeId);
          terminalApproval = receiptableApproval(item.approval);
          if (item.receipt && !item.failure) childReceipts.push(item.receipt);
          phaseEvidence.push(...(item.evidence ?? []));
          phaseTechnical.push(...(item.technical ?? []));
          phaseFunctional.push(...(item.functional ?? []));
          // Same ids as task.created / worker.started, whatever the outcome.
          const identity = workerIdentities.get(item.node.nodeId);
          const itemTaskId = identity.taskId;
          const itemWorkerId = identity.workerId;
          const itemChildRunId = item.receipt?.runId ?? identity.childRunId;
          const itemCompleted = !item.failure && item.result?.status === "completed";
          emitTelemetry({
            eventType: itemCompleted ? "worker.completed" : "worker.failed",
            phaseId: phase.phaseId,
            childRunId: itemChildRunId,
            taskId: itemTaskId,
            workerId: itemWorkerId,
            attempt: identity.attempt,
            payload: {
              skill: item.node.skill,
              status: item.result?.status ?? "failed",
              ...identity.payload,
            },
          });
          if (itemCompleted) {
            emitTelemetry({
              eventType: "task.completed",
              phaseId: phase.phaseId,
              childRunId: itemChildRunId,
              taskId: itemTaskId,
              workerId: itemWorkerId,
              attempt: identity.attempt,
              payload: { skill: item.node.skill, ...identity.payload },
            });
          }
          hooks?.run("task-complete", {
            runId,
            taskId: itemTaskId,
            workerId: itemWorkerId,
            skill: item.node.skill,
            status: itemCompleted ? "completed" : "failed",
          });
          hooks?.run("tool-exec", { runId, taskId: itemTaskId, phase: "complete" });
          const heldLease = workerLeases.get(item.node.nodeId);
          if (heldLease) {
            if (heldLease.timer) clearInterval(heldLease.timer);
            if (typeof cursorStore.releaseWorker === "function") {
              try {
                await cursorStore.releaseWorker({
                  workerId: heldLease.workerId,
                  leaseToken: heldLease.leaseToken,
                  state: itemCompleted ? "completed" : "failed",
                });
              } catch {
                // A release failure must not fail the run; stale leases reconcile.
              }
            }
            workerLeases.delete(item.node.nodeId);
          }
          if (!item.failure && item.result?.status === "completed") {
            completedNodeIds.add(item.node.nodeId);
            validatedOutputs.set(item.node.nodeId, item.outputRefs);
          } else if (!phaseFailure) {
            phaseFailure = redactFailure(item.failure ?? item.result);
            phaseFailureNode = item.node;
          }
        }
      }
      allEvidence.push(...phaseEvidence);
      const ledger = {
        schema: "csm-orchestrate-requirement/2",
        ledgerId: `ledger-${slug(runId)}-${slug(phase.phaseId)}`,
        requirements: phase.requirementIds.map((requirementId) => ({
          requirementId,
          criticality: "critical",
          statement: phase.acceptanceSignals.join("; "),
          acceptanceSignalIds: [...phase.acceptanceSignalIds],
          status: "open",
          evidenceRefs: phaseEvidence
            .filter((item) => item.requirementIds?.includes(requirementId))
            .map((item) => ({
              evidenceId: item.evidenceId,
              kind: item.kind,
              requirementId,
              status: item.status === "current" ? "available" : item.status,
              digest: item.digest,
              ...(item.acceptanceSignalId ? { acceptanceSignalId: item.acceptanceSignalId } : {}),
            })),
        })),
      };
      const requirementResult = reconcileRequirementEvidence(
        ledger,
        {
          evidence: phaseEvidence,
          failures: phaseFailure
            ? [phaseFailure.failure]
                .filter(Boolean)
                .map((item) =>
                  [
                    "missing",
                    "stale",
                    "contradicted",
                    "unavailable",
                    "infrastructure",
                    "technical",
                    "functional",
                    "policy",
                  ].includes(item.class)
                    ? item
                    : { ...item, class: "infrastructure" },
                )
                .map((item) => (item.message ? item : { ...item, message: String(item.code) }))
            : [],
        },
        { now: now() },
      );
      const requirements = requirementResult.requirements;
      const gate = aggregateGates({
        runId,
        phaseId: phase.phaseId,
        technical: phaseTechnical,
        functional: phaseFunctional,
        evidence: phaseEvidence,
        requirementResult,
      });
      await assertSchema("csm-orchestrate-gate/1", gate);
      let review;
      let reviewTimedOut = false;
      if (adversarialReview) {
        try {
          review = await raceDeadline(
            adversarialReview({ phase, evidence: phaseEvidence, gate, childReceipts }),
            reviewTimeoutMs,
            "review-timeout",
          );
        } catch (error) {
          if (!error?.timeout) throw error;
          reviewTimedOut = true;
          review = {
            schema: "csm-orchestrate-adversarial-review/2",
            reviewId: `review-${slug(runId)}-${slug(phase.phaseId)}-timeout`,
            runId,
            phaseId: phase.phaseId,
            status: "REJECTED",
            independent: true,
            provenance: {
              mode: "local-test-seam",
              reviewer: "race-deadline",
              reviewerChildRunId: `run-${slug(runId)}-review-timeout`,
            },
            requirementCoverage: [],
            evidenceEntailment: "failed",
            technical: [],
            functional: [],
            findings: [{ code: "review-timeout", summary: "adversarial review timed out" }],
          };
        }
      } else
        review = reviewAcceptance({
          runId,
          requirements,
          claims: phaseEvidence.map((item) => ({
            ...(item.requirementIds ? { requirementIds: item.requirementIds } : {}),
            evidenceRefs: [
              {
                evidenceId: item.evidenceId,
                ...(item.acceptanceSignalId ? { acceptanceSignalId: item.acceptanceSignalId } : {}),
              },
            ],
          })),
          evidence: phaseEvidence,
          technical: phaseTechnical,
          functional: phaseFunctional,
          completion: !phaseFailure && gate.status === "VERIFIED",
        });
      emitTelemetry({
        phaseId: phase.phaseId,
        edgeId: "edge-final-review",
        childRunId: `run-${slug(runId)}-review-${slug(phase.phaseId)}`,
        eventType: "review",
        payload: { status: review.status, reviewId: review.reviewId },
      });
      await assertSchema("csm-orchestrate-adversarial-review/2", review);
      const phaseState = phaseFailure
        ? phaseFailure.status === "blocked"
          ? "blocked"
          : phaseFailure.status === "failed"
            ? "failed"
            : "incomplete"
        : gate.status === "BLOCKED"
          ? "blocked"
          : gate.status === "VERIFIED" && review.status === "ACCEPTED"
            ? "verified"
            : "incomplete";
      for (const progressItem of progressTracker.snapshot.items.filter(
        (item) => item.phaseId === phase.phaseId,
      ))
        if (progressItem.state === "pending" || progressItem.state === "active")
          await progressTracker.update(progressItem.itemId, {
            state: phaseState,
            ...(phaseState === "verified" ? { verifiedFraction: 1 } : {}),
          });
      phaseResults.push({ phase, requirements, gate, review });
      if (review?.reviewId) reviewIds.push(review.reviewId);
      executedPhaseIds.add(phase.phaseId);
      if (phaseFailure) {
        // T008 (P6): the node/run evaluator runs at the phase-failure boundary.
        // A hard node failure always fails closed and records the abandoned work
        // as a typed resumable supersession; the only continuation it can direct
        // is one bounded remainder phase within the run's declared policy.
        const pendingNodeIds = [...pending.values()].map((node) => node.nodeId);
        const pendingPhaseIds = activeGraph.phases
          .slice(phaseIndex)
          .map((candidate) => candidate.phaseId)
          .filter((candidateId) => !executedPhaseIds.has(candidateId));
        const evaluation = evaluateRunRemainder({
          runId,
          phaseId: phase.phaseId,
          failedNodeId: phaseFailureNode?.nodeId ?? null,
          failure: phaseFailure,
          pendingNodes: pendingNodeIds,
          pendingPhases: pendingPhaseIds,
          remaindersUsed: remainderPhaseCount,
          remainderPolicy: boundedRemainderPolicy,
        });
        const supersessionCursorId = `cursor-supersession-${digest({
          runId,
          phaseId: phase.phaseId,
          failedNode: evaluation.supersession.failedNodeId ?? null,
        }).slice(7, 39)}`;
        try {
          await persistCursor(
            createParentCursor({
              cursorId: supersessionCursorId,
              runId,
              phaseId: phase.phaseId,
              ...(evaluation.supersession.failedNodeId
                ? { edgeId: `edge-${slug(evaluation.supersession.failedNodeId)}` }
                : {}),
              routeNodeId: evaluation.supersession.failedNodeId ?? null,
              routeState: "blocked",
              checkpointState: "saved",
              attempt: 0,
              idempotencyKey: `${phase.idempotency.key}:resumable-supersession`,
              terminalIntent: { resumableSupersession: evaluation.supersession },
              updatedAt: new Date(now()).toISOString(),
            }),
            cursorStore,
          );
        } catch (error) {
          emitTelemetry({
            phaseId: phase.phaseId,
            eventType: "telemetry_loss",
            payload: {
              code: "supersession-persist-failed",
              message: redactThenCut(error?.message ?? error, 200),
            },
          });
        }
        emitTelemetry({
          phaseId: phase.phaseId,
          edgeId: evaluation.supersession.failedNodeId
            ? `edge-${slug(evaluation.supersession.failedNodeId)}`
            : null,
          eventType: "reconciliation",
          payload: {
            status: "resumable-supersession",
            verdict: evaluation.verdict,
            resumableSupersession: evaluation.supersession,
          },
        });
        if (evaluation.verdict === "remainder") {
          const remainderPhase = buildRemainderPhase({
            phase,
            pendingNodes: [...pending.values()],
            runId,
            graphRevision: activeGraph.graphRevision,
            ordinal: index + 1,
          });
          if (remainderPhase) {
            const insertAt = index + 1;
            activeGraph = {
              ...activeGraph,
              phases: [
                ...activeGraph.phases.slice(0, insertAt),
                remainderPhase,
                ...activeGraph.phases.slice(insertAt),
              ],
            };
            phaseIndex = insertAt;
            remainderPhaseCount += 1;
            supersededFailure = {
              phaseFailure,
              supersession: evaluation.supersession,
            };
            await progressTracker.addPhase(remainderPhase);
            continue;
          }
        }
        return emitTerminalReceipt(
          runId,
          phase.phaseId,
          terminalApproval,
          phaseFailure.status === "blocked"
            ? "BLOCKED"
            : phaseFailure.status === "incomplete"
              ? "INCOMPLETE"
              : "FAILED",
          childReceipts,
          phaseEvidence.map((item) => item.evidenceId),
          {
            gate,
            review,
            reason: phaseFailure.failure?.code ?? "child-failure",
            supersession: evaluation.supersession,
            extensions: receiptExtensions(),
          },
        );
      }
      if (gate.status !== "VERIFIED" || review.status !== "ACCEPTED")
        return emitTerminalReceipt(
          runId,
          phase.phaseId,
          terminalApproval,
          gate.status === "BLOCKED"
            ? "BLOCKED"
            : gate.status === "FAILED"
              ? "FAILED"
              : "INCOMPLETE",
          childReceipts,
          phaseEvidence.map((item) => item.evidenceId),
          {
            gate,
            review,
            ...(reviewTimedOut ? { reason: "review-timeout" } : {}),
            extensions: receiptExtensions(),
          },
        );
    }

    if (signal?.aborted)
      return emitTerminalReceipt(
        runId,
        phaseResults.at(-1)?.phase.phaseId ?? "phase-intake",
        terminalApproval,
        "INCOMPLETE",
        childReceipts,
        allEvidence.map((item) => item.evidenceId),
        { reason: "aborted", extensions: receiptExtensions() },
      );

    if (supersededFailure) {
      const { phaseFailure, supersession } = supersededFailure;
      return emitTerminalReceipt(
        runId,
        phaseResults.at(-1)?.phase.phaseId ?? "phase-intake",
        terminalApproval,
        phaseFailure.status === "blocked"
          ? "BLOCKED"
          : phaseFailure.status === "incomplete"
            ? "INCOMPLETE"
            : "FAILED",
        childReceipts,
        allEvidence.map((item) => item.evidenceId),
        {
          reason: phaseFailure.failure?.code ?? "child-failure",
          supersession,
          phases: phaseResults,
          extensions: receiptExtensions(),
        },
      );
    }

    if (!finalReviewExecutor && !finalReview && typeof host?.invokeReview !== "function")
      return emitTerminalReceipt(
        runId,
        phaseResults.at(-1)?.phase.phaseId ?? "phase-intake",
        terminalApproval,
        "REQUIRES_REVIEW",
        childReceipts,
        allEvidence.map((item) => item.evidenceId),
        { reason: "independent-final-review-required", phases: phaseResults },
      );
    if (
      finalReviewExecutor &&
      (typeof producerExecutorId !== "string" || producerExecutorId.length === 0)
    )
      return emitTerminalReceipt(
        runId,
        phaseResults.at(-1)?.phase.phaseId ?? "phase-intake",
        terminalApproval,
        "REQUIRES_REVIEW",
        childReceipts,
        allEvidence.map((item) => item.evidenceId),
        {
          reason: "producer-executor-identity-required",
          reviewState: "UNKNOWN",
          extensions: receiptExtensions(),
        },
      );
    const reviewInvocation = JSON.parse(
      JSON.stringify(
        jsonProjection({
          parentRunId: runId,
          producerExecutorId,
          phase: phaseResults.at(-1)?.phase,
          phaseId: phaseResults.at(-1)?.phase.phaseId ?? "phase-intake",
          edgeId: "edge-final-review",
          phaseResults: phaseResults.map(({ phase, gate }) => ({
            phase,
            gate: {
              schema: gate.schema,
              gateId: gate.gateId,
              runId: gate.runId,
              phaseId: gate.phaseId,
              technical: gate.technical,
              functional: gate.functional,
              status: gate.status,
            },
          })),
          evidence: allEvidence.map((item) => ({
            evidenceId: item.evidenceId,
            kind: item.kind,
            status: item.status,
            owner: item.owner,
            runId: item.runId,
            digest: item.digest,
            requirementIds: item.requirementIds,
            acceptanceSignalId: item.acceptanceSignalId,
            source: item.source
              ? {
                  path: item.source.path,
                  artifactId: item.source.artifactId,
                  digest: item.source.digest,
                  schema: item.source.schema,
                  sourceRunId: item.source.sourceRunId,
                }
              : undefined,
          })),
          childReceipts: childReceipts.map(
            ({ receiptId, schema, runId: childRunId, digest: childDigest, owner, status }) => ({
              receiptId,
              schema,
              runId: childRunId,
              digest: childDigest,
              owner,
              status,
            }),
          ),
          requirements: phaseResults.flatMap((item) =>
            (item.requirements ?? []).map((requirement) => ({
              requirementId: requirement.requirementId,
              criticality: requirement.criticality,
              acceptanceSignalIds: requirement.acceptanceSignalIds,
              waiver: requirement.waiver,
            })),
          ),
          timeoutMs: reviewTimeoutMs,
          ...(reviewArtifactRoot ? { artifactRoot: reviewArtifactRoot } : {}),
        }),
      ),
    );
    const hostReview = finalReviewExecutor
      ? await finalReviewExecutor.invokeReview(reviewInvocation, { signal })
      : typeof adapter.invokeReview === "function"
        ? await adapter.invokeReview(reviewInvocation)
        : null;
    emitTelemetry({
      phaseId: reviewInvocation.phaseId,
      edgeId: reviewInvocation.edgeId,
      childRunId: hostReview?.review?.provenance?.reviewerChildRunId ?? null,
      eventType: "review",
      payload: {
        status: hostReview?.status ?? "unknown",
        reviewId: hostReview?.review?.reviewId ?? null,
        failureCode: hostReview?.failure?.code ?? null,
      },
    });
    if (hostReview?.status !== "completed" && !finalReview)
      return emitTerminalReceipt(
        runId,
        phaseResults.at(-1)?.phase.phaseId ?? "phase-intake",
        terminalApproval,
        "REQUIRES_REVIEW",
        childReceipts,
        allEvidence.map((item) => item.evidenceId),
        {
          reason:
            hostReview?.failure?.message == null
              ? (hostReview?.failure?.code ?? "ambiguous-final-review")
              : redact(hostReview.failure.message),
          reviewState: "UNKNOWN",
          extensions: receiptExtensions(),
        },
      );
    if (hostReview?.failure?.code === "review-timeout")
      return emitTerminalReceipt(
        runId,
        phaseResults.at(-1)?.phase.phaseId ?? "phase-intake",
        terminalApproval,
        "INCOMPLETE",
        childReceipts,
        allEvidence.map((item) => item.evidenceId),
        { reason: "review-timeout", extensions: receiptExtensions() },
      );
    if (hostReview?.status === "completed" && hostReview.review) {
      const final = hostReview.review;
      if (!artifactResolver?.resolve || !schemaRegistry?.resolve)
        return emitTerminalReceipt(
          runId,
          phaseResults.at(-1)?.phase.phaseId ?? "phase-intake",
          terminalApproval,
          "REQUIRES_REVIEW",
          childReceipts,
          allEvidence.map((item) => item.evidenceId),
          { reason: "review-artifact-resolver-required", reviewState: "UNKNOWN" },
        );
      try {
        await validateReviewArtifacts(hostReview, artifactResolver, schemaRegistry);
      } catch (error) {
        return emitTerminalReceipt(
          runId,
          phaseResults.at(-1)?.phase.phaseId ?? "phase-intake",
          terminalApproval,
          "BLOCKED",
          childReceipts,
          allEvidence.map((item) => item.evidenceId),
          {
            reason: "invalid-review-artifact",
            failure: {
              class: "policy",
              code: "invalid-review-artifact",
              message: redact(error?.message ?? error),
            },
          },
        );
      }
      await assertSchema("csm-orchestrate-adversarial-review/2", final);
      if (final?.reviewId) reviewIds.push(final.reviewId);
      let hostRemediation = null;
      if (remediationFactory) {
        try {
          hostRemediation = await raceDeadline(
            remediationFactory({ graph: activeGraph, review: final, phaseResults }),
            reviewTimeoutMs,
            "remediation-timeout",
          );
        } catch (error) {
          if (!error?.timeout) throw error;
          hostRemediation = null;
        }
      }
      const coordinated = coordinateFinalReview({
        graph: activeGraph,
        review: final,
        remediation: hostRemediation,
        completedEffects: new Set(activeGraph.phases.flatMap((phase) => phase.sideEffects)),
      });
      emitTelemetry({
        phaseId: phaseResults.at(-1)?.phase.phaseId ?? "phase-intake",
        edgeId: "edge-final-review",
        eventType: "remediation",
        payload: {
          status: coordinated.status,
          reviewId: final?.reviewId ?? null,
          phaseId: coordinated.remediation?.phaseId ?? null,
        },
      });
      await assertSchema("csm-orchestrate-final-review/2", coordinated);
      if (coordinated.status === "REMEDIATION_REQUIRED") {
        const splice = await spliceRemediationPhase({
          coordinated,
          capabilities,
          signals,
          runId,
          progressTracker,
          remediationLineage,
        });
        activeGraph = splice.graph;
        phaseIndex = splice.insertAt;
        continue;
      }
      return emitTerminalReceipt(
        runId,
        phaseResults.at(-1)?.phase.phaseId ?? "phase-intake",
        terminalApproval,
        coordinated.status,
        childReceipts,
        allEvidence.map((item) => item.evidenceId),
        {
          finalReview: coordinated.finalReview,
          reviewArtifactRefs: hostReview.reviewArtifactRefs,
          ...(coordinated.status === "BLOCKED"
            ? { reason: coordinated.routing?.reason ?? "final-review-blocked" }
            : {}),
          phases: phaseResults,
          extensions: receiptExtensions(),
        },
      );
    }
    let final = null;
    let finalTimedOut = false;
    if (finalReview) {
      try {
        final = await raceDeadline(
          finalReview(
            jsonProjection({
              phase: phaseResults.at(-1)?.phase,
              graph: activeGraph,
              phaseResults,
              evidence: allEvidence,
              childReceipts,
              ...(reviewArtifactRoot ? { artifactRoot: reviewArtifactRoot } : {}),
            }),
          ),
          reviewTimeoutMs,
          "review-timeout",
        );
      } catch (error) {
        if (!error?.timeout) throw error;
        final = null;
        finalTimedOut = true;
      }
    }
    if (!final)
      return emitTerminalReceipt(
        runId,
        phaseResults.at(-1)?.phase.phaseId ?? "phase-intake",
        terminalApproval,
        "INCOMPLETE",
        childReceipts,
        allEvidence.map((item) => item.evidenceId),
        { reason: finalTimedOut ? "review-timeout" : "invalid-final-review" },
      );
    const injectedReviewRefs = final.reviewArtifactRefs;
    final = final.review ?? final;
    if (injectedReviewRefs || reviewArtifactRoot)
      await assertSchema("csm-orchestrate-adversarial-review/2", final);
    if (final?.reviewId) reviewIds.push(final.reviewId);
    if (finalReview && final.status === "ACCEPTED" && (injectedReviewRefs || reviewArtifactRoot)) {
      if (!artifactResolver?.resolve || !schemaRegistry?.resolve)
        return emitTerminalReceipt(
          runId,
          phaseResults.at(-1)?.phase.phaseId ?? "phase-intake",
          terminalApproval,
          "REQUIRES_REVIEW",
          childReceipts,
          allEvidence.map((item) => item.evidenceId),
          { reason: "review-artifact-resolver-required", reviewState: "UNKNOWN" },
        );
      try {
        await validateReviewArtifacts(
          { review: final, reviewArtifactRefs: injectedReviewRefs },
          artifactResolver,
          schemaRegistry,
        );
        final = Object.defineProperty({ ...final }, HOST_REVIEW, { value: true });
      } catch (error) {
        return emitTerminalReceipt(
          runId,
          phaseResults.at(-1)?.phase.phaseId ?? "phase-intake",
          terminalApproval,
          "BLOCKED",
          childReceipts,
          allEvidence.map((item) => item.evidenceId),
          {
            reason: "invalid-review-artifact",
            failure: {
              class: "policy",
              code: "invalid-review-artifact",
              message: redact(error?.message ?? error),
            },
          },
        );
      }
      const contextual = validateInjectedFinalReview({
        review: final,
        runId,
        phaseResults,
        evidence: allEvidence,
      });
      if (!contextual.valid)
        return emitTerminalReceipt(
          runId,
          phaseResults.at(-1)?.phase.phaseId ?? "phase-intake",
          terminalApproval,
          "BLOCKED",
          childReceipts,
          allEvidence.map((item) => item.evidenceId),
          {
            reason: "untrusted-final-review",
            reviewFailures: contextual.failures,
          },
        );
    }
    let remediation = null;
    if (remediationFactory) {
      try {
        remediation = await raceDeadline(
          remediationFactory({ graph: activeGraph, review: final, phaseResults }),
          reviewTimeoutMs,
          "remediation-timeout",
        );
      } catch (error) {
        if (!error?.timeout) throw error;
        remediation = null;
      }
    }
    const coordinated = coordinateFinalReview({
      graph: activeGraph,
      review: final,
      remediation,
      completedEffects: new Set(activeGraph.phases.flatMap((phase) => phase.sideEffects)),
      injected: Boolean(finalReview),
    });
    emitTelemetry({
      phaseId: phaseResults.at(-1)?.phase.phaseId ?? "phase-intake",
      edgeId: "edge-final-review",
      eventType: "remediation",
      payload: {
        status: coordinated.status,
        reviewId: final?.reviewId ?? null,
        phaseId: coordinated.remediation?.phaseId ?? null,
      },
    });
    if (injectedReviewRefs || reviewArtifactRoot)
      await assertSchema("csm-orchestrate-final-review/2", coordinated);
    if (coordinated.status === "REMEDIATION_REQUIRED") {
      const splice = await spliceRemediationPhase({
        coordinated,
        capabilities,
        signals,
        runId,
        progressTracker,
        remediationLineage,
      });
      activeGraph = splice.graph;
      phaseIndex = splice.insertAt;
      continue;
    }
    return emitTerminalReceipt(
      runId,
      phaseResults.at(-1)?.phase.phaseId ?? "phase-intake",
      terminalApproval,
      coordinated.status,
      childReceipts,
      allEvidence.map((item) => item.evidenceId),
      {
        finalReview: coordinated.finalReview,
        ...(injectedReviewRefs ? { reviewArtifactRefs: injectedReviewRefs } : {}),
        ...(coordinated.status === "VERIFIED" ? { reason: "accepted" } : {}),
        ...(coordinated.status === "BLOCKED"
          ? { reason: coordinated.routing?.reason ?? "final-review-blocked" }
          : {}),
        phases: phaseResults,
        extensions: receiptExtensions(),
      },
    );
  }
}

export async function orchestrate(options) {
  if (
    options &&
    typeof options.approach?.runId === "string" &&
    typeof options.runId === "string" &&
    options.runId !== options.approach.runId
  )
    throw new TypeError(
      "runId must equal approach.runId: approvals and cursors bind to the approach run identity",
    );
  let result;
  try {
    // T003: accept a declarative verified-sandbox runtime config and build the
    // provider/enforcer/listener plumbing once, so callers no longer hand-pass
    // sandboxExecutor/egressPolicy/egressLedger/egressForward per request. A
    // disabled/absent config normalizes to null and preserves fail-closed.
    result = await runOrchestrationInternal(
      options
        ? {
            ...options,
            verifiedSandboxRuntime: resolveVerifiedSandboxRuntime(options.verifiedSandboxRuntime),
          }
        : options,
    );
  } catch (error) {
    if (process.env.CSM_DEBUG2) console.error("CSM_DEBUG2 crash:", redact(error?.stack));
    // F-002: a crash must still persist an authoritative terminal record
    const runId = typeof options?.runId === "string" ? options.runId : "run-crashed";
    const receipt = Object.freeze({
      schema: "csm-orchestrate-receipt/2",
      receiptId: `receipt-${runId}-crash`,
      runId,
      phaseId: "phase-intake",
      childReceipts: [],
      approval: {
        approvalId: "approval-not-supplied",
        scope: ["none"],
        approvedDigest: "sha256:" + "0".repeat(64),
        approvedAt: new Date(0).toISOString(),
        expiresAt: new Date(0).toISOString(),
        status: "expired",
      },
      statuses: {
        route: "blocked",
        child: "not-started",
        artifact: "none",
        verification: "rejected",
        parent: "blocked",
      },
      outcome: { status: "BLOCKED", accepted: false, acceptanceRefs: [] },
      idempotencyKey: "sha256:" + "0".repeat(64),
    });
    try {
      await options?.cursorStore?.saveTerminalReceipt?.(receipt);
    } catch {}
    // T005: the crash path can follow an interrupted run that left pending
    // reconciliation/terminal writes in the async transport queue. Drain them
    // before appending the authoritative terminal event so the terminal marker
    // is ordered after (never replaces) reconciliation history.
    try {
      if (typeof options?.telemetryEmitter?.flush === "function")
        await options.telemetryEmitter.flush();
    } catch {}
    try {
      if (typeof options?.telemetryEmitter?.emit === "function")
        options.telemetryEmitter.emit({
          runId,
          attempt: 0,
          // The emitter may have no default of its own.
          effectiveConfigDigest: /^sha256:[a-f0-9]{64}$/.test(options.effectiveConfigDigest)
            ? options.effectiveConfigDigest
            : digest({ runId, timestamp: Date.now() }),
          eventType: "terminal",
          phaseId: "phase-intake",
          edgeId: null,
          childRunId: null,
          payload: {
            receiptId: receipt.receiptId,
            status: "BLOCKED",
            crash: redactThenCut(error?.message ?? error, 200),
          },
        });
    } catch {}
    // T005: await the flush before this crash handler finalizes and returns, so
    // the terminal (and any prior reconciliation) event is persisted even when
    // the caller exits or the process dies immediately after.
    try {
      if (typeof options?.telemetryEmitter?.flush === "function")
        await options.telemetryEmitter.flush();
    } catch {}
    return {
      ...receipt,
      progress: null,
      receipt,
      // A lost compare-and-swap or fence means another writer owns this run.
      reason: ["CasMismatchError", "StaleFenceError"].includes(error?.name)
        ? "stale-writer"
        : "unhandled-exception",
    };
  }
  const progressTracker = progressByReceipt.get(result);
  if (progressTracker) await progressTracker.flush();
  const progress = progressTracker?.snapshot ?? null;
  const durable = {
    schema: result.schema,
    receiptId: result.receiptId,
    runId: result.runId,
    phaseId: result.phaseId,
    childReceipts: [...(result.childReceipts ?? [])],
    approval: result.approval,
    statuses: result.statuses,
    outcome: result.outcome,
    idempotencyKey: result.idempotencyKey,
    ...(result.extensions
      ? {
          extensions: {
            ...result.extensions,
            phaseResults: result.phases ?? [],
            finalReview: result.finalReview ?? null,
          },
        }
      : {}),
  };
  await assertSchema("csm-orchestrate-receipt/2", durable);
  if (options?.cursorStore?.saveTerminalReceipt) {
    // RK8: the run-level receipt id is deterministic. A resumed run finalizing
    // the same runId must not collide with its own prior terminal record, so
    // skip the write when that exact receipt is already durable.
    let alreadyPersisted = false;
    if (typeof options.cursorStore.loadTerminalRecords === "function") {
      try {
        const records = await options.cursorStore.loadTerminalRecords(durable.runId);
        alreadyPersisted = (records ?? []).some(
          (record) => (record.receiptId ?? record.receipt_id) === durable.receiptId,
        );
      } catch {
        alreadyPersisted = false;
      }
    }
    if (!alreadyPersisted) await persistTerminalReceipt(durable, options.cursorStore);
  }
  if (typeof options?.telemetryEmitter?.flush === "function")
    await options.telemetryEmitter.flush().catch(() => {});
  return {
    ...result,
    progress,
    receipt: durable,
    ...(durable.extensions?.reviewArtifactRefs
      ? { reviewArtifactRefs: durable.extensions.reviewArtifactRefs }
      : {}),
  };
}

export const runOrchestration = orchestrate;
export { makeAutonomousFunctionalGate } from "./run-helpers.mjs";
export {
  createVerifiedSandboxRuntime,
  resolveVerifiedSandboxRuntime,
} from "./verified-sandbox-runtime.mjs";

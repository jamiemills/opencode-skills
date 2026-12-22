"use strict";

import { raceDeadline } from "./run-helpers.mjs";

import { assertSchema, validSchema } from "./contracts.mjs";
import {
  buildReviewArtifactRefs,
  persistReviewRecords,
  validateInjectedFinalReview,
  validateReviewProvenance,
} from "./adversarial-final-review.mjs";
import { digest } from "../../../lib/schema-runtime/index.mjs";

const FAILURE_CLASSES = Object.freeze([
  "transport",
  "child",
  "policy",
  "timeout",
  "evaluator",
  "incomplete",
]);
const ID = /^run-[a-z0-9][a-z0-9-]{1,127}$/;
const DIGEST = /^sha256:[a-f0-9]{64}$/;

export function validateHandoffRef(
  ref,
  {
    owner,
    runId,
    artifactId,
    schema,
    schemaRevision,
    path,
    resolution,
    digest: expectedDigest,
  } = {},
) {
  if (!ref || typeof ref !== "object") return "handoff ref must be an object";
  if (
    !ref.sourceOwner ||
    !ref.sourceRunId ||
    !ref.sourceArtifactId ||
    !ref.schema ||
    !Number.isInteger(ref.schemaRevision) ||
    !ref.path ||
    !ref.resolution ||
    !DIGEST.test(ref.digest ?? "")
  )
    return "handoff ref is incomplete";
  if (owner !== undefined && ref.sourceOwner !== owner) return "handoff source owner mismatch";
  if (runId !== undefined && ref.sourceRunId !== runId) return "handoff source run mismatch";
  if (artifactId !== undefined && ref.sourceArtifactId !== artifactId)
    return "handoff source artifact mismatch";
  if (schema !== undefined && ref.schema !== schema) return "handoff schema mismatch";
  if (schemaRevision !== undefined && ref.schemaRevision !== schemaRevision)
    return "handoff schema revision mismatch";
  if (path !== undefined && ref.path !== path) return "handoff path mismatch";
  if (resolution !== undefined && ref.resolution !== resolution)
    return "handoff resolution mismatch";
  if (expectedDigest !== undefined && ref.digest !== expectedDigest)
    return "handoff digest mismatch";
  return null;
}

function failure(status, failureClass, code, message) {
  return { status, failure: { class: failureClass, code, message } };
}

// Failures returned before the host was ever called. The mark lives outside the
// object so that it never reaches a persisted record.
const notDispatched = new WeakSet();
export function markNotDispatched(result) {
  notDispatched.add(result);
  return result;
}
const preDispatchFailure = (...args) => markNotDispatched(failure(...args));
export const wasNotDispatched = (result) => notDispatched.has(result);

function omitUndefined(value) {
  if (Array.isArray(value)) return value.map(omitUndefined);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, item]) => item !== undefined)
        .map(([key, item]) => [key, omitUndefined(item)]),
    );
  return value;
}

export const requestDigest = (request) =>
  digest(
    omitUndefined(
      Object.fromEntries(
        Object.entries(request).filter(([key]) => key !== "status" && key !== "requestDigest"),
      ),
    ),
  );

const storageDigest = (request, field) =>
  request[field] ?? digest({ skill: request.skill, field, version: 1 });

// raceDeadline is shared via ./run-helpers.mjs (F-016 helper dedupe)

async function assertRequest(request, { requireExecutableIdentity = false } = {}) {
  if (!request || typeof request !== "object")
    throw new TypeError("invocation request is required");
  for (const field of [
    "parentRunId",
    "childRunId",
    "phaseId",
    "edgeId",
    "skill",
    "skillDigest",
    "approval",
    "permissions",
    "timeoutMs",
    "cancellation",
    "retry",
  ]) {
    if (!(field in request)) throw new TypeError(`invocation request requires ${field}`);
  }
  if (
    !ID.test(request.parentRunId) ||
    !ID.test(request.childRunId) ||
    request.parentRunId === request.childRunId
  )
    throw new TypeError("parent and child run IDs must be distinct canonical run IDs");
  if (!request.retry.idempotencyKey) throw new TypeError("idempotency key is required");
  if (requireExecutableIdentity) {
    for (const field of [
      "contractDigest",
      "handlerDigest",
      "inputSchemaDigest",
      "outputSchemaDigest",
      "receiptSchemaDigest",
      "evidenceSchemaDigest",
      "effectiveConfigDigest",
      "requestDigest",
    ]) {
      if (typeof request[field] !== "string" || !DIGEST.test(request[field]))
        throw new TypeError(`invocation request requires ${field}`);
    }
    if (request.requestDigest !== requestDigest(request))
      throw new TypeError("invocation request digest mismatch");
  }
  for (const ref of request.upstreamArtifactRefs ?? []) {
    const error = validateHandoffRef(ref);
    if (error) throw new TypeError(error);
  }
  if (request.approval)
    await assertSchema(request.schema ?? "csm-orchestrate-invocation/1", request);
}

function approvalFailure(approval, request, now, consumed) {
  if (!approval) return ["missing-approval", "approval is required"];
  // Single use is keyed on the id, so an approval without one is refused.
  if (typeof approval.approvalId !== "string" || !approval.approvalId)
    return ["approval-invalid", "approval has no approvalId"];
  if (approval.status === "revoked") return ["approval-revoked", "approval was revoked"];
  if (approval.status === "consumed" || consumed.has(approval.approvalId))
    return ["approval-consumed", "approval was already consumed"];
  // Negated so that an unparseable expiresAt (NaN) is refused too.
  if (!(new Date(approval.expiresAt).getTime() > now.getTime()))
    return ["approval-expired", "approval has expired"];
  if (approval.status !== "approved") return ["approval-not-approved", "approval is not approved"];
  if (approval.approvedDigest !== request.skillDigest)
    return ["approval-digest-mismatch", "approval digest does not match skill digest"];
  const expected = {
    parentRunId: request.parentRunId,
    childRunId: request.childRunId,
    phaseId: request.phaseId,
    edgeId: request.edgeId,
  };
  if (Object.keys(expected).some((key) => approval.binding?.[key] !== expected[key]))
    return ["approval-binding-mismatch", "approval binding does not match invocation"];
  if (
    !Array.isArray(approval.scope) ||
    !Array.isArray(request.permissions) ||
    approval.scope.length !== request.permissions.length ||
    request.permissions.some((permission) => !approval.scope.includes(permission))
  )
    return ["approval-scope-mismatch", "approval scope does not cover permissions"];
  return null;
}

const defaultCursorId = (request) =>
  `cursor-${request.parentRunId}-${request.phaseId}-${request.edgeId.replace(/^edge-/, "")}`;

function approvalRefusal(request, now, consumed) {
  const error = approvalFailure(request.approval, request, now, consumed);
  return error ? preDispatchFailure("blocked", "policy", ...error) : null;
}

// Single use: the id is taken in memory before the first await, so two dispatches
// cannot both pass, and then in the durable store when it can record it.
async function claimApproval(request, { consumed, cursorStore, cursorId }) {
  const { approvalId } = request.approval;
  const refused = () =>
    preDispatchFailure("blocked", "policy", "approval-consumed", "approval was already consumed");
  if (consumed.has(approvalId)) return refused();
  consumed.add(approvalId);
  if (typeof cursorStore?.consumeApproval !== "function") return null;
  try {
    await cursorStore.consumeApproval(approvalId, cursorId ?? defaultCursorId(request));
  } catch {
    return refused();
  }
  return null;
}

const cancelledRefusal = (request, signal) =>
  request.cancellation?.requested || signal?.aborted
    ? preDispatchFailure(
        "rejected",
        "timeout",
        "cancelled",
        "invocation was cancelled before dispatch",
      )
    : null;

// The approval check for a route that does not go through the durable adapter
// (the verified sandbox). Returns null when the dispatch may start, and the
// approval is then consumed; otherwise the refusal, marked as not dispatched.
export async function authorizeDispatch(
  request,
  { now = new Date(), consumed, cursorStore = null, cursorId, signal } = {},
) {
  const refused = approvalRefusal(request, new Date(now), consumed);
  if (refused) return refused;
  // The durable adapter validates the whole request; hold the approval to the
  // same shape here.
  const { approval } = request;
  const current =
    approval.schema === "csm-orchestrate-approval/1"
      ? { ...approval, schema: "csm-orchestrate-approval/2" }
      : approval;
  if (!(await validSchema("csm-orchestrate-approval/2", current)))
    return preDispatchFailure(
      "blocked",
      "policy",
      "approval-invalid",
      "approval does not match the approval schema",
    );
  return (
    cancelledRefusal(request, signal) ??
    (await claimApproval(request, { consumed, cursorStore, cursorId }))
  );
}

export function childIdentityFailure(result, request) {
  const receipt = result?.childReceipt;
  if (receipt && (receipt.runId !== request.childRunId || receipt.owner !== request.skill))
    return "child receipt identity does not match invocation";
  for (const item of result?.evidence ?? []) {
    if (item.runId !== request.childRunId || item.owner !== request.skill)
      return "child evidence identity does not match invocation";
    if (item.source?.sourceRunId && item.source.sourceRunId !== request.childRunId)
      return "child evidence source run does not match invocation";
  }
  for (const ref of result?.outputArtifactRefs ?? []) {
    if (ref.sourceRunId && ref.sourceRunId !== request.childRunId)
      return "child artifact source run does not match invocation";
    if (ref.owner && ref.owner !== request.skill)
      return "child artifact owner does not match invocation";
  }
  return null;
}

async function validateChildArtifacts(result, request, artifactResolver, schemaRegistry) {
  for (const ref of result?.outputArtifactRefs ?? []) {
    if (
      !ref ||
      typeof ref !== "object" ||
      typeof ref.artifactId !== "string" ||
      typeof ref.schema !== "string" ||
      !DIGEST.test(ref.digest ?? "")
    )
      return "invalid child artifact reference";
    if (ref.sourceRunId && ref.sourceRunId !== request.childRunId)
      return "child artifact source run does not match invocation";
    if (ref.sourceOwner && ref.sourceOwner !== request.skill)
      return "child artifact source owner does not match invocation";
    if (ref.nativeArtifactId && !ref.nativeRunId) return "native artifact identity is incomplete";
    if (ref.fileDigest !== undefined && !DIGEST.test(ref.fileDigest))
      return "invalid child artifact file digest";
    if (ref.schema && schemaRegistry?.resolve) {
      try {
        const match = ref.schema.match(/^(.*)\/([0-9]+)$/);
        schemaRegistry.resolve(
          match ? match[1] : ref.schema,
          ref.schemaRevision ?? (match ? Number(match[2]) : undefined),
        );
      } catch {
        return "child artifact schema is not registered";
      }
    }
    if (ref.path) {
      if (!artifactResolver?.resolve) return "child artifact resolver is required";
      const resolved = await artifactResolver.resolve(ref.path, {
        expectedFileDigest: ref.fileDigest ?? ref.digest,
        expectedArtifactId: ref.sourceArtifactId ?? ref.artifactId,
        expectedOwner: ref.sourceOwner ?? request.skill,
        expectedSourceRunId: ref.sourceRunId ?? request.childRunId,
      });
      if (resolved?.status !== "resolved" || resolved.fileDigest !== (ref.fileDigest ?? ref.digest))
        return "child artifact could not be resolver-validated";
    }
  }
  return null;
}

export async function validateChildResult(
  result,
  request,
  { artifactResolver, schemaRegistry } = {},
) {
  const statuses = new Set(["completed", "failed", "blocked", "incomplete"]);
  if (!statuses.has(result?.status))
    return result?.status === "rejected" ? "rejected child status" : "unknown child status";
  if (result.childReceipt) {
    if (result.childReceipt.status !== result.status) return "child receipt status mismatch";
    if (!request.approval) return "invalid child receipt";
    const receipt = {
      schema: "csm-orchestrate-receipt/1",
      receiptId: "receipt-validation",
      runId: request.parentRunId,
      phaseId: request.phaseId,
      childReceipts: [result.childReceipt],
      approval: {
        approvalId: request.approval.approvalId,
        scope: request.approval.scope,
        approvedDigest: request.approval.approvedDigest,
        approvedAt: request.approval.approvedAt,
        expiresAt: request.approval.expiresAt,
        status: request.approval.status,
      },
      statuses: {
        route: "complete",
        child: result.status === "completed" ? "completed" : result.status,
        artifact: "none",
        verification: "unverified",
        parent: "active",
      },
      outcome: { status: "INCOMPLETE", accepted: false, acceptanceRefs: [] },
      idempotencyKey: request.retry.idempotencyKey,
    };
    if (!(await validSchema("csm-orchestrate-receipt/1", receipt))) return "invalid child receipt";
  }
  for (const item of result.evidence ?? []) {
    const evidence = {
      schema: item.acceptanceSignalId ? "csm-orchestrate-evidence/2" : "csm-orchestrate-evidence/1",
      ...item,
      source: {
        ...item.source,
        sourceRunId: item.source?.sourceRunId ?? item.runId,
      },
    };
    if (!(await validSchema(evidence.schema, evidence))) return "invalid child evidence";
  }
  const artifactError = await validateChildArtifacts(
    result,
    request,
    artifactResolver,
    schemaRegistry,
  );
  if (artifactError) return artifactError;
  return null;
}

export async function validateDurableTerminalRecords(records, request, resolvers = {}) {
  if (!Array.isArray(records)) return "terminal records must be an array";
  const statuses = new Set(["completed", "failed", "blocked", "incomplete"]);
  for (const record of records) {
    if (!record || typeof record !== "object" || Array.isArray(record))
      return "malformed durable terminal record";
    if (
      (record.childRunId !== undefined && record.childRunId !== request.childRunId) ||
      (record.runId !== undefined && record.runId !== request.childRunId) ||
      (record.childRunId === undefined && record.runId === undefined)
    )
      return "durable terminal record identity mismatch";
    if (!statuses.has(record.status) || !record.result || typeof record.result !== "object")
      return "malformed durable terminal record";
    if (record.result.status !== record.status) return "durable terminal status mismatch";
    const resultError = await validateChildResult(record.result, request, resolvers);
    if (resultError) return resultError;
    const identityError = childIdentityFailure(record.result, request);
    if (identityError) return identityError;
  }
  return null;
}

export function createHostInvocationAdapter({
  host,
  capabilities,
  artifactResolver,
  schemaRegistry,
  cursorStore = null,
  now = () => new Date(),
  terminalInvocations = new Map(),
  requireExecutableIdentity = false,
  consumedApprovals = new Set(),
  dispatchRefusal = null,
} = {}) {
  const manifest = Array.isArray(capabilities) ? capabilities : capabilities?.skills;
  const capabilityBySkill = new Map((manifest ?? []).map((item) => [item.skill, item]));
  return Object.freeze({
    async invoke(request, { signal, cursorId, dispatchIntentId } = {}) {
      try {
        await assertRequest(request, { requireExecutableIdentity });
      } catch (error) {
        return preDispatchFailure("blocked", "policy", "invalid-invocation", error.message);
      }
      const capability = capabilityBySkill.get(request.skill);
      if (!capability || request.skill === "csm-orchestrate")
        return preDispatchFailure(
          "blocked",
          "policy",
          "unauthorized-skill",
          "skill is not an authorized sibling",
        );
      if (request.skillDigest !== capability.digest)
        return preDispatchFailure(
          "blocked",
          "policy",
          "skill-digest-mismatch",
          "skill digest is not in the canonical capability manifest",
        );
      const key = request.retry.idempotencyKey;
      const expectedRequestDigest = requestDigest(request);
      const cacheTerminal = (response, state = "terminal") =>
        terminalInvocations.set(key, { response, state, requestDigest: expectedRequestDigest });
      const durableAttempt =
        typeof cursorStore?.loadChildAttemptByKey === "function"
          ? await cursorStore.loadChildAttemptByKey(key)
          : null;
      if (durableAttempt) {
        if (durableAttempt.requestDigest && durableAttempt.requestDigest !== expectedRequestDigest)
          return failure("rejected", "policy", "idempotency-conflict", "request digest changed");
        if (durableAttempt.state === "UNKNOWN")
          return failure(
            "incomplete",
            "incomplete",
            "reconciliation-required",
            "ambiguous child attempt requires reconciliation",
          );
        if (durableAttempt.state === "dispatched" && !durableAttempt.response) {
          const terminal = failure(
            "incomplete",
            "incomplete",
            "reconciliation-required",
            "child dispatch was interrupted before a terminal response was persisted",
          );
          try {
            await cursorStore.saveChildAttemptResult?.(
              durableAttempt.attemptId,
              terminal,
              "UNKNOWN",
            );
          } catch {}
          await cursorStore.recordReconciliation?.(request.childRunId, "UNKNOWN", {
            cause: "restart-after-dispatch",
            attemptId: durableAttempt.attemptId,
            requestDigest: expectedRequestDigest,
          });
          cacheTerminal(terminal, "UNKNOWN");
          return terminal;
        }
        if (durableAttempt.state === "terminal" && durableAttempt.response)
          if (!terminalInvocations.has(key)) return durableAttempt.response;
      }
      const local = terminalInvocations.get(key);
      if (local) {
        if (local.state === "UNKNOWN")
          return failure(
            "incomplete",
            "incomplete",
            "reconciliation-required",
            "ambiguous child attempt requires reconciliation",
          );
        return failure(
          "rejected",
          "policy",
          "duplicate-terminal-invocation",
          "terminal invocation already exists",
        );
      }
      const durableCursorId = cursorId ?? defaultCursorId(request);
      const refused = approvalRefusal(request, new Date(now()), consumedApprovals);
      if (refused) return refused;
      if (!host || typeof host.invokeSiblingSkill !== "function")
        return preDispatchFailure(
          "blocked",
          "transport",
          "unavailable-host",
          "host invocation API is unavailable",
        );
      const cancelled = cancelledRefusal(request, signal);
      if (cancelled) return cancelled;
      // Asked last, so that nothing is consumed when the route cannot start.
      const unstartable = dispatchRefusal?.(request);
      if (unstartable)
        return preDispatchFailure("blocked", "policy", unstartable.code, unstartable.message);
      const unclaimed = await claimApproval(request, {
        consumed: consumedApprovals,
        cursorStore,
        cursorId: durableCursorId,
      });
      if (unclaimed) return unclaimed;
      if (cursorStore && typeof cursorStore.recordIdempotency === "function") {
        try {
          await cursorStore.recordIdempotency(key, durableCursorId);
        } catch {
          return failure(
            "rejected",
            "policy",
            "duplicate-terminal-invocation",
            "terminal invocation already exists",
          );
        }
      }
      const controller = new AbortController();
      const attemptRecord = {
        attemptId: `attempt-${request.retry.idempotencyKey.replace(/[^a-z0-9-]/gi, "-")}-${request.retry.attempt}`,
        logicalKey: key,
        requestDigest: expectedRequestDigest,
        parentRunId: request.parentRunId,
        childRunId: request.childRunId,
        phaseId: request.phaseId,
        attempt: request.retry.attempt,
        capabilityDigest: request.skillDigest,
        contractDigest: storageDigest(request, "contractDigest"),
        handlerDigest: storageDigest(request, "handlerDigest"),
        receiptSchemaDigest: storageDigest(request, "receiptSchemaDigest"),
        evidenceSchemaDigest: storageDigest(request, "evidenceSchemaDigest"),
        configDigest: storageDigest(request, "effectiveConfigDigest"),
        sideEffectClass:
          request.sideEffectClass ?? ((request.sideEffects ?? []).join(",") || "read-only"),
        dispatchIntentId: dispatchIntentId ?? null,
      };
      const saveAttempt = (...args) => cursorStore?.saveChildAttemptResult?.(...args);
      const persistTerminal = async (response, state = "terminal") => {
        try {
          await saveAttempt(attemptRecord.attemptId, response, state);
          return response;
        } catch {
          const persisted = await cursorStore?.loadChildAttemptByKey?.(key);
          if (persisted?.state === "terminal" && persisted.response) return persisted.response;
          const unknown = failure(
            "incomplete",
            "incomplete",
            "reconciliation-required",
            "child response persistence failed after dispatch",
          );
          try {
            await saveAttempt(attemptRecord.attemptId, unknown, "UNKNOWN");
          } catch {}
          await cursorStore?.recordReconciliation?.(request.childRunId, "UNKNOWN", {
            cause: "terminal-persistence-failed",
            attemptId: attemptRecord.attemptId,
            requestDigest: expectedRequestDigest,
          });
          return unknown;
        }
      };
      if (typeof cursorStore?.beginChildAttempt === "function") {
        try {
          await cursorStore.beginChildAttempt(attemptRecord);
        } catch (error) {
          return failure(
            "rejected",
            "policy",
            error?.info?.conflict ? "idempotency-conflict" : "duplicate-terminal-invocation",
            error.message,
          );
        }
      }
      const hostInvocation = host.invokeSiblingSkill(request, { signal: controller.signal });
      Promise.resolve(hostInvocation).then(
        () => {},
        () => {},
      );
      const cancellation = new Promise((_, reject) => {
        signal?.addEventListener(
          "abort",
          () => {
            controller.abort();
            reject(Object.assign(new Error("invocation was cancelled"), { cancelled: true }));
          },
          { once: true },
        );
      });
      let timer;
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(Object.assign(new Error("child invocation timed out"), { timeout: true }));
        }, request.timeoutMs);
      });
      try {
        const result = await Promise.race([hostInvocation, timeout, cancellation]);
        clearTimeout(timer);
        const resultError = await validateChildResult(result, request, {
          artifactResolver,
          schemaRegistry,
        });
        if (resultError) {
          const terminal = failure("blocked", "policy", "invalid-child-result", resultError);
          const persisted = await persistTerminal(terminal);
          cacheTerminal(
            persisted,
            persisted.failure?.code === "reconciliation-required" ? "UNKNOWN" : "terminal",
          );
          return persisted;
        }
        const status = result.status;
        const identityError = childIdentityFailure(result, request);
        if (identityError) {
          const terminal = failure("blocked", "policy", "child-identity-mismatch", identityError);
          const persisted = await persistTerminal(terminal);
          cacheTerminal(
            persisted,
            persisted.failure?.code === "reconciliation-required" ? "UNKNOWN" : "terminal",
          );
          return persisted;
        }
        if (status === "failed" || status === "blocked") {
          const klass = FAILURE_CLASSES.includes(result.failure?.class)
            ? result.failure.class
            : "child";
          const terminal = {
            ...result,
            status,
            failure: {
              class: klass,
              code: result.failure?.code ?? "child-failed",
              message: result.failure?.message ?? "child invocation failed",
            },
          };
          const persisted = await persistTerminal(terminal);
          cacheTerminal(
            persisted,
            persisted.failure?.code === "reconciliation-required" ? "UNKNOWN" : "terminal",
          );
          return persisted;
        }
        if (status === "incomplete") {
          const terminal = {
            ...result,
            status: "incomplete",
            failure: {
              class: "incomplete",
              code: result.failure?.code ?? "child-incomplete",
              message: result.failure?.message ?? "child evidence is incomplete",
            },
          };
          const persisted = await persistTerminal(terminal);
          cacheTerminal(
            persisted,
            persisted.failure?.code === "reconciliation-required" ? "UNKNOWN" : "terminal",
          );
          return persisted;
        }
        const terminal = {
          ...result,
          status: "completed",
          outputArtifactRefs: result?.outputArtifactRefs ?? [],
          childReceipt: result?.childReceipt ?? null,
          evidence: result?.evidence ?? [],
          technical: result?.technical ?? null,
          functional: result?.functional ?? null,
        };
        const persisted = await persistTerminal(terminal);
        cacheTerminal(
          persisted,
          persisted.failure?.code === "reconciliation-required" ? "UNKNOWN" : "terminal",
        );
        return persisted;
      } catch (error) {
        clearTimeout(timer);
        if (error?.timeout || error?.cancelled) {
          // Honest-failure fix (cycle 4): a read-only child has no external
          // effects, so a post-dispatch timeout is unambiguous — return a typed
          // retryable failure instead of a permanent reconciliation block.
          // Side-effecting children keep the fail-closed reconciliation path.
          if (error?.timeout && attemptRecord.sideEffectClass === "read-only") {
            const retryable = failure(
              "failed",
              "timeout",
              "child-timeout",
              "read-only child invocation timed out; safe retry allowed",
            );
            await persistTerminal(retryable);
            return retryable;
          }
          const terminal = failure(
            "incomplete",
            error?.timeout ? "timeout" : "timeout",
            "reconciliation-required",
            error?.timeout
              ? "child invocation timed out after dispatch"
              : "child invocation was cancelled after dispatch",
          );
          await persistTerminal(terminal, "UNKNOWN");
          await cursorStore?.recordReconciliation?.(request.childRunId, "UNKNOWN", {
            cause: error?.timeout ? "timeout-after-dispatch" : "cancellation-after-dispatch",
            attemptId: attemptRecord.attemptId,
            requestDigest: expectedRequestDigest,
          });
          cacheTerminal(terminal, "UNKNOWN");
          return terminal;
        }
        if (attemptRecord.sideEffectClass !== "read-only") {
          const terminal = failure(
            "incomplete",
            "incomplete",
            "reconciliation-required",
            "side-effecting child failed after dispatch; reconcile before retry",
          );
          await persistTerminal(terminal, "UNKNOWN");
          await cursorStore?.recordReconciliation?.(request.childRunId, "UNKNOWN", {
            cause: "side-effect-failed-after-dispatch",
            attemptId: attemptRecord.attemptId,
            requestDigest: expectedRequestDigest,
          });
          cacheTerminal(terminal, "UNKNOWN");
          return terminal;
        }
        if (FAILURE_CLASSES.includes(error?.failureClass)) {
          const terminal = failure(
            "failed",
            error.failureClass,
            error.code ?? `${error.failureClass}-failed`,
            error.message ?? `${error.failureClass} failure`,
          );
          const persisted = await persistTerminal(terminal);
          cacheTerminal(
            persisted,
            persisted.failure?.code === "reconciliation-required" ? "UNKNOWN" : "terminal",
          );
          return persisted;
        }
        const terminal = failure(
          "failed",
          "transport",
          "transport-failed",
          error?.message ?? "host transport failed",
        );
        const persisted = await persistTerminal(terminal);
        cacheTerminal(
          persisted,
          persisted.failure?.code === "reconciliation-required" ? "UNKNOWN" : "terminal",
        );
        return persisted;
      }
    },
    async invokeReview(request) {
      if (!host || typeof host.invokeReview !== "function")
        return failure(
          "blocked",
          "transport",
          "unavailable-review-host",
          "host review API is unavailable",
        );
      let result;
      try {
        result = await raceDeadline(
          host.invokeReview(Object.freeze({ ...request, status: "ready" })),
          request.timeoutMs || 30_000,
          "review-timeout",
        );
      } catch (error) {
        if (!error?.timeout) throw error;
        return failure("blocked", "timeout", "review-timeout", "review invocation timed out");
      }
      const review = result?.review;
      const receipt = result?.reviewReceipt;
      const artifact = result?.reviewArtifact;
      const failures = validateReviewProvenance(review, request.parentRunId);
      if (review?.runId !== request.parentRunId || review?.phaseId !== request.phaseId)
        failures.push("host review is not bound to the requested parent phase");
      if (review?.provenance?.approval?.edgeId !== request.edgeId)
        failures.push("host review approval is not bound to the requested edge");
      if (
        !receipt ||
        !artifact ||
        review?.provenance?.receipt?.artifactId !== receipt.artifactId ||
        review?.provenance?.receipt?.digest !== receipt.digest ||
        review?.provenance?.artifact?.artifactId !== artifact.artifactId ||
        review?.provenance?.artifact?.digest !== artifact.digest
      )
        failures.push("host review receipt and artifact records are not bound to provenance");
      for (const record of [receipt, artifact]) {
        if (
          !record?.owner ||
          record.owner !== review?.provenance?.owner ||
          record.runId !== review?.provenance?.reviewerChildRunId ||
          !record.artifactId ||
          !record.schema ||
          !record.digest ||
          !record.path ||
          !record.resolution
        ) {
          failures.push("host review record identity is incomplete");
        }
      }
      if (review?.status === "ACCEPTED") {
        const contextual = validateInjectedFinalReview({
          review,
          runId: request.parentRunId,
          phaseResults: request.phaseResults,
          evidence: request.evidence,
        });
        failures.push(...contextual.failures);
      }
      if (failures.length)
        return failure("blocked", "policy", "invalid-review-provenance", failures.join("; "));
      const artifactRoot = request.artifactRoot;
      if (!artifactRoot || typeof artifactRoot !== "string")
        return failure(
          "blocked",
          "policy",
          "review-artifact-root-required",
          "host review persistence requires a review artifact root",
        );
      const reviewerChildRunId = review.provenance.reviewerChildRunId;
      const reviewerId = review.provenance.owner;
      const inputDigest = digest({
        parentRunId: request.parentRunId,
        phaseId: request.phaseId,
        edgeId: request.edgeId,
        reviewId: review.reviewId,
      });
      let persisted;
      try {
        persisted = await persistReviewRecords({
          artifactRoot,
          review: { ...review, inputDigest },
          reviewArtifact: { ...artifact, runId: reviewerChildRunId, owner: reviewerId },
          reviewerChildRunId,
          reviewerId,
          inputDigest,
        });
      } catch (error) {
        return failure(
          "blocked",
          "policy",
          "review-persistence-failed",
          error?.message ?? "review record persistence failed",
        );
      }
      return {
        status: "completed",
        review: persisted.review,
        reviewArtifactRefs: buildReviewArtifactRefs({ artifactRoot, persisted }),
      };
    },
  });
}

export { FAILURE_CLASSES };

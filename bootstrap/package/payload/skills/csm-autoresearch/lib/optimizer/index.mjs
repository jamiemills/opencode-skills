"use strict";

import { lstat } from "node:fs/promises";
import { posix } from "node:path";
import { performance } from "node:perf_hooks";
import {
  artifactPaths,
  locateArtifactPaths,
  AppendOnlyLedger,
  atomicJson,
  evidenceHash,
  hash,
  redact,
  validateReport,
} from "../ledger/index.mjs";
import { readDurableBytes, readDurableJson } from "../../../../lib/durable-json/index.mjs";
import {
  createArtifactDescriptor,
  createArtifactEnvelope,
  digestBytes,
  validateProducerArtifacts,
} from "../artifacts/index.mjs";

const finiteMetrics = (metrics) =>
  metrics &&
  Object.values(metrics).every((value) => typeof value === "number" && Number.isFinite(value));
const TERMINAL_BLOCKED = new Set(["sandbox_unavailable", "blocked", "policy_violation"]);
const HASH = /^sha256:[a-f0-9]{64}$/;

function validatePolicy(policy) {
  if (!policy || typeof policy !== "object" || Array.isArray(policy))
    throw new TypeError("policy must be an object");
  if (policy.format !== "csm-autoresearch-policy/1") throw new TypeError("invalid policy format");
  if (!["target", "hill-climb"].includes(policy.mode)) throw new TypeError("invalid policy mode");
  if (!Array.isArray(policy.hardGates) || policy.hardGates.length === 0)
    throw new TypeError("policy hardGates are required");
  if (!policy.population || typeof policy.population.enabled !== "boolean")
    throw new TypeError("policy population is required");
  if (
    !policy.execution ||
    policy.execution.network !== "disabled" ||
    policy.execution.credentials !== "none" ||
    policy.execution.evaluatorAssets !== "isolated"
  )
    throw new TypeError(
      "policy execution must be networkless, credentialless, and evaluator-isolated",
    );
  if (
    !["trusted-in-process", "snapshot-process", "verified-sandbox"].includes(
      policy.execution.isolation,
    )
  )
    throw new TypeError("unsupported policy isolation");
  if (policy.mode === "target" && (!policy.target || typeof policy.target.value !== "number"))
    throw new TypeError("target policy requires a numeric target");
  return policy;
}

function validateContract(contract) {
  if (
    !contract ||
    typeof contract !== "object" ||
    !contract.runId ||
    !contract.source ||
    !contract.metric ||
    !contract.budget
  )
    throw new TypeError("invalid run contract");
  if (!HASH.test(contract.source.sourceHash ?? ""))
    throw new TypeError("invalid contract source hash");
  if (
    !Number.isInteger(contract.budget.maxTrials) ||
    !Number.isInteger(contract.budget.maxProposals)
  )
    throw new TypeError("invalid contract budget");
  const { timeoutMs, maxCost } = contract.budget;
  if (timeoutMs !== undefined && !(Number.isInteger(timeoutMs) && timeoutMs > 0))
    throw new TypeError("invalid contract budget timeoutMs");
  // Evaluators report no cost, so a declared cost ceiling could only be ignored.
  if (maxCost !== undefined)
    throw new TypeError("contract budget maxCost cannot be enforced; remove it");
  validatePolicy(contract.policy);
  if (
    typeof contract.runId !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(contract.runId)
  )
    throw new TypeError("runId must be a canonical path-safe identifier");
  return contract;
}
function better(value, incumbent, direction, margin = 0) {
  return direction === "minimize" ? value < incumbent - margin : value > incumbent + margin;
}
function targetPassed(value, target) {
  return {
    "<": value < target.value,
    "<=": value <= target.value,
    ">": value > target.value,
    ">=": value >= target.value,
    "=": Math.abs(value - target.value) <= (target.tolerance ?? 0),
  }[target.operator];
}

function evaluateHardGates(result, gates = [], context = {}) {
  const failed = [];
  for (const gate of gates) {
    let passed = false;
    if (gate.kind === "valid")
      passed = result.status === "ok" && result.valid === true && finiteMetrics(result.metrics);
    else if (gate.kind === "hidden-validation")
      passed =
        context.heldOut?.status === "ok" &&
        context.heldOut.valid === true &&
        finiteMetrics(context.heldOut.metrics);
    else if (typeof context.gates?.[gate.id] === "boolean") passed = context.gates[gate.id];
    else passed = result.gates?.[gate.id] === true;
    if (!passed) failed.push(gate.id);
  }
  return { passed: failed.length === 0, failed };
}

function containedPath(value) {
  if (typeof value !== "string" || value.length === 0) return null;
  const path = posix.normalize(value.replaceAll("\\", "/")).replace(/\/+$/, "");
  return path.startsWith("/") || path === ".." || path.startsWith("../") ? null : path;
}

// Checks what a candidate declares about its own change. A candidate that
// declares nothing is bounded by the provider, not here.
function outsideMutationBoundary(candidate, mutation) {
  if (!mutation) return false;
  const allowed = (mutation.allowedPaths ?? []).map(containedPath).filter(Boolean);
  const changed = [...(candidate.changedPaths ?? []), ...(candidate.paths ?? [])];
  const escapes = changed.some((value) => {
    const path = containedPath(value);
    // "." is the whole workspace; containedPath has already refused an escape.
    return (
      !path || !allowed.some((base) => base === "." || path === base || path.startsWith(`${base}/`))
    );
  });
  const declared = candidate.changedBytes;
  // A size that cannot be compared with the limit cannot be shown to be within it.
  if (declared !== undefined && !(Number.isInteger(declared) && declared >= 0)) return true;
  const bytes = Math.max(
    declared ?? 0,
    typeof candidate.diff === "string" ? Buffer.byteLength(candidate.diff) : 0,
  );
  return escapes || (mutation.maxChangedBytes !== undefined && bytes > mutation.maxChangedBytes);
}

async function establishBaseline({
  evaluate,
  baseline = { id: "baseline", parentId: null },
  ledger,
}) {
  const result = await evaluate(baseline, { partition: "training", baseline: true });
  if (TERMINAL_BLOCKED.has(result?.status)) return { ...baseline, result };
  if (result?.status !== "ok" || !finiteMetrics(result.metrics))
    throw new Error("baseline failed deterministic evaluation");
  await ledger?.append("baseline", {
    candidateId: baseline.id,
    parentId: null,
    decision: "keep",
    payload: { metrics: result.metrics, status: result.status },
  });
  return { ...baseline, result };
}

async function optimize(options) {
  const {
    contract,
    policy: executionPolicy,
    evaluate,
    candidates = [],
    ledgerRoot = ".agents/autoresearch",
    now = new Date(),
    retryLimit = 0,
  } = options;
  validateContract(contract);
  const contractPolicy = validatePolicy(contract.policy);
  if (executionPolicy !== undefined) validatePolicy(executionPolicy);
  const suppliedPolicyHash = options.policyHash;
  const contractPolicyHash = hash(contractPolicy);
  if (suppliedPolicyHash !== undefined && suppliedPolicyHash !== contractPolicyHash)
    throw new Error("execution policy hash mismatch");
  if (executionPolicy !== undefined && hash(executionPolicy) !== contractPolicyHash)
    throw new Error("execution policy mismatch");
  const policy = contractPolicy;
  if (typeof evaluate !== "function") throw new TypeError("evaluate is required");
  const date = now.toISOString().slice(0, 10);
  let paths = artifactPaths(ledgerRoot, contract.runId, date);
  const provenance = {
    contractHash: options.contractHash ?? hash(contract),
    evaluatorHash: options.evaluatorHash ?? hash("deterministic-evaluator"),
    environmentHash: options.environmentHash ?? hash("deterministic-environment"),
    policyHash: contractPolicyHash,
  };
  for (const [name, value] of Object.entries(provenance)) evidenceHash(value, name);
  let ledger;
  let lease;
  for (;;) {
    ledger = new AppendOnlyLedger(paths.ledger, { runId: contract.runId, provenance });
    lease = await ledger.acquireRunLease();
    // The run may have started on an earlier date. Look once our lock is visible,
    // and move to the earlier run's lock if there is one.
    const located = await locateArtifactPaths(ledgerRoot, contract.runId, date);
    if (located.ledger === paths.ledger) break;
    await ledger.releaseRunLease(lease);
    paths = located;
  }
  try {
    const previous = await ledger.open();
    const terminalStatuses = new Set([
      "stopped",
      "completed",
      "blocked",
      "approval_pending",
      "promoted",
      "rolled_back",
    ]);
    let existingReport;
    try {
      existingReport = await readDurableJson(paths.report);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    if (existingReport?.runId !== undefined && existingReport.runId !== contract.runId)
      throw new Error("refusing report collision with another run");
    // The manifest is written before the report, so the report commits the run.
    // A report without a manifest was never committed and is rebuilt.
    const committed =
      terminalStatuses.has(existingReport?.status) &&
      (await lstat(paths.manifest).then(
        () => true,
        (error) => {
          if (error.code === "ENOENT") return false;
          throw error;
        },
      ));
    if (committed) {
      const persisted = await validateProducerArtifacts({
        ledgerPath: paths.ledger,
        reportPath: paths.report,
        manifestPath: paths.manifest,
        runId: contract.runId,
      });
      return {
        report: persisted.report,
        manifest: persisted.manifest,
        paths,
        incumbent: null,
        reportPersisted: false,
      };
    }
    await ledger.append("intake", { payload: { mode: policy.mode, resumed: previous.length > 0 } });
    const metric = contract.metric;
    const baselineRecord = previous.find((record) => record.event === "baseline");
    const previousBlocked = previous.toReversed().find((record) => record.event === "blocked");
    const persist = async (report, incumbent) => {
      if (report.status !== "blocked") validateReport(report, contract.runId);
      const manifest = {
        format: "csm-autoresearch-manifest/1",
        runId: contract.runId,
        nativeRunId: contract.runId,
        runHash: hash(report),
        ledger: paths.ledger.replace(/^\//, ""),
        report: paths.report.replace(/^\//, ""),
        redacted: true,
      };
      const createdAt = now.toISOString();
      const ledgerBytes = await readDurableBytes(paths.ledger);
      const ledgerDescriptor = createArtifactDescriptor({
        runId: contract.runId,
        kind: "autoresearch-ledger",
        digest: digestBytes(ledgerBytes),
        location: paths.ledger.replace(/^\//, ""),
        contentType: "application/jsonl",
        lifecycleStatus: report.status === "blocked" ? "blocked" : "completed",
        createdAt,
      });
      const reportDescriptor = createArtifactDescriptor({
        runId: contract.runId,
        kind: "autoresearch-report",
        digest: digestBytes(Buffer.from(`${JSON.stringify(report, null, 2)}\n`)),
        location: paths.report.replace(/^\//, ""),
        contentType: "application/json",
        lifecycleStatus: report.status === "blocked" ? "blocked" : "completed",
        createdAt,
        sourceArtifactIds: [ledgerDescriptor.artifact.artifactId],
      });
      manifest.artifactDescriptors = [ledgerDescriptor, reportDescriptor];
      manifest.envelope = createArtifactEnvelope(reportDescriptor, {
        nativeRunId: contract.runId,
        startedAt: createdAt,
        endedAt: createdAt,
        sourceDigests: Object.values(provenance),
      });
      let reportPersisted = true;
      try {
        const existing = await readDurableJson(paths.report);
        if (existing.runId !== contract.runId)
          throw new Error("refusing report collision with another run");
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      if (committed) reportPersisted = false;
      if (reportPersisted) {
        await atomicJson(paths.manifest, manifest);
        await atomicJson(paths.report, report);
        await validateProducerArtifacts({
          ledgerPath: paths.ledger,
          reportPath: paths.report,
          manifestPath: paths.manifest,
          runId: contract.runId,
        });
      }
      return { report, manifest, paths, incumbent, reportPersisted };
    };
    const decisions = previous.filter((record) =>
      ["decision", "quarantine"].includes(record.event),
    );
    const trials = [];
    const failedGateIds = [];
    const addTrial = (trial, failed, diagnostics = []) => {
      trials.push({ ...trial, diagnostics: [...failed, ...diagnostics] });
      failedGateIds.push(...failed);
    };
    for (const record of decisions)
      addTrial(
        {
          candidateId: record.candidateId,
          status: record.payload?.status ?? "quarantine",
          decision: record.decision,
          metrics: record.payload?.metrics,
        },
        record.payload?.gates?.failed ??
          (record.event === "quarantine" ? ["anomaly_or_invalid_metrics"] : []),
        record.payload?.diagnostics,
      );
    const blockedReport = async (result, candidateId) => {
      const status = result?.status ?? "blocked";
      const diagnostics = result?.diagnostics ?? ["terminal blocked evaluation"];
      await ledger.append("blocked", {
        ...(candidateId === undefined ? {} : { candidateId }),
        decision: "blocked",
        payload: { status, diagnostics, terminal: true },
      });
      const measured = baselineRecord?.payload?.metrics ?? baselineMetrics;
      // With no measured baseline, the blocked result is the baseline's own.
      const baselineStatus = measured ? "ok" : status;
      return await persist(
        redact({
          // report/1 can only say the baseline was "ok"; /2 carries the real status.
          format: `csm-autoresearch-report/${measured ? 1 : 2}`,
          runId: contract.runId,
          status: "blocked",
          mode: policy.mode,
          sourceMode: contract.source.mode,
          baseline: { metrics: measured ?? {}, status: baselineStatus },
          trials:
            candidateId === undefined
              ? trials
              : [...trials, { candidateId, status, decision: "blocked", diagnostics }],
          gates: {
            hardPassed: false,
            failed: [...(measured ? [] : ["baseline_not_run"]), ...failedGateIds, ...diagnostics],
          },
          artifactRefs: [paths.ledger, paths.manifest].map((path) => path.replace(/^\//, "")),
        }),
        null,
      );
    };
    let baselineMetrics;
    if (previousBlocked)
      return await blockedReport(previousBlocked.payload, previousBlocked.candidateId);
    const baseline = baselineRecord
      ? {
          ...(options.baseline ?? { id: baselineRecord.candidateId }),
          result: {
            status: baselineRecord.payload.status,
            valid: true,
            metrics: baselineRecord.payload.metrics,
          },
        }
      : await establishBaseline({ evaluate, ledger, baseline: options.baseline });
    if (TERMINAL_BLOCKED.has(baseline.result?.status))
      return await blockedReport(baseline.result, baseline.id);
    baselineMetrics = baseline.result.metrics;
    const candidateById = new Map([
      [(options.baseline ?? baseline).id, options.baseline ?? baseline],
      ...candidates.map((candidate) => [candidate.id, candidate]),
    ]);
    const lastKeep = decisions
      .toReversed()
      .find((record) => record.event === "decision" && record.decision === "keep");
    // The incumbent holds its training result: challengers are compared on the
    // same partition, and a resumed run rebuilds exactly what it had.
    let incumbent = lastKeep
      ? {
          ...(candidateById.get(lastKeep.candidateId) ?? {
            id: lastKeep.candidateId,
            parentId: lastKeep.parentId,
          }),
          result: {
            status: lastKeep.payload.status,
            valid: true,
            metrics: lastKeep.payload.metrics,
          },
        }
      : baseline;
    if (Object.values(incumbent.result.metrics).some((value) => typeof value !== "number"))
      throw new Error("recorded incumbent metrics are not numeric; refusing to resume");
    const maxTrials = contract.budget.maxTrials;
    const timeBudget = contract.budget.timeoutMs ?? Infinity;
    const margin = options.margin ?? policy.margin ?? 0;
    const recordedIds = (events) =>
      new Set(previous.filter((record) => events.includes(record.event)).map((r) => r.candidateId));
    const decided = recordedIds(["decision", "quarantine"]);
    const proposed = recordedIds(["proposal"]);
    const priorStop = previous.toReversed().find((record) => record.event === "stopped");
    const reached =
      priorStop?.payload?.status === "completed" || (policy.mode === "target" && Boolean(lastKeep));
    let status = reached ? "completed" : "stopped";
    let limit;
    // Cumulative across resumes. Records written before spentMs count as 0.
    let spent = previous.reduce((most, record) => Math.max(most, record.payload?.spentMs ?? 0), 0);
    let proposals = proposed.size;
    for (const candidate of reached ? [] : candidates) {
      const exclude = (excluded, extra = {}) =>
        ledger.append("screen", {
          candidateId: candidate.id,
          parentId: candidate.parentId ?? null,
          decision: "reject",
          payload: { excluded, ...extra },
        });
      if (decided.has(candidate.id)) {
        await exclude("already_recorded", { resumed: previous.length > 0 });
        continue;
      }
      // Proposed but never decided (crash or thrown validator): evaluate again
      // without spending a second proposal.
      const interrupted = proposed.has(candidate.id);
      const exhausted =
        !interrupted && proposals >= contract.budget.maxProposals
          ? "proposal_budget"
          : trials.length >= maxTrials
            ? "trial_budget"
            : spent >= timeBudget
              ? "time_budget"
              : undefined;
      if (exhausted) {
        limit = exhausted;
        await exclude(exhausted);
        continue;
      }
      const parentId = candidate.parentId ?? incumbent.id;
      if (!interrupted) {
        proposals++;
        proposed.add(candidate.id);
        await ledger.append("proposal", {
          candidateId: candidate.id,
          parentId,
          payload: { trial: trials.length + 1 },
        });
      }
      const decide = async (event, decision, payload, failed, extra = {}) => {
        await ledger.append(event, {
          candidateId: candidate.id,
          parentId,
          decision,
          payload: { ...payload, spentMs: spent },
        });
        decided.add(candidate.id);
        addTrial(
          { candidateId: candidate.id, status: payload.status, decision, ...extra },
          failed,
          payload.diagnostics,
        );
      };
      if (outsideMutationBoundary(candidate, contract.mutation)) {
        const failed = ["mutation_boundary"];
        await decide(
          "decision",
          "reject",
          { status: "policy_violation", gates: { passed: false, failed } },
          failed,
        );
        continue;
      }
      const timed = async (call) => {
        const started = performance.now();
        try {
          return await call();
        } finally {
          spent += performance.now() - started;
        }
      };
      let result;
      let attempts = 0;
      while (attempts <= retryLimit) {
        attempts++;
        await ledger.append("evaluation", {
          candidateId: candidate.id,
          parentId,
          payload: { attempt: attempts, partition: "training" },
        });
        try {
          result = await timed(() =>
            evaluate(candidate, { partition: "training", attempt: attempts, parentId }),
          );
        } catch (error) {
          result = { status: "failed", valid: false, diagnostics: [String(error.message)] };
        }
        if (result?.status === "ok" || attempts > retryLimit) break;
      }
      if (TERMINAL_BLOCKED.has(result?.status)) return await blockedReport(result, candidate.id);
      const diagnostics = result?.diagnostics?.length ? result.diagnostics : undefined;
      const anomalous =
        !result ||
        !finiteMetrics(result.metrics) ||
        ["timed_out", "resource_exhausted", "protocol_error"].includes(result.status);
      if (anomalous) {
        await decide(
          "quarantine",
          "quarantine",
          { status: result?.status ?? "anomaly", attempts, diagnostics },
          ["anomaly_or_invalid_metrics"],
        );
        continue;
      }
      const visibleGates = (policy.hardGates ?? []).filter(
        (gate) => gate.kind !== "hidden-validation",
      );
      const gates = evaluateHardGates(result, visibleGates, { gates: result.gates });
      let heldOut;
      const needsHeldOut = (policy.hardGates ?? []).some(
        (gate) => gate.kind === "hidden-validation",
      );
      if (gates.passed && (needsHeldOut || options.validate)) {
        if (typeof options.validate !== "function")
          throw new Error("hidden validation is required");
        try {
          heldOut = await timed(() =>
            options.validate(candidate, { partition: "held-out", parentId }),
          );
        } catch (error) {
          // No decision follows, so record the time here or a resume would not count it.
          // A failed write must not replace the validator's error.
          await ledger
            .append("validation", {
              candidateId: candidate.id,
              parentId,
              payload: { partition: "held-out", status: "threw", spentMs: spent },
            })
            .catch(() => {});
          throw error;
        }
        if (TERMINAL_BLOCKED.has(heldOut?.status))
          return await blockedReport(heldOut, candidate.id);
        await ledger.append("validation", {
          candidateId: candidate.id,
          parentId,
          payload: { partition: "held-out", status: heldOut.status, metrics: heldOut.metrics },
        });
      }
      const hiddenGates = evaluateHardGates(
        result,
        (policy.hardGates ?? []).filter((gate) => gate.kind === "hidden-validation"),
        { heldOut },
      );
      // A held-out check the caller supplied rejects even when no gate declares it.
      const heldOutRejected =
        Boolean(heldOut) &&
        !(heldOut.status === "ok" && heldOut.valid === true && finiteMetrics(heldOut.metrics));
      const undeclaredHeldOutFailed = heldOutRejected && !needsHeldOut;
      const allGates = gates.passed && hiddenGates.passed && !heldOutRejected;
      const value = result.metrics[metric.name];
      const meetsTarget = policy.mode === "target" && targetPassed(value, policy.target);
      // A target reached only on the training partition has not been reached.
      const heldOutMissed =
        meetsTarget && heldOut && !targetPassed(heldOut.metrics?.[metric.name], policy.target);
      const wins =
        allGates &&
        (policy.mode === "target"
          ? meetsTarget && !heldOutMissed
          : better(value, incumbent.result.metrics[metric.name], metric.direction, margin));
      const decision = wins ? "keep" : "reject";
      if (wins) incumbent = { ...candidate, result };
      const failedGates = [
        ...gates.failed,
        ...hiddenGates.failed,
        ...(undeclaredHeldOutFailed ? ["held_out_validation"] : []),
      ];
      const notes = [
        ...(heldOutMissed ? ["held-out target not met"] : []),
        ...(undeclaredHeldOutFailed
          ? [`held-out validation rejected the candidate (status ${heldOut.status})`]
          : []),
      ];
      await decide(
        "decision",
        decision,
        {
          status: result.status,
          metrics: result.metrics,
          heldOut: heldOut
            ? { status: heldOut.status, valid: heldOut.valid, metrics: heldOut.metrics }
            : undefined,
          gates: { passed: allGates, failed: failedGates },
          diagnostics: notes.length ? [...(diagnostics ?? []), ...notes] : diagnostics,
          attempts,
          runHash: hash({ candidate, result }),
          trialHash: hash({ candidate, result, parentId }),
          parentHash: hash(parentId),
        },
        failedGates,
        { metrics: result.metrics },
      );
      if (policy.mode === "target" && wins) {
        status = "completed";
        break;
      }
    }
    // Anything proposed and still undecided must stay visible in the report.
    for (const candidateId of proposed) {
      if (decided.has(candidateId)) continue;
      const failed = ["proposed_but_never_decided"];
      await ledger.append("quarantine", {
        candidateId,
        decision: "quarantine",
        payload: { status: "interrupted", gates: { passed: false, failed }, spentMs: spent },
      });
      addTrial({ candidateId, status: "interrupted", decision: "quarantine" }, failed);
    }
    const stopReason =
      status === "completed"
        ? "target_reached"
        : (limit ?? (trials.length >= maxTrials ? "trial_budget" : "candidates_exhausted"));
    await ledger.append("stopped", {
      decision: "pending",
      payload: { reason: stopReason, status, trials: trials.length },
    });
    const report = redact({
      format: "csm-autoresearch-report/1",
      runId: contract.runId,
      status,
      mode: policy.mode,
      sourceMode: contract.source.mode,
      baseline: { metrics: baseline.result.metrics, status: "ok" },
      trials,
      gates: { hardPassed: failedGateIds.length === 0, failed: failedGateIds },
      artifactRefs: [paths.ledger, paths.manifest].map((path) => path.replace(/^\//, "")),
    });
    validateReport(report, contract.runId);
    return await persist(report, incumbent);
  } finally {
    await ledger.releaseRunLease(lease);
  }
}

export {
  establishBaseline,
  evaluateHardGates,
  better,
  targetPassed,
  optimize,
  validateContract,
  validatePolicy,
};

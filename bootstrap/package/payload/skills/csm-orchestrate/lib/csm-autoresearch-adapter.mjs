"use strict";

import { digest } from "../../../lib/schema-runtime/index.mjs";
import { createHostIsolationVerifier } from "./docker-worker-provider.mjs";
import { PROVIDER_ATTESTATION_EVIDENCE_KIND } from "./skill-executor-preflight.mjs";
import { createHash } from "node:crypto";
import { isAbsolute, relative, resolve } from "node:path";
import { optimize } from "../../csm-autoresearch/lib/optimizer/index.mjs";
import { hash } from "../../csm-autoresearch/lib/ledger/index.mjs";
import { promote, rollback } from "../../csm-autoresearch/lib/population/index.mjs";
import { sharedRunId } from "../../csm-autoresearch/lib/artifacts/index.mjs";
import { readFile } from "node:fs/promises";
import { assertNoSymlinkComponents } from "../../../lib/durable-json/index.mjs";
import { validateProducerArtifacts } from "../../csm-autoresearch/lib/artifacts/index.mjs";
import { createArtifactDescriptor } from "../../csm-autoresearch/lib/artifacts/index.mjs";

const HASH = /^sha256:[a-f0-9]{64}$/;
const NATIVE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

// T010 follow-up: the evaluator-request contract caps requestId/runId at 100
// chars. Node-scoped child identities are longer, so bound them with a digest
// suffix rather than emitting a contract-invalid id.
const boundedId = (value, max = 100) => {
  const text = String(value ?? "");
  if (text.length <= max) return text;
  const suffix = createHash("sha256").update(text).digest("hex").slice(0, 12);
  return `${text.slice(0, max - suffix.length - 1)}-${suffix}`;
};

const failure = (code, message) => ({ class: "policy", code, message });

const isPlainObject = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function receipt(context, status = "completed") {
  const body = {
    schema: "csm-orchestrate-child-receipt/1",
    receiptId: `receipt-${context.runId.slice(4)}-${context.attempt}`,
    runId: context.runId,
    owner: "csm-autoresearch",
    attempt: context.attempt,
    status,
  };
  return { ...body, digest: digest(body) };
}

function artifactRef({ context, native, descriptor, path, value }) {
  const name = descriptor.artifact.kind.replace(/^autoresearch-/, "");
  const body = {
    artifactId: descriptor.artifact.artifactId,
    evidenceId: `ev-${descriptor.artifact.artifactId.slice(4)}`,
    name,
    kind: "artifact",
    schema: descriptor.schema,
    schemaRevision: 1,
    runId: context.runId,
    owner: "csm-autoresearch",
    bytes: Buffer.byteLength(JSON.stringify(value)),
    value,
    path,
    resolution: "resolver-required",
    sourceOwner: "csm-autoresearch",
    sourceArtifactId: descriptor.artifact.artifactId,
    sourceRunId: context.runId,
    nativeRunId: native,
    nativeArtifactId: descriptor.artifact.artifactId,
    fileDigest: descriptor.artifact.digest,
  };
  return { ...body, digest: digest(body) };
}

function assertHash(value, name) {
  if (!HASH.test(value ?? "") || /^sha256:0{64}$/.test(value))
    throw new TypeError(`${name} must be an evidence-bound sha256 hash`);
}

function assertContext(context) {
  if (!context?.runId || context.owner !== "csm-autoresearch")
    throw new TypeError("autoresearch child context is required");
}

function providerFor(providers, mode) {
  const provider = providers?.[mode] ?? (providers?.mode === mode ? providers : null);
  if (!provider || typeof provider.evaluate !== "function" || provider.mode !== mode)
    throw Object.assign(new Error(`${mode} provider is not injected`), {
      code: "provider-required",
    });
  return provider;
}

// T001 (N1): a self-provided verified-sandbox claim must be host-anchored, not
// justified by a caller-supplied closure. Bind the provider's host-owned
// attestation verifier (`provider.verifySandboxAttestation`) into a *branded*
// verifier at report-construction time; the isolation gate only accepts a
// branded verifier, so `verify: () => true` can never admit the claim. The
// execute path still re-verifies the live attestation and fails closed when it
// is absent or invalid.
function providerAttestationEvidence(provider) {
  const attestation = provider?.sandboxAttestation;
  if (!attestation || typeof attestation !== "object") return null;
  if (typeof provider.verifySandboxAttestation !== "function") return null;
  const policy = provider.policy ?? {};
  const controls = {
    network: policy.network,
    mounts: Array.isArray(policy.mounts) ? policy.mounts : [],
    evaluatorAssets: policy.evaluatorAssets,
    credentials: policy.credentials,
    limits: policy.limits ?? {},
  };
  return {
    kind: PROVIDER_ATTESTATION_EVIDENCE_KIND,
    provider: provider.sandboxProvider ?? provider.provider ?? null,
    digest: digest(attestation),
    payload: attestation,
    verify: createHostIsolationVerifier(
      (payload) => provider.verifySandboxAttestation(payload, controls) === true,
    ),
  };
}

// T004: mode-aware effective isolation. The generated route executes each
// candidate in its own host-attested Docker sandbox (self-provided); the
// trusted-local/registered routes are trusted in-process and must NOT be refused
// by the static verified-sandbox capability declaration.
export function autoresearchEffectiveIsolation(mode, provider = null) {
  if (mode === "generated")
    return {
      isolation: "verified-sandbox",
      required: "verified-sandbox",
      attestation: "required",
      selfProvided: true,
      // The execute path enforces host attestation and fails closed; the gate
      // only refuses when satisfaction is provably absent.
      satisfiable: provider?.sandboxAttestation ? true : null,
      provider: provider?.sandboxProvider ?? provider?.provider ?? "docker",
      evidence: providerAttestationEvidence(provider),
    };
  if (mode === "trusted-local" || mode === "registered")
    return {
      isolation: "trusted-in-process",
      required: "trusted-in-process",
      attestation: "none",
      selfProvided: true,
      provider: null,
    };
  return {
    isolation: "unknown",
    required: "unknown",
    reason: `unsupported autoresearch source mode ${String(mode)}`,
  };
}

async function nativeArtifacts(result, native, boundSharedRunId, context, artifactRoot) {
  const { paths } = result;
  const root = resolve(artifactRoot);
  // Containment is judged on the paths as the producer wrote them: the manifest
  // records those spellings, so resolving a system link (macOS /var) here would
  // no longer match it. Symlinks a user can control are refused outright.
  const contained = async (path) => {
    const relativePath = relative(root, resolve(path));
    if (relativePath.startsWith("..") || isAbsolute(relativePath))
      throw new TypeError("autoresearch artifact path is not contained");
    await assertNoSymlinkComponents(path, { root });
    return path;
  };
  const ledgerPath = await contained(paths.ledger);
  const reportPath = await contained(paths.report);
  const manifestPath = await contained(paths.manifest);
  const { manifest, report } = await validateProducerArtifacts({
    ledgerPath,
    reportPath,
    manifestPath,
    nativeRunId: native,
  });
  const reportDescriptor = manifest.artifactDescriptors.find(
    (descriptor) => descriptor.artifact.kind === "autoresearch-report",
  );
  const ledgerDescriptor = manifest.artifactDescriptors.find(
    (descriptor) => descriptor.artifact.kind === "autoresearch-ledger",
  );
  const manifestBytes = await readFile(manifestPath);
  const manifestDescriptor = createArtifactDescriptor({
    nativeRunId: native,
    kind: "autoresearch-manifest",
    digest: `sha256:${createHash("sha256").update(manifestBytes).digest("hex")}`,
    location: resolve(manifestPath).replace(/^\//, ""),
    contentType: "application/json",
    lifecycleStatus: report.status === "blocked" ? "blocked" : "completed",
    createdAt: new Date().toISOString(),
    sourceArtifactIds: [reportDescriptor.artifact.artifactId],
  });
  const envelope = manifest.envelope;
  const values = [
    {
      descriptor: ledgerDescriptor,
      value: { nativeRunId: native, sharedRunId: boundSharedRunId, manifest, report },
      path: ledgerPath,
    },
    {
      descriptor: reportDescriptor,
      value: { nativeRunId: native, sharedRunId: boundSharedRunId, report, manifest, envelope },
      path: reportPath,
    },
    {
      descriptor: manifestDescriptor,
      value: { nativeRunId: native, sharedRunId: boundSharedRunId, manifest },
      path: manifestPath,
    },
  ];
  return values.map((item) => artifactRef({ ...item, path: resolve(item.path), context, native }));
}

function createCsmAutoresearchAdapter({ providers, optimizeRun = optimize, promotion = {} } = {}) {
  if (!providers || typeof providers !== "object")
    throw new TypeError("autoresearch providers are required");
  const execute = async ({ input = {}, signal, context }) => {
    assertContext(context);
    if (signal?.aborted)
      return {
        status: "cancelled",
        effects: [],
        artifacts: [],
        receipt: receipt(context, "incomplete"),
        failure: failure("cancelled", "execution cancelled before dispatch"),
      };
    if (typeof input.evaluate === "function")
      throw new TypeError("evaluator callback must be host-injected");
    const contract = structuredClone(input.contract);
    if (!contract || !NATIVE_ID.test(contract.runId))
      throw new TypeError("native autoresearch runId is required");
    const native = contract.runId;
    const boundSharedRunId = contract.sharedRunId ?? sharedRunId(native);
    if (!/^run-[a-z0-9][a-z0-9-]{1,127}$/.test(boundSharedRunId))
      throw new TypeError("shared autoresearch runId must be canonical");
    if (boundSharedRunId !== context.runId)
      throw new TypeError("native and shared run IDs are not bound");
    const mode = contract.source?.mode;
    const provider = providerFor(providers, mode);
    if (mode === "trusted-local" && provider.trust !== "trusted-process-no-os-isolation")
      throw new TypeError("trusted-local provider must declare weaker process trust");
    if (mode === "generated") {
      const controls = {
        network: contract.policy.execution.network,
        mounts: [],
        evaluatorAssets: contract.policy.execution.evaluatorAssets,
        credentials: contract.policy.execution.credentials,
        limits: contract.policy.execution.limits,
      };
      if (
        !provider.sandboxAttestation ||
        typeof provider.verifySandboxAttestation !== "function" ||
        provider.verifySandboxAttestation(provider.sandboxAttestation, controls) !== true
      )
        throw new TypeError("generated provider must be host-attested");
    }
    const policyHash = hash(contract.policy);
    const contractHash = hash(contract);
    assertHash(policyHash, "policyHash");
    assertHash(contractHash, "contractHash");
    const evaluatorHash = input.evaluatorHash ?? provider.evaluatorHash;
    const environmentHash = input.environmentHash ?? provider.environmentHash;
    assertHash(evaluatorHash, "evaluatorHash");
    assertHash(environmentHash, "environmentHash");
    const sharedInput = input.evaluatorInput ?? input.value ?? {};
    if (
      input.candidateInputs !== undefined &&
      !(
        isPlainObject(input.candidateInputs) &&
        Object.values(input.candidateInputs).every(isPlainObject)
      )
    )
      throw new TypeError("candidateInputs must map candidate ids to objects");
    // Per-candidate fields (for example the generated source each candidate
    // hashes to) are laid over the shared input.
    const inputFor = (candidate, base) => {
      const own = input.candidateInputs;
      return own && Object.hasOwn(own, candidate.id) ? { ...base, ...own[candidate.id] } : base;
    };
    const dispatch = async (candidate, attempt, evaluatorInput) => {
      if (signal?.aborted)
        throw Object.assign(new Error("candidate evaluation cancelled"), { code: "cancelled" });
      // The optimizer checks the declared change; the request protocol carries identity only.
      const {
        changedPaths: _changedPaths,
        paths: _paths,
        changedBytes: _changedBytes,
        diff: _diff,
        ...identity
      } = candidate;
      return provider.evaluate({
        format: "csm-autoresearch-evaluator-request/1",
        requestId: boundedId(`${context.runId}-${candidate.id}-${attempt}`),
        runId: boundedId(native),
        candidate: identity,
        limits: { ...contract.policy.execution.limits, network: "disabled" },
        input: evaluatorInput,
      });
    };
    const evaluate = (candidate, details) =>
      dispatch(candidate, details.attempt ?? 0, inputFor(candidate, sharedInput));
    // The held-out evaluation is owned by this adapter and the host provider; a
    // caller supplies only its data. Refuse before any candidate is evaluated
    // rather than failing half way through the run.
    const needsHeldOut = (contract.policy.hardGates ?? []).some(
      (gate) => gate.kind === "hidden-validation",
    );
    // An empty held-out input would silently repeat the training evaluation.
    if (
      needsHeldOut &&
      !(isPlainObject(input.validationInput) && Object.keys(input.validationInput).length > 0)
    )
      throw new TypeError("hidden-validation gates require a non-empty input.validationInput");
    const validate = needsHeldOut
      ? (candidate) =>
          dispatch(candidate, "held-out", {
            ...inputFor(candidate, sharedInput),
            ...input.validationInput,
          })
      : undefined;
    const result = await optimizeRun({
      contract,
      policy: contract.policy,
      evaluate,
      ...(validate ? { validate } : {}),
      candidates: input.candidates ?? [],
      baseline: input.baseline,
      ledgerRoot: input.artifactRoot ?? ".agents/autoresearch",
      retryLimit: input.retryLimit ?? 0,
      contractHash,
      evaluatorHash,
      environmentHash,
      policyHash,
      now: input.now ? new Date(input.now) : new Date(),
    });
    if (signal?.aborted)
      return {
        status: "incomplete",
        effects: [],
        artifacts: [],
        receipt: receipt(context, "incomplete"),
        // Candidates were dispatched, so this outcome must not be retried blindly.
        failure: {
          class: "incomplete",
          code: "reconciliation-required",
          message: "candidate dispatch became ambiguous; reconcile before retry",
        },
      };
    const artifactRoot = input.artifactRoot ?? ".agents/autoresearch";
    const artifacts = await nativeArtifacts(
      result,
      native,
      boundSharedRunId,
      context,
      artifactRoot,
    );
    const evidenceRefs = artifacts.map((artifact) => artifact.evidenceId);
    // A blocked report means no verdict was reached. It is "failed": "blocked"
    // would drop the ledger and report kept for audit, and "incomplete" is
    // retried, which would re-run a policy violation.
    const blocked = result.report.status === "blocked";
    const verdict = blocked ? "fail" : "pass";
    return {
      status: blocked ? "failed" : "completed",
      ...(blocked
        ? {
            failure: failure(
              "autoresearch-blocked",
              `autoresearch run is blocked: ${result.report.gates.failed.join("; ")}`.slice(0, 500),
            ),
          }
        : {}),
      effects: ["workspace-write"],
      artifacts,
      output: {
        nativeRunId: native,
        sharedRunId: boundSharedRunId,
        evaluatorHash,
        contractHash,
        policyHash,
        sourceMode: mode,
        artifactRoot: input.artifactRoot ?? ".agents/autoresearch",
        report: result.report,
        manifest: result.manifest,
        candidateHashes: (input.candidates ?? []).map((candidate) => ({
          id: candidate.id,
          hash: hash(candidate),
        })),
        quarantine: result.report.trials.filter((trial) => trial.decision === "quarantine"),
        promotion: "human-approval-required",
        rollback: result.report.rollback ?? null,
        rollbackBoundary: "exact-before-state-required",
      },
      receipt: receipt(context, blocked ? "blocked" : "completed"),
      evidence: [],
      technical: [
        {
          status: verdict,
          // Only the generated route runs in an attested Docker sandbox.
          scenarioId: mode === "generated" ? "docker-attestation" : "autoresearch-provider-trust",
          evidenceRefs,
        },
      ],
      functional: [{ status: verdict, scenarioId: "autoresearch-evaluation", evidenceRefs }],
    };
  };
  const promoteCandidate = async (request) => {
    if (request?.approval?.approved !== true)
      throw new Error("human approval is required for promotion");
    return (promotion.promote ?? promote)(request);
  };
  const rollbackCandidate = async (request) => {
    return (promotion.rollback ?? rollback)(request);
  };
  const effectiveIsolation = (request = {}) => {
    const mode = request?.input?.contract?.source?.mode ?? request?.contract?.source?.mode ?? null;
    const provider = mode
      ? (providers?.[mode] ?? (providers?.mode === mode ? providers : null))
      : null;
    return autoresearchEffectiveIsolation(mode, provider);
  };
  return Object.freeze({
    execute,
    promote: promoteCandidate,
    rollback: rollbackCandidate,
    effectiveIsolation,
  });
}

export { createCsmAutoresearchAdapter };

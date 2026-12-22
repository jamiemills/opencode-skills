"use strict";

import { analyzeRepository } from "../../csm-ddd/lib/ddd/pipeline.mjs";
import { runExpandedPipeline } from "../../csm-scan/lib/scan/pipeline/run.mjs";
import { publishPublicationDescriptor } from "../../csm-upload/lib/publication.mjs";
import { assertSchema } from "./contracts.mjs";
import { digest } from "../../../lib/schema-runtime/index.mjs";
import { skillExecutorContractDigest } from "./skill-executor-registry.mjs";
import {
  csmBuildOwnedSkills,
  createAllBuildHandoffs,
  isDefaultBuildHandoff,
} from "./csm-build-handoff.mjs";
import { createThinWorkerAdapter } from "./thin-worker-adapter.mjs";
import canonicalCapabilities from "../capabilities.json" with { type: "json" };

const RESULT_SCHEMA = "csm-orchestrate-child-result/1";
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const ID = /^[a-z][a-z0-9-]{1,127}$/;

const failure = (code, message) => ({ class: "policy", code, message });

// Handlers bound to a default handoff. They cannot run a session.
const defaultSessionHandlers = new WeakSet();
export const isDefaultSessionHandler = (handler) => defaultSessionHandlers.has(handler);

function contextOf(input) {
  const context = input?.context;
  if (!context || typeof context !== "object") throw new TypeError("child context is required");
  if (!/^run-[a-z0-9][a-z0-9-]{1,127}$/.test(context.runId))
    throw new TypeError("invalid child run identity");
  if (!/^csm-[a-z0-9][a-z0-9-]{1,63}$/.test(context.owner))
    throw new TypeError("invalid child owner identity");
  if (!Number.isInteger(context.attempt) || context.attempt < 1)
    throw new TypeError("invalid child attempt identity");
  return context;
}

function jsonBytes(value) {
  return Buffer.byteLength(JSON.stringify(value));
}

function artifact(value, context) {
  if (!value || typeof value !== "object" || !ID.test(value.artifactId ?? ""))
    throw new TypeError("invalid child artifact");
  if (value.runId !== context.runId || value.owner !== context.owner)
    throw new TypeError("child artifact identity mismatch");
  const body = { ...value };
  delete body.digest;
  const actual = digest(body);
  if (value.digest !== actual) throw new TypeError("child artifact digest mismatch");
  return value;
}

function receipt(value, context) {
  if (!value || value.schema !== "csm-orchestrate-child-receipt/1")
    throw new TypeError("invalid child receipt schema");
  if (
    value.runId !== context.runId ||
    value.owner !== context.owner ||
    value.attempt !== context.attempt
  )
    throw new TypeError("child receipt identity mismatch");
  const body = { ...value };
  delete body.digest;
  if (value.digest !== digest(body)) throw new TypeError("child receipt digest mismatch");
  return value;
}

async function normalize(raw, descriptor, context) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new TypeError("handler output must be an object");
  if (raw.effects?.some((effect) => !descriptor.effects.includes(effect)))
    throw new TypeError("handler reported an undeclared effect");
  if (!Array.isArray(raw.artifacts)) throw new TypeError("handler artifacts must be an array");
  if (descriptor.declaredArtifacts) {
    for (const item of raw.artifacts) {
      if (!descriptor.declaredArtifacts.includes(item.artifactId))
        throw new TypeError("handler returned an undeclared artifact");
    }
  }
  const artifacts = raw.artifacts.map((item) => artifact(item, context));
  const result = {
    schema: RESULT_SCHEMA,
    status: raw.status ?? "completed",
    context,
    effects: raw.effects ?? [],
    receipt: raw.receipt,
    evidence: raw.evidence ?? [],
    artifacts,
    output: raw.output ?? null,
    failure: raw.failure ?? null,
    technical: raw.technical ?? [],
    functional: raw.functional ?? [],
  };
  receipt(result.receipt, context);
  for (const item of result.evidence) {
    await assertSchema("csm-orchestrate-evidence/2", item);
    if (item.runId !== context.runId || item.owner !== context.owner)
      throw new TypeError("child evidence identity mismatch");
    const body = { ...item };
    delete body.digest;
    if (item.digest !== digest(body)) throw new TypeError("child evidence digest mismatch");
  }
  if (jsonBytes(result) > (descriptor.maxOutputBytes ?? MAX_OUTPUT_BYTES))
    throw Object.assign(new Error("handler output exceeds size limit"), {
      code: "output-too-large",
    });
  return Object.freeze(result);
}

function normalizeBlocked(raw, context, descriptor) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new TypeError("blocked handler output must be an object");
  if (raw.effects?.length) throw new TypeError("blocked handler cannot report effects");
  if (raw.artifacts?.length) throw new TypeError("blocked handler cannot return artifacts");
  const result = {
    schema: RESULT_SCHEMA,
    status: "blocked",
    context,
    effects: [],
    receipt: null,
    evidence: [],
    artifacts: [],
    output: null,
    failure: raw.failure ?? { class: "policy", code: "blocked", message: "handler blocked" },
  };
  if (jsonBytes(result) > (descriptor?.maxOutputBytes ?? MAX_OUTPUT_BYTES))
    throw Object.assign(new Error("handler output exceeds size limit"), {
      code: "output-too-large",
    });
  return Object.freeze(result);
}

function makeReceipt(context, owner, status = "completed") {
  const body = {
    schema: "csm-orchestrate-child-receipt/1",
    receiptId: `receipt-${context.runId.slice(4)}-${context.attempt}`,
    runId: context.runId,
    owner,
    attempt: context.attempt,
    status,
  };
  return { ...body, digest: digest(body) };
}

function makeArtifact(artifactId, schema, value, context) {
  const body = {
    artifactId,
    schema,
    runId: context.runId,
    owner: context.owner,
    bytes: jsonBytes(value),
    value,
  };
  return { ...body, digest: digest(body) };
}

function directAdapter(skill, invoke) {
  return async ({ input, signal, context, trustedBindings }) => {
    if (!context) throw new TypeError("child context is required");
    if (signal?.aborted)
      return {
        status: "cancelled",
        effects: [],
        artifacts: [],
        receipt: makeReceipt(context, skill, "incomplete"),
        failure: failure("cancelled", "execution cancelled before dispatch"),
      };
    const output = await invoke(input ?? {}, signal, context, { trustedBindings });
    if (signal?.aborted)
      return {
        status: "cancelled",
        effects: [],
        artifacts: [],
        receipt: makeReceipt(context, skill, "incomplete"),
        failure: failure("cancelled", "execution cancelled"),
      };
    return output;
  };
}

export function createExecutorHandlers({
  csmBuildHandoff = null,
  csmBuildHandoffs = [],
  csmAutoresearchAdapter = null,
  csmBrowseAdapter = null,
  thinWorkerAdapter = null,
  thinWorkerSkills = null,
} = {}) {
  const handlers = new Map();
  const handoffs = [
    ...(Array.isArray(csmBuildHandoffs) ? csmBuildHandoffs : Object.values(csmBuildHandoffs ?? {})),
    ...(csmBuildHandoff ? [csmBuildHandoff] : []),
  ];
  handlers.set(
    "csm-ddd",
    directAdapter("csm-ddd", async (input, signal, context) => {
      const analysis = await analyzeRepository({ ...input, runId: context.runId, signal });
      return {
        output: { runId: analysis.runId, repoName: analysis.repoName },
        effects: ["read-only"],
        artifacts: [
          makeArtifact(
            `${context.runId}-ddd-report`,
            "csm-ddd-report/1",
            analysis.reportObject,
            context,
          ),
          makeArtifact(
            `${context.runId}-ddd-graph`,
            "csm-ddd-graph/1",
            analysis.graphObject,
            context,
          ),
        ],
        receipt: makeReceipt(context, "csm-ddd"),
        evidence: [],
      };
    }),
  );
  handlers.set(
    "csm-scan",
    directAdapter("csm-scan", async (input, signal, context) => {
      const result = await runExpandedPipeline({
        ...input,
        repos: input.repos,
        out: undefined,
        sink: async (findings) => findings,
        signal,
        runId: context.runId,
      });
      return {
        output: {
          generated: result.generated,
          expectedClaimCoverage: result.expectedClaimCoverage,
        },
        effects: ["read-only"],
        artifacts: [
          makeArtifact(`${context.runId}-norms`, "csm-norms/1", result.findings, context),
        ],
        receipt: makeReceipt(context, "csm-scan"),
        evidence: [],
      };
    }),
  );
  handlers.set(
    "csm-upload",
    directAdapter("csm-upload", async (input, signal, context, request) => {
      if (signal?.aborted)
        throw Object.assign(new Error("execution cancelled"), { code: "cancelled" });
      const publicationBinding = request.trustedBindings;
      if (
        !publicationBinding ||
        !Object.hasOwn(publicationBinding, "destination") ||
        !Object.hasOwn(publicationBinding, "executor")
      )
        throw Object.assign(new Error("explicit publication binding is required"), {
          code: "publication-binding-required",
        });
      const published = await publishPublicationDescriptor(input.descriptor, {
        root: input.root,
        destination: publicationBinding.destination,
        confirm: input.confirm === true,
        executor: publicationBinding.executor,
      });
      return {
        output: published,
        effects: ["publication", "external-side-effect", "credential-use"],
        artifacts: [
          makeArtifact(
            `${context.runId}-publication`,
            "csm-upload-publication/1",
            published,
            context,
          ),
        ],
        receipt: makeReceipt(context, "csm-upload"),
        evidence: [],
      };
    }),
  );
  if (csmAutoresearchAdapter) {
    if (typeof csmAutoresearchAdapter.execute !== "function")
      throw new TypeError("csm-autoresearch adapter is required");
    const autoresearchHandler = async ({ input, signal, context }) =>
      csmAutoresearchAdapter.execute({ input, signal, context });
    // T004: expose the mode-aware effective-isolation reporter so the executor
    // seam can gate on the effective (not static) isolation.
    if (typeof csmAutoresearchAdapter.effectiveIsolation === "function")
      autoresearchHandler.effectiveIsolation = (request) =>
        csmAutoresearchAdapter.effectiveIsolation(request);
    handlers.set("csm-autoresearch", autoresearchHandler);
  }
  if (csmBrowseAdapter) {
    if (typeof csmBrowseAdapter.execute !== "function")
      throw new TypeError("csm-browse adapter is required");
    const browseHandler = async ({ input, signal, context, request }) => {
      const result = await csmBrowseAdapter.execute({ input, signal, context, request });
      return result.receipt
        ? result
        : {
            ...result,
            receipt: makeReceipt(
              context,
              "csm-browse",
              result.status === "completed" ? "completed" : "incomplete",
            ),
          };
    };
    browseHandler.csmBrowseAdapter = true;
    handlers.set("csm-browse", browseHandler);
  }
  // T003: register the thin child-side worker entry as an executor adapter. The
  // adapter only runs one invocation and returns a raw child result; it owns no
  // cursor, receipt, gate, or acceptance authority — the parent orchestrator
  // does. Explicit handoffs registered below still override this default.
  if (thinWorkerAdapter) {
    if (typeof thinWorkerAdapter.execute !== "function")
      throw new TypeError("thin worker adapter is required");
    const skills = Array.isArray(thinWorkerSkills) ? thinWorkerSkills : csmBuildOwnedSkills();
    for (const skill of skills) {
      if (handlers.has(skill)) continue;
      const thinHandler = async ({ input, signal, context }) =>
        thinWorkerAdapter.execute({ input, signal, context });
      thinHandler.thinWorkerAdapter = true;
      handlers.set(skill, thinHandler);
    }
  }
  for (const skill of ["csm-autoresearch", "csm-browse"]) {
    if (handlers.has(skill)) continue;
    handlers.set(skill, async () => ({
      status: "blocked",
      effects: [],
      artifacts: [],
      receipt: null,
      failure: failure("unsupported-runtime", `${skill} requires its approved host adapter`),
    }));
  }
  for (const handoff of handoffs) {
    if (typeof handoff?.execute !== "function")
      throw new TypeError("csm-build handoff adapter is required");
    for (const skill of csmBuildOwnedSkills())
      if (handoff.skill === skill) {
        handlers.set(skill, async ({ input, signal, context }) => {
          const result = await handoff.execute(
            {
              invocationId: context.invocationId,
              parentRunId: context.parentRunId,
              childRunId: context.runId,
              phaseId: context.phaseId,
              edgeId: context.edgeId,
              skill,
              input,
              retry: { attempt: context.attempt },
            },
            signal,
          );
          if (result.status === "cancelled")
            return {
              status: "cancelled",
              effects: [],
              artifacts: [],
              receipt: makeReceipt(context, skill, "incomplete"),
              failure: result.failure,
            };
          return {
            status: result.status ?? "completed",
            effects: result.effects ?? handoff.effects,
            artifacts: result.artifacts ?? [],
            evidence: result.evidence ?? [],
            output: result.output ?? null,
            receipt: result.receipt ?? makeReceipt(context, skill, result.status ?? "completed"),
            failure: result.failure ?? null,
          };
        });
        if (isDefaultBuildHandoff(handoff)) defaultSessionHandlers.add(handlers.get(skill));
      }
  }
  // T001: register default csmBuildHandoff adapters for all csm-build-owned
  // skills that don't have an explicit handoff, so every skill in
  // SUPPORTED_SKILLS has a registered handler. The default execute() returns
  // blocked/agent-session-required (honest: no silent bypass).
  const allBuildHandoffs = [
    ...handoffs,
    ...createAllBuildHandoffs().filter(
      (h) => !handoffs.some((existing) => existing.skill === h.skill),
    ),
  ];
  for (const handoff of allBuildHandoffs) {
    if (typeof handoff?.execute !== "function")
      throw new TypeError("csm-build handoff adapter is required");
    for (const skill of csmBuildOwnedSkills())
      if (handoff.skill === skill && !handlers.has(skill)) {
        handlers.set(skill, async ({ input, signal, context }) => {
          const result = await handoff.execute(
            {
              invocationId: context.invocationId,
              parentRunId: context.parentRunId,
              childRunId: context.runId,
              phaseId: context.phaseId,
              edgeId: context.edgeId,
              skill,
              input,
              retry: { attempt: context.attempt },
            },
            signal,
          );
          if (result.status === "cancelled")
            return {
              status: "cancelled",
              effects: [],
              artifacts: [],
              receipt: makeReceipt(context, skill, "incomplete"),
              failure: result.failure,
            };
          return {
            status: result.status ?? "completed",
            effects: result.effects ?? handoff.effects,
            artifacts: result.artifacts ?? [],
            evidence: result.evidence ?? [],
            output: result.output ?? null,
            receipt: result.receipt ?? makeReceipt(context, skill, result.status ?? "completed"),
            failure: result.failure ?? null,
          };
        });
        if (isDefaultBuildHandoff(handoff)) defaultSessionHandlers.add(handlers.get(skill));
      }
  }
  return Object.freeze(handlers);
}

export async function executeSkill(
  skill,
  request,
  { handlers = createExecutorHandlers(), descriptor, trustedBindings = null } = {},
) {
  const handler = handlers.get(skill);
  if (typeof handler !== "function")
    return {
      status: "blocked",
      failure: failure("unsupported-handler", `${skill} is not registered`),
    };
  const context = contextOf(request);
  if (request.signal?.aborted)
    return {
      status: "cancelled",
      failure: failure("cancelled", "execution cancelled before dispatch"),
    };
  try {
    const raw = await handler({ ...request, context, trustedBindings });
    if (raw.status === "blocked") return normalizeBlocked(raw, context, descriptor);
    return await normalize(
      raw,
      descriptor ?? { effects: raw.effects ?? [], maxOutputBytes: MAX_OUTPUT_BYTES },
      context,
    );
  } catch (error) {
    return {
      status: error.code === "cancelled" ? "cancelled" : "failed",
      failure: failure(error.code ?? "handler-failed", error.message),
    };
  }
}

export async function normalizeChildResult(result, descriptor, context) {
  contextOf({ context });
  return normalize(result, descriptor, context);
}

export function selectExecutorHandler(skill, { handlers = createExecutorHandlers() } = {}) {
  return handlers.get(skill) ?? null;
}

// T001: shipped opt-in path for the thin child-side worker seam. The parent
// driver resolves the adapter through here so the CSM_AGENT_SESSION_EXEC gate is
// the single construction condition: gate off (or no handler module) yields null
// and the caller's default blocked handoffs stay in place, never a silent
// bypass. The adapter runs exactly one invocation through scripts/run-worker.mjs
// and returns a raw child result; it exposes only `invoke`/`execute`, so all
// cursor, receipt, gate, and acceptance authority remains with the parent
// orchestrator.
export function resolveThinWorkerAdapter({
  handlerPath = null,
  workerScript,
  env = process.env,
  skills = null,
  spawnFn,
  timeoutMs,
} = {}) {
  if (typeof handlerPath !== "string" || handlerPath.length === 0) return null;
  if (env?.CSM_AGENT_SESSION_EXEC !== "1") return null;
  const thinWorkerAdapter = createThinWorkerAdapter({
    workerScript,
    handlerPath,
    ...(spawnFn ? { spawnFn } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  });
  const thinWorkerSkills =
    Array.isArray(skills) && skills.length > 0 ? [...skills] : csmBuildOwnedSkills();
  return Object.freeze({
    thinWorkerAdapter,
    thinWorkerSkills: Object.freeze(thinWorkerSkills),
  });
}

export function createExecutorDescriptors({
  handlers = createExecutorHandlers(),
  csmBuildHandoff = null,
  csmBuildHandoffs = [],
  csmAutoresearchAdapter = null,
  csmBrowseAdapter = null,
  thinWorkerAdapter = null,
  thinWorkerSkills = null,
} = {}) {
  if (csmBrowseAdapter && handlers.get("csm-browse")?.csmBrowseAdapter !== true)
    handlers = createExecutorHandlers({ csmBrowseAdapter });
  const thinSkills = Array.isArray(thinWorkerSkills) ? thinWorkerSkills : csmBuildOwnedSkills();
  if (
    thinWorkerAdapter &&
    !thinSkills.some((skill) => handlers.get(skill)?.thinWorkerAdapter === true)
  )
    handlers = createExecutorHandlers({ thinWorkerAdapter, thinWorkerSkills: thinSkills });
  const direct = ["csm-ddd", "csm-scan", "csm-upload"];
  if (csmAutoresearchAdapter && handlers.has("csm-autoresearch")) direct.push("csm-autoresearch");
  if (handlers.get("csm-browse")?.csmBrowseAdapter === true) direct.push("csm-browse");
  const handoffs = [
    ...(Array.isArray(csmBuildHandoffs) ? csmBuildHandoffs : Object.values(csmBuildHandoffs ?? {})),
    ...(csmBuildHandoff ? [csmBuildHandoff] : []),
  ];
  const handoffFor = (skill) => handoffs.find((item) => item?.skill === skill);
  const owned = handoffs.map((item) => item?.skill).filter((skill) => skill && handlers.has(skill));
  const thin = thinSkills.filter((skill) => handlers.get(skill)?.thinWorkerAdapter === true);
  return [...new Set([...direct, ...owned, ...thin])]
    .filter((skill) => handlers.has(skill))
    .map((skill) => {
      const capability = canonicalCapabilities.skills.find((item) => item.skill === skill);
      if (!capability) throw new TypeError(`missing canonical capability metadata for ${skill}`);
      const base = {
        schema: "csm-orchestrate-skill-executor/1",
        version: 1,
        skill,
        handlerDigest:
          skill === "csm-autoresearch"
            ? digest({ skill, implementation: "autoresearch-adapter/1" })
            : skill === "csm-browse"
              ? digest({ skill, implementation: "browse-adapter/1" })
              : thin.includes(skill)
                ? digest({ skill, implementation: "thin-worker-adapter/1" })
                : owned.includes(skill)
                  ? handoffFor(skill).handlerDigest
                  : digest({ skill, implementation: "direct-adapter/1" }),
        inputSchemaDigest:
          skill === "csm-autoresearch"
            ? digest({ skill, schema: "csm-autoresearch-contract/1" })
            : skill === "csm-browse"
              ? digest({ skill, schema: "csm-browse-operation/1" })
              : thin.includes(skill)
                ? digest({ skill, schema: "thin-worker-invocation/1" })
                : owned.includes(skill)
                  ? handoffFor(skill).inputSchemaDigest
                  : digest({ skill, schema: "input/1" }),
        outputSchemaDigest:
          skill === "csm-autoresearch"
            ? digest({ schema: RESULT_SCHEMA, native: "csm-autoresearch-report/1" })
            : skill === "csm-browse"
              ? digest({ schema: RESULT_SCHEMA, native: "csm-browse-evidence/1" })
              : thin.includes(skill)
                ? digest({ schema: RESULT_SCHEMA })
                : owned.includes(skill)
                  ? handoffFor(skill).outputSchemaDigest
                  : digest({ schema: RESULT_SCHEMA }),
        receiptSchemaDigest: digest({ schema: "csm-orchestrate-child-receipt/1" }),
        evidenceSchemaDigest: digest({ schema: "csm-orchestrate-evidence/2" }),
        effectiveConfigDigest:
          skill === "csm-autoresearch"
            ? digest({ skill, config: "autoresearch-adapter/1" })
            : skill === "csm-browse"
              ? digest({ skill, config: "browse-adapter/1" })
              : thin.includes(skill)
                ? digest({ skill, config: "thin-worker-adapter/1" })
                : owned.includes(skill)
                  ? handoffFor(skill).effectiveConfigDigest
                  : digest({ skill, config: "default/1" }),
        permissions: [...capability.permissions],
        effects: [...capability.effects],
        cancellation: "cooperative",
        idempotency: skill === "csm-upload" ? "forbidden" : "natural",
        handler: handlers.get(skill),
      };
      return { ...base, contractDigest: skillExecutorContractDigest(base) };
    });
}

export { MAX_OUTPUT_BYTES, RESULT_SCHEMA };

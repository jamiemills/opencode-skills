import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createSchemaRegistry, digest, parseJson } from "../../../lib/schema-runtime/index.mjs";
import { loadMachineInput } from "../../../lib/publication/index.mjs";
import { resolveArtifactFile } from "../../../lib/artifact-resolver/index.mjs";
import { validatePlanArtifact } from "./plan.mjs";
import { resolveConsumerInput } from "../../../lib/consumer-adapters/index.mjs";

const INPUTS = Object.freeze({
  plan: { schema: "csm-plan/1", schemas: ["csm-plan/1", "csm-plan/2"], owner: "csm-plan" },
  approach: { schema: "csm-approach/1", owner: "csm-grill" },
  research: { schema: "csm-research/1", owner: "csm-deep-research" },
  review: {
    schema: "csm-review-findings/1",
    schemas: ["csm-review-findings/1", "csm-review-findings/2"],
    owner: "csm-review",
  },
  doctrine: { schema: "csm-doctrine-findings/1", owner: "csm-review-python" },
  norms: { schema: "csm-norms/1", owner: "csm-scan" },
  ddd: { schema: "csm-ddd-graph/1", owner: "csm-ddd" },
});

const acceptedSchemas = (expected) => expected.schemas ?? [expected.schema];

function rejected(code, message, details = {}) {
  return Object.freeze({ status: "rejected", code, message, ...details });
}

async function registry() {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const manifest = parseJson(await readFile(resolve(root, "schemas/registry.json"), "utf8"));
  const schemas = await Promise.all(
    manifest.entries.map(async (entry) => {
      const schema = parseJson(await readFile(resolve(root, entry.schemaPath), "utf8"));
      Object.defineProperty(schema, "registryPath", { value: entry.schemaPath, enumerable: false });
      return schema;
    }),
  );
  return createSchemaRegistry({ registry: manifest, schemas, root });
}

function candidateValue(input) {
  if (input && typeof input === "object" && !Array.isArray(input) && input.value !== undefined)
    return input.value;
  return input;
}

function descriptorPath(input) {
  return input && typeof input === "object" && !Array.isArray(input) ? input.path : undefined;
}

async function load(input, { root = process.cwd(), kind } = {}) {
  if (typeof input === "string" && /\.jsonl?$/i.test(input)) {
    const resolved = await resolveArtifactFile(input, {
      root,
      schemaRegistry: await registry(),
      consumerRevision: 1,
      requireSourceDigest: kind !== "plan",
    });
    if (resolved.status !== "resolved")
      return resolved.code === "symlink" ? { ...resolved, code: "symlink-path" } : resolved;
    return { value: resolved.value, path: resolved.path };
  }
  const loaded = await loadMachineInput(input, { root });
  if (loaded.status !== "loaded") return loaded;
  const value = candidateValue(loaded.value);
  return { value, path: loaded.path ?? descriptorPath(input) };
}

// csm-scan writes its norms record inside a csm-envelope/1, which the default
// resolver refuses. Returns what to hand the scan->plan edge when the input is
// such an envelope, and null for every other input.
async function normsEnvelope(input, root) {
  if (typeof input === "string") {
    if (!/\.json$/i.test(input)) return null;
    const peek = await resolveArtifactFile(input, {
      root,
      schemaRegistry: await registry(),
      requireSourceDigest: false,
    });
    return peek.status === "resolved" && peek.value?.schema === "csm-envelope/1"
      ? { source: input, path: peek.path }
      : null;
  }
  const loaded = await loadMachineInput(input, { root });
  if (loaded.status !== "loaded") return null;
  const value = candidateValue(loaded.value);
  return value?.schema === "csm-envelope/1" ? { source: value, path: descriptorPath(input) } : null;
}

// The edge validates the envelope, the payload against its schema and the digest.
async function resolveNormsEnvelope({ source, path }, { expectedOwner, root }) {
  const adapted = await resolveConsumerInput("scan->plan", source, { root });
  if (adapted.status !== "resolved")
    return rejected(adapted.code, adapted.message, { ...adapted, path });
  if (expectedOwner && adapted.owner !== expectedOwner)
    return rejected("ownership-mismatch", `expected owner ${expectedOwner}`, {
      path,
      owner: adapted.owner,
    });
  return Object.freeze({
    status: "resolved",
    kind: "norms",
    schema: INPUTS.norms.schema,
    path: path ?? null,
    value: adapted.value,
    owner: adapted.owner,
    runId: adapted.runId,
    sourceDigest: adapted.sourceDigest,
    lineage: adapted.lineage,
  });
}

function verifyDigests(value) {
  const checks = [];
  if (typeof value?.digest === "string") {
    const candidate = structuredClone(value);
    delete candidate.digest;
    checks.push([value.digest, digest(candidate)]);
  }
  if (typeof value?.artifact?.digest === "string") {
    if (value.payload && typeof value.payload === "object")
      checks.push([value.artifact.digest, digest(value.payload)]);
    else {
      const candidate = structuredClone(value);
      delete candidate.artifact.digest;
      checks.push([value.artifact.digest, digest(candidate)]);
    }
  }
  // F-013: fail closed when the payload carries no digest to verify
  if (checks.length === 0) return false;
  return checks.every(([expected, actual]) => expected === actual);
}

export async function resolvePlanInput(
  kind,
  input,
  { expectedOwner = INPUTS[kind]?.owner, root = process.cwd() } = {},
) {
  const expected = INPUTS[kind];
  if (!expected) return rejected("unknown-input-kind", `unknown plan input kind: ${kind}`);
  if (kind === "ddd") {
    const adapted = await resolveConsumerInput("ddd->plan", input, { root });
    if (adapted.status !== "resolved") return adapted;
    return Object.freeze({
      status: "resolved",
      kind,
      schema: expected.schema,
      path: adapted.path,
      value: adapted.value,
      owner: adapted.owner,
      runId: adapted.runId,
      sourceDigest: adapted.sourceDigest,
      lineage: adapted.lineage,
      pair: adapted.pair,
      terminal: adapted.terminal,
      rollback: adapted.rollback,
    });
  }
  if (kind === "norms") {
    const enveloped = await normsEnvelope(input, root);
    if (enveloped) return resolveNormsEnvelope(enveloped, { expectedOwner, root });
  }
  const loaded = await load(input, { root, kind });
  if (loaded.status) return loaded;
  const value = loaded.value;
  if (!value || typeof value !== "object" || Array.isArray(value))
    return rejected("invalid-json", "plan machine input must be an object", { path: loaded.path });
  const actualSchema = value.schema;
  const accepted = acceptedSchemas(expected);
  if (!accepted.includes(actualSchema))
    return rejected("unknown-or-mismatched-schema", `expected ${accepted.join(" or ")}`, {
      path: loaded.path,
    });
  const schemas = await registry();
  const validation = schemas.validate(actualSchema, value);
  if (!validation.valid)
    return rejected("schema-invalid", `input does not validate as ${actualSchema}`, {
      path: loaded.path,
      errors: validation.errors,
    });
  if (kind === "plan") {
    const planValidation = validatePlanArtifact(value);
    if (!planValidation.valid)
      return rejected("schema-invalid", `input does not validate as ${accepted.join(" or ")}`, {
        path: loaded.path,
        errors: planValidation.errors,
      });
  }
  if (!verifyDigests(value))
    return rejected("digest-mismatch", "input digest does not match its payload", {
      path: loaded.path,
    });
  const owner =
    value.artifact?.owner ?? value.owner ?? value.ownership?.owner ?? value.provenance?.producer;
  const dddOwner = kind === "ddd" && value.format === "csm-ddd-graph/1" ? "csm-ddd" : owner;
  if (expectedOwner && dddOwner !== expectedOwner)
    return rejected("ownership-mismatch", `expected owner ${expectedOwner}`, {
      path: loaded.path,
      owner: dddOwner,
    });
  return Object.freeze({
    status: "resolved",
    kind,
    schema: actualSchema,
    path: loaded.path ?? null,
    value,
  });
}

export async function resolvePlanInputs({
  approach,
  research = [],
  reviews = [],
  doctrine = [],
  norms = [],
  ddd = [],
  root = process.cwd(),
} = {}) {
  const dddInputs = Array.isArray(ddd) ? ddd : ddd === undefined ? [] : [ddd];
  const entries = [
    ["approach", approach],
    ...dddInputs.map((value) => ["ddd", value]),
    ...research.map((value) => ["research", value]),
    ...reviews.map((value) => ["review", value]),
    ...doctrine.map((value) => ["doctrine", value]),
    ...norms.map((value) => ["norms", value]),
  ];
  const resolved = await Promise.all(
    entries.map(([kind, value]) => resolvePlanInput(kind, value, { root })),
  );
  const rejectedInput = resolved.find((result) => result.status !== "resolved");
  if (rejectedInput) return rejectedInput;
  return Object.freeze({
    status: "resolved",
    approach: resolved[0],
    ddd: resolved.slice(1, dddInputs.length + 1),
    research: resolved.slice(dddInputs.length + 1, dddInputs.length + research.length + 1),
    reviews: resolved.slice(
      dddInputs.length + research.length + 1,
      dddInputs.length + research.length + reviews.length + 1,
    ),
    doctrine: resolved.slice(
      dddInputs.length + research.length + reviews.length + 1,
      dddInputs.length + research.length + reviews.length + doctrine.length + 1,
    ),
    norms: resolved.slice(
      dddInputs.length + research.length + reviews.length + doctrine.length + 1,
    ),
  });
}

export { INPUTS };

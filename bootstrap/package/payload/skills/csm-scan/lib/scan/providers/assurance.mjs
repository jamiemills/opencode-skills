// Assurance & Supply Chain dimension — T210-compatible provider.
//
// T216 owns this module. It maps the assurance model
// (`lib/scan/deep/assurance/model.mjs`) into immutable provider results
// through the provider foundation (`lib/scan/providers/base.mjs`), using ONLY
// the DIM-assurance-v1 category allowlist (accessibility, attestation,
// configuration, license, lock, manifest, pin, sarif, sbom, source, standard,
// tool_result, vex). It is inert: exported as factory functions for tests and
// future provider catalogs (T218-T220), never wired into the pipeline, CLI,
// enrich, validate, write, or renderer.
//
// Guarantees:
//   - Every observation references admissible evidence: `path` is the
//     repo-relative artifact file and `matchedKey` is the deterministic
//     category-prefixed canonical key.
//   - Observations are deterministic and deep-frozen via `createProviderResult`;
//     duplicate and unknown categories are rejected by the foundation.
//   - `assuranceObservations`/`assuranceProviderResult` never throw for a valid
//     model and produce empty results for empty/foreign input.
//
// ESM only. Zero npm deps. node: builtins only. Pure DATA; no filesystem,
// network, child-process, or executable access.
//
// Source-policy note (T201): this module imports only the provider foundation,
// the contracts, and the assurance model; it never touches node:fs /
// node:child_process / node:process / node:vm / node:module, so the recurring
// capability gate remains closed.

import { assertDataOnly, compareAscii, deepFreeze } from "../contracts/evidence.mjs";
import { createProviderResult, PROVIDER_RESULT_LIMITS } from "./base.mjs";
import { ASSURANCE_DIMENSION_ID } from "../deep/assurance/model.mjs";

export const ASSURANCE_PROVIDER_ID = "PRV-assurance-supply-chain-v1";

const SOURCE_KIND_BY_CATEGORY = Object.freeze({
  accessibility: "documentation",
  attestation: "artifact_metadata",
  configuration: "config",
  license: "manifest",
  lock: "lockfile",
  manifest: "manifest",
  pin: "lockfile",
  sarif: "tool_result",
  sbom: "tool_result",
  source: "config",
  standard: "policy",
  tool_result: "tool_result",
  vex: "tool_result",
});

function sourceKindFor(record) {
  if (record.category === "license" && record.details.declared === "file") return "documentation";
  if (record.category === "pin" && record.details.scope === "manifest") return "manifest";
  return SOURCE_KIND_BY_CATEGORY[record.category] ?? "artifact_metadata";
}

// One observation's details have a node bound, which the lists of a large SBOM
// or SARIF exceed. Two lists share what the other fields leave: a longer one is
// cut to its leading entries, never below half the room, and the number left
// out is recorded. Lists that fit are carried as they are.
// Omitted counts are relative to the projected lists (at most 4096 components); componentCount is the true total.
function withBoundedLists(details, first, second) {
  const [firstKey, firstOmitted, firstList] = first;
  const [secondKey, secondOmitted, secondList] = second;
  // The details object, its fields and the two arrays are a node each.
  let room = PROVIDER_RESULT_LIMITS.detailsNodes - 3 - Object.keys(details).length;
  if (firstList.length + secondList.length <= room) {
    details[firstKey] = firstList;
    details[secondKey] = secondList;
    return details;
  }
  room -= 2; // the omitted counts
  const kept = Math.min(firstList.length, Math.max(Math.floor(room / 2), room - secondList.length));
  for (const [key, omittedKey, list, size] of [
    [firstKey, firstOmitted, firstList, kept],
    [secondKey, secondOmitted, secondList, room - kept],
  ]) {
    details[key] = list.slice(0, size);
    if (list.length > size) details[omittedKey] = list.length - size;
  }
  return details;
}

function flattenedDetails(record) {
  const details = { status: record.status };
  if (record.category === "sbom") {
    const projection = record.details.projection ?? {};
    details.format = record.details.format;
    details.specVersion = record.details.specVersion;
    details.componentCount = projection.componentCount ?? 0;
    return withBoundedLists(
      details,
      ["licenses", "omittedLicenseCount", projection.licenses ?? []],
      ["packageCoordinates", "omittedPackageCoordinateCount", projection.packageCoordinates ?? []],
    );
  }
  if (record.category === "sarif") {
    const projection = record.details.projection ?? {};
    details.version = record.details.version;
    details.runCount = projection.runCount ?? 0;
    details.resultCount = projection.resultCount ?? 0;
    return withBoundedLists(
      details,
      ["tools", "omittedToolCount", projection.tools ?? []],
      ["rules", "omittedRuleCount", projection.rules ?? []],
    );
  }
  for (const [key, value] of Object.entries(record.details)) details[key] = value;
  return details;
}

// Keep every assembled matchedKey within the provider foundation's 128-char
// bound (base.mjs matchedKey validation). Long manifest/pin identities can
// exceed the bound after category prefixing and identity encoding, so the full
// assembled key is deterministically final-truncated. Full values stay
// available in observation details, so truncation is disclosed without data
// loss and never aborts activation on realistic inputs.
function boundedAssembledKey(value) {
  return value.length > 128 ? value.slice(0, 128) : value;
}

function observationFor(record) {
  return {
    category: record.category,
    path: record.path,
    matchedKey: boundedAssembledKey(record.matchedKey),
    details: flattenedDetails(record),
    sourceKind: sourceKindFor(record),
  };
}

function validateModel(model) {
  assertDataOnly(model, TypeError, {
    maxArray: 4096,
    maxDepth: 12,
    // The same budget as the pipeline's model gate: 2048 pins exceed any less.
    maxNodes: 2_000_000,
    maxObjectKeys: 256,
    maxString: 512,
  });
}

/**
 * Derive provider observations from an assurance model. Pure and deterministic.
 * @param {object} model - the deep-frozen assurance model from
 *   `buildAssuranceModel`.
 * @returns {object[]} `[{ dimensionId, observations }]` (frozen); empty for
 *   empty or foreign input.
 */
export function assuranceObservations(model) {
  if (
    model === null ||
    typeof model !== "object" ||
    (!Array.isArray(model.manifest) && !Array.isArray(model.pin))
  )
    return [];
  validateModel(model);
  const observations = [];
  for (const category of [
    "manifest",
    "lock",
    "pin",
    "source",
    "license",
    "sbom",
    "vex",
    "sarif",
    "configuration",
    "tool_result",
    "accessibility",
    "attestation",
    "standard",
  ]) {
    for (const record of Array.isArray(model[category]) ? model[category] : []) {
      observations.push(observationFor(record));
    }
  }
  observations.sort(
    (left, right) =>
      compareAscii(left.category, right.category) ||
      compareAscii(left.matchedKey, right.matchedKey) ||
      compareAscii(left.path ?? "", right.path ?? ""),
  );
  const unique = [];
  const seen = new Set();
  for (const observation of observations) {
    const key = JSON.stringify(observation);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(observation);
  }
  return deepFreeze([{ dimensionId: ASSURANCE_DIMENSION_ID, observations: unique }]);
}

function nodeCount(value) {
  if (value === null || typeof value !== "object") return 1;
  return Object.values(value).reduce((total, child) => total + nodeCount(child), 1);
}

// A model holds more than one result may, by record count or by data nodes, so
// it spans several. `createProviderResult` allows 16 nodes for each observation
// slot, and the result itself takes four of the total.
function resultBatches(observations) {
  const size = PROVIDER_RESULT_LIMITS.observations;
  const batches = [[]];
  let nodes = 0;
  for (const observation of observations) {
    const cost = nodeCount(observation);
    if (batches.at(-1).length === size || nodes + cost > size * 16 - 4) {
      batches.push([]);
      nodes = 0;
    }
    batches.at(-1).push(observation);
    nodes += cost;
  }
  return batches;
}

/**
 * Build immutable provider results from an assurance model. Inert.
 * @param {object} model - the deep-frozen assurance model.
 * @returns {object[]} Deep-frozen provider results (possibly empty).
 */
export function assuranceProviderResult(model) {
  return assuranceObservations(model).flatMap(({ dimensionId, observations }) =>
    resultBatches(observations).map((batch) =>
      createProviderResult({
        providerId: ASSURANCE_PROVIDER_ID,
        dimensionId,
        observations: batch,
      }),
    ),
  );
}

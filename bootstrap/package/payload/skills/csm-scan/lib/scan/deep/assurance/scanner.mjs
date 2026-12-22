// Assurance & Supply Chain dimension — scanner.
//
// T216 owns this module. It is an inert deep scanner: it enumerates the
// repository, reads a bounded set of content-bearing assurance artifacts
// (manifests, lockfiles, SBOM/VEX/SARIF documents, accessibility statements)
// through the bounded T206 reader, records presence-only artifacts (tool
// configuration, tool results, attestations, license files) directly from the
// enumerated path list, and builds the deterministic assurance model. It is
// exported as a factory-friendly `scanAssurance` for tests and the future T224
// pipeline cutover; nothing in the current pipeline, CLI, enrich, validate,
// write, or existing-ten renderer dispatches it yet.
//
// Read-only: enumeration uses the shared `rg --files` broker; artifact content
// is read through the bounded T206 reader. No package resolution/install,
// advisory lookup, scanner execution, or signature validation is performed.
//
// Per-artifact atomicity: an artifact that is unreadable, unsupported,
// malformed, privacy-violating, or over a declared cap becomes a diagnostic
// without erasing the results of valid peer artifacts.
//
// ESM only. Zero npm deps. node: builtins only.
//
// Source-policy note (T201): this module imports only shared primitives and
// the assurance model/parsers; it never touches node:fs /
// node:child_process / node:process / node:vm / node:module.

import {
  deepFreeze,
  normalizeEvidencePath,
  normalizeSearchSpace,
} from "../../contracts/evidence.mjs";
import { omittedByName, readArtifacts } from "../../shared/artifacts.mjs";
import { enumerate } from "../../shared/enum.mjs";
import { assertPrivacySafe, PrivacyError } from "../../shared/privacy.mjs";
import {
  ASSURANCE_CATEGORIES,
  ASSURANCE_LIMITS,
  AssuranceModelError,
  CATEGORY_LIMIT_KEYS,
  buildAssuranceModel,
  cappedSearchSpace,
  createMatchedKey,
} from "./model.mjs";
import {
  classifyAssurancePath,
  discoverAssuranceArtifacts,
  extractAssuranceArtifact,
} from "./parsers.mjs";

export const ASSURANCE_SCANNER_ID = "DET-assurance-scan-v1";

// Presence-only kinds never need content reads; their records are derived
// directly from the enumerated path.
const PRESENCE_ONLY_KINDS = new Set(["attestation", "configuration", "license", "tool_result"]);

function requestOf(entry) {
  if (typeof entry === "string") {
    const classification = classifyAssurancePath(entry);
    if (classification === null)
      throw new AssuranceModelError("INVALID_REQUEST", "not an assurance artifact path");
    return { path: entry, format: classification.format, sensitivity: "internal" };
  }
  if (entry !== null && typeof entry === "object" && typeof entry.path === "string") {
    const classification = classifyAssurancePath(entry.path);
    return {
      path: entry.path,
      format: entry.format ?? classification?.format ?? "text",
      sensitivity: entry.sensitivity ?? "internal",
    };
  }
  throw new AssuranceModelError(
    "INVALID_REQUEST",
    "assurance requests must be paths or request objects",
  );
}

function artifactFailure(path, status, reason) {
  return { path, status, reason };
}

const STATUS_REASON = Object.freeze({
  capped: "CAP",
  malformed: "MALFORMED",
  unreadable: "UNREADABLE",
  unsupported: "UNSUPPORTED",
});

function presenceRecord(path, kind) {
  return extractAssuranceArtifact({
    path,
    text: "",
    value: null,
    format: "text",
    kind,
  });
}

/**
 * Scan assurance artifacts and build a repository-level model.
 *
 * @param {object} input - `{ root, files, requests, options }`.
 *   `files` is an optional list of repository-relative paths (discovery);
 *   `requests` is an optional list of paths or `{ path, format, sensitivity }`
 *   records. `options` is a `ASSURANCE_LIMITS`-shaped bounds object.
 * @returns {object} A deep-frozen `{ artifacts, model, searchSpace }`
 *   envelope. `artifacts` holds per-artifact results; `model` is the
 *   deterministic assurance model; `searchSpace` is the T202-compatible read
 *   search space.
 */
export async function scanAssurance({
  root,
  files = [],
  requests = [],
  options = ASSURANCE_LIMITS,
} = {}) {
  if (typeof root !== "string" || root.length === 0) {
    throw new AssuranceModelError("INVALID_ROOT", "repository root is required");
  }
  const requested = new Set();
  for (const entry of requests) {
    try {
      requested.add(normalizeEvidencePath(requestOf(entry).path));
    } catch {
      throw new AssuranceModelError("INVALID_PATH", "assurance request path is not normalized");
    }
  }
  const discovered = discoverAssuranceArtifacts(files).filter((path) => !requested.has(path));
  // Explicit requests take precedence over discovered files within the cap.
  const candidates = [...[...requested].toSorted(), ...new Set(discovered)];
  const sorted = candidates.slice(0, options.maxFiles).toSorted();
  const overCap = candidates.slice(options.maxFiles).toSorted();

  const artifacts = [];
  const records = [];
  const diagnostics = [];
  let omitted = 0;
  // Appended one at a time: a large lockfile has too many records to spread.
  const collect = (extracted) => {
    for (const record of extracted.records) records.push(record);
    for (const item of extracted.diagnostics) diagnostics.push(item);
    omitted += extracted.omitted ?? 0;
  };
  for (const path of overCap) {
    artifacts.push(artifactFailure(path, "capped", "CAP"));
    // A name the privacy gate would refuse is counted but not repeated.
    if (!omittedByName(path)) diagnostics.push({ path, status: "capped", reason: "CAP" });
  }
  const disclose = (space) =>
    overCap.length === 0
      ? space
      : normalizeSearchSpace({
          ...space,
          complete: false,
          capped: true,
          omittedCount: space.omittedCount + overCap.length,
        });

  const contentRequests = [];
  for (const path of sorted) {
    const classification = classifyAssurancePath(path);
    if (classification === null) {
      artifacts.push(artifactFailure(path, "unsupported", "NO_EXTRACTOR"));
      diagnostics.push({ path, status: "unsupported", reason: "NO_EXTRACTOR" });
      continue;
    }
    if (PRESENCE_ONLY_KINDS.has(classification.kind) || classification.format === "binary") {
      collect(presenceRecord(path, classification.kind));
      artifacts.push({ path, status: "parsed", reason: null });
      continue;
    }
    contentRequests.push(requestOf(path));
  }

  if (contentRequests.length > 0) {
    const read = await readArtifacts(root, contentRequests, {
      maxBytes: options.maxBytes,
      maxDepth: options.maxDepth,
      maxFiles: options.maxFiles,
      maxRecords: options.maxRecords,
    });
    for (const result of read.results) {
      if (result.status !== "read") {
        const reason = STATUS_REASON[result.status] ?? result.status.toUpperCase();
        artifacts.push(artifactFailure(result.path, result.status, result.status));
        diagnostics.push({ path: result.path, status: result.status, reason });
        continue;
      }
      const classification = classifyAssurancePath(result.path);
      if (classification === null) {
        artifacts.push(artifactFailure(result.path, "unsupported", "NO_EXTRACTOR"));
        diagnostics.push({ path: result.path, status: "unsupported", reason: "NO_EXTRACTOR" });
        continue;
      }
      try {
        const extracted = extractAssuranceArtifact({
          path: result.path,
          text: classification.format === "text" ? result.value : "",
          value: classification.format === "json" ? result.value : null,
          format: classification.format,
          kind: classification.kind,
        });
        // The privacy node budget applies to each record, not to the total.
        for (const item of [...extracted.records, ...extracted.diagnostics])
          assertPrivacySafe(item);
        // An invalid record fails its own artifact, never the whole model.
        for (const record of extracted.records) createMatchedKey(record);
        collect(extracted);
        const [rejected] = extracted.records.length === 0 ? extracted.diagnostics : [];
        artifacts.push({
          path: result.path,
          status: rejected?.status ?? "parsed",
          reason: rejected?.reason ?? null,
        });
      } catch (error) {
        if (error instanceof PrivacyError) {
          artifacts.push(artifactFailure(result.path, "unverified", "privacy"));
          diagnostics.push({ path: result.path, status: "unverified", reason: "PRIVACY" });
        } else {
          artifacts.push(artifactFailure(result.path, "malformed", "PARSE_UNSUPPORTED"));
          diagnostics.push({ path: result.path, status: "malformed", reason: "PARSE_UNSUPPORTED" });
        }
      }
    }
    const model = buildAssuranceModel({
      records,
      diagnostics,
      searchSpace: disclose(read.searchSpace),
      omitted,
    });
    return deepFreeze({ artifacts, model, searchSpace: model.searchSpace });
  }

  const empty = buildAssuranceModel({
    measurement: {
      filesInspected: sorted.length,
      bytesInspected: 0,
      recordsInspected: sorted.length,
    },
  });
  const model = buildAssuranceModel({
    records,
    diagnostics,
    searchSpace: disclose(empty.searchSpace),
    omitted,
  });
  return deepFreeze({ artifacts, model, searchSpace: model.searchSpace });
}

// The pipeline re-checks the whole model with a budget of 2,000,000 nodes
// (`MODEL_PRIVACY_LIMITS` in pipeline/run.mjs); the headroom covers what it
// adds around the scanner's model.
const MODEL_NODE_BUDGET = 2_000_000 - 1024;

function fitsGate(model, maxNodes) {
  try {
    assertPrivacySafe(model, { maxArray: 100_000, maxNodes });
    return true;
  } catch (error) {
    if (error instanceof PrivacyError && error.code === "NODE_LIMIT") return false;
    throw error;
  }
}

// Trim the heaviest category until the model fits the pipeline gate, which
// would otherwise abort the whole run. A trimmed category, and the search
// space, are disclosed as capped.
export function fitToGate(model, maxNodes = MODEL_NODE_BUDGET) {
  let fitted = model;
  while (!fitsGate(fitted, maxNodes)) {
    const [category] = ASSURANCE_CATEGORIES.map((name) => [
      name,
      JSON.stringify(fitted[name]).length,
    ]).toSorted((left, right) => right[1] - left[1])[0];
    const records = fitted[category];
    const kept = records.slice(0, Math.floor(records.length * 0.9));
    const key = CATEGORY_LIMIT_KEYS[category];
    fitted = {
      ...fitted,
      [category]: kept,
      searchSpace: cappedSearchSpace(fitted.searchSpace, records.length - kept.length),
      cappedTotal: true,
      summary: {
        ...fitted.summary,
        [key]: kept.length,
        records: fitted.summary.records - (records.length - kept.length),
        capped: { ...fitted.summary.capped, [key]: true },
      },
    };
  }
  return deepFreeze(fitted);
}

/**
 * Scan a repository's assurance & supply-chain artifacts.
 *
 * @param {string} repoPath - absolute repository root.
 * @param {object} overview - survey overview (used for the enumerated file
 *   list when available).
 * @returns {Promise<object>} `{ dimension, signal, findings }` where
 *   `findings` is the deep-frozen assurance model.
 */
export async function scan(repoPath, overview = {}) {
  const enumerated =
    overview && Array.isArray(overview.files) && overview.files.length > 0
      ? { files: overview.files }
      : await enumerate(repoPath);
  const scanned = await scanAssurance({ root: repoPath, files: enumerated.files });
  const model = fitToGate(scanned.model);
  const total = model.summary.records;
  return {
    dimension: "assurance",
    signal: total > 0 ? "high" : "low",
    findings: model,
  };
}

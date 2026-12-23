// T003/P2b corpus validator: validates the goal-owned tracked plan/build-state
// corpus against the csm-plan/2 + csm-build-state/2 revision contract.
//
// Scope (and why): the /2 schemas are the strict structural revision contract
// (additionalProperties:false, typed supersession, terminal `superseded`,
// dual-revision ids). `/1` stays frozen and valid: readers are dual-revision, so
// a newly authored /1 record (e.g. a fresh plan) must not fail the corpus. This
// validator enforces, per each record's *declared* revision:
//   1. its schema id is a csm-plan/* or csm-build-state/* id with a matching
//      schemaRevision (1 for /1, 2 for /2),
//   2. its payload validates against that revision's JSON schema,
//   3. (/2 only) supersession is present iff terminal `superseded` and well-formed,
//   4. (/2 only) every pre-migration (HEAD) pending/in_progress task identity survives,
//   5. (/2 only) every pre-migration build-state activeTask survives.
// It deliberately does NOT re-apply the authoring-time semantic critique
// (applicability completeness, single-hop journal grammar) to historical
// records: those are new-plan authoring rules, and rewriting legacy journals to
// satisfy them would destroy evidence. See the T003 report for this residual.
//
// It also validates the two other schema-declaring output classes: research
// records (.agents/research/*-research.json) and review findings
// (.agents/reviews/*-review.json). Each must declare its canonical schema and
// pass it; the legacy files that do not are listed one by one below. Any other
// tracked JSON under those two directories that declares one of these schemas is
// held to it as well, if `parseJson` reads it: a file that reader refuses, for a
// duplicate key for one, is passed over without a message.
//
// Usage: node scripts/validate-corpus-v2.mjs [--quiet]
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadSchemaRegistry, parseJson } from "../lib/schema-runtime/index.mjs";
import { validateBuildState } from "../csm-build/lib/state.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PLAN_V2 = "csm-plan/2";
const BUILD_V2 = "csm-build-state/2";

// The actively-executed plan for this very run is out of scope: mutating the
// control document mid-build is unsafe. No live build-state references it today,
// but the exclusion is derived from the plan path so a later run stays safe.
const EXCLUDED_PLANS = new Set([".agents/plans/2026-09-14-csm-completion-fixes-csm.json"]);

// Output classes validated against one canonical schema. These names must
// declare it. Other JSON there is free-form supporting data unless it declares
// one of these schemas itself.
const OUTPUT_CLASSES = Object.freeze([
  { pattern: /^\.agents\/research\/[^/]+-research\.json$/, schema: "csm-research/1" },
  { pattern: /^\.agents\/reviews\/[^/]+-review\.json$/, schema: "csm-review-findings/1" },
]);

// Legacy records that fail (or never declared) their class schema. .agents/**
// is a historical record and is not rewritten. Each entry is pinned to the
// file's exact bytes: an edited or new file is validated like any other.
const LEGACY_OUTPUT_EXEMPTIONS = new Map([
  // citation referenceId does not match the ref-* pattern.
  [
    ".agents/research/2026-08-27-csm-orchestrate-three-pass-20260827t234500z-b2c3d4e5f6a1-research.json",
    "80eefa532bf1f93c75880ea15758ee1767341e859374c7bdcba2715368f328b2",
  ],
  // sections predate the required detailSections.
  [
    ".agents/research/2026-08-30-orchestrate-without-opencode-20260830t120000z-research.json",
    "4aacfe61c87aba34600abd7e2a488069f8926db64f4e5484ac81487044790a31",
  ],
  // sections predate the required detailSections.
  [
    ".agents/research/2026-08-30-remove-opencode-plan-assurance-20260830t140000z-research.json",
    "71dff6620148ae5bb13699488a05d86eb17c59977f0451a72dc498cdce689a8e",
  ],
  // sections predate the required detailSections.
  [
    ".agents/research/2026-08-31-build-all-orchestrate-adapters-20260831t040000z-research.json",
    "d0d37bbbfd9166e75c75c9eb6214e4048e6c5ecd6eb65d0a736adf3ee528292f",
  ],
  // written without the required sections and related fields.
  [
    ".agents/research/2026-09-06-orchestrate-request-router-20260906t222553z-4f3a9b2c1d8e-research.json",
    "ab6bc88aff60dd1d3e065097b426edbccf477c3e9e95ac37616ef95c973e5b45",
  ],
  // ownership.collisionPolicy predates the current constant.
  [
    ".agents/reviews/2026-08-27-csm-orchestrate-approach-review-20260827t130000z-a1b2c3d4e5f6-review.json",
    "05f794183a03682450a56688f6251756f493e5f33dbd48376418efcc85efe64a",
  ],
  // carries properties (coverage, ...) the closed schema rejects.
  [
    ".agents/reviews/2026-09-06-opencode-skills-20260906t091407z-6e281cd9-review.json",
    "976cfb77c2f7041207f19e55a8b7e9617de3436a444ac984fe283644fc967379",
  ],
  // declares csm-deep-research/1, which has no registered schema.
  [
    ".agents/research/2026-09-06-feature-branch-worthiness-20260906t165335z-36901387fcf6-research.json",
    "8399fcbb8a404ce2e7e9da0efade544f8db48ee3f5e33e408a5b04efff47e115",
  ],
  // declares no schema.
  [
    ".agents/research/2026-09-06-orchestrate-skill-dispatch-gap-research.json",
    "f5bedee0ac083524817deae43353035e3397e2d65bc9b19f5b09e517a6332d51",
  ],
  // declares csm-deep-research/1, which has no registered schema.
  [
    ".agents/research/2026-09-06-parallelism-consolidated-change-set-20260906t172253z-1b1735fe8130-research.json",
    "960320718d976eee6dfe6f378d013ec4d77b516609fc3620b0fb0c45ebbd60dc",
  ],
  // declares no schema.
  [
    ".agents/research/2026-09-06-parallelism-foundations-20260906t162030z-b057b2e795cd-research.json",
    "954db007ec01a1e463d47c512c0a1766fb627f09e4de534e3db1faec53076664",
  ],
  // declares csm-deep-research/1, which has no registered schema.
  [
    ".agents/research/2026-09-06-progress-tracking-not-displayed-20260906t061208z-6c2e9293a705-research.json",
    "302f9294ae30b1a4d248350606897c9f0d9bc6a859ef9f9972991ac78a604bc6",
  ],
]);

const OUTPUT_SCHEMAS = new Set(OUTPUT_CLASSES.map(({ schema }) => schema));

const RUN_ID_RE = /^run-[a-z0-9][a-z0-9-]{1,127}$/;
const PLAN_SCHEMA_RE = /^csm-plan\/[1-9][0-9]*$/;
const BUILD_SCHEMA_RE = /^csm-build-state\/[1-9][0-9]*$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

const git = (args) =>
  execFileSync("git", args, { cwd: ROOT, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
// -z keeps git from C-quoting non-ASCII names.
const trackedFiles = (pathspecs) =>
  git(["ls-files", "-z", "--", ...pathspecs])
    .split("\0")
    .filter(Boolean);
const nonEmpty = (value) => typeof value === "string" && value.trim() !== "";

function enumerateCorpus() {
  const listed = trackedFiles([
    ".agents/plans/*.json",
    ".agents/csm-build-state/*.json",
    ".agents/builds/*.json",
  ]);
  const builds = listed.filter(
    (file) => file.startsWith(".agents/csm-build-state/") || file.startsWith(".agents/builds/"),
  );
  const excluded = new Set(EXCLUDED_PLANS);
  // Derive excluded live build-state records: any build-state that consumes an
  // excluded (actively-executed) plan.
  for (const file of builds) {
    const raw = JSON.parse(readFileSync(resolve(ROOT, file), "utf8"));
    if ((raw.inputs ?? []).some((input) => input?.path && excluded.has(input.path)))
      excluded.add(file);
  }
  return {
    files: listed.filter((file) => !excluded.has(file)),
    excluded: [...excluded].toSorted(),
  };
}

function baselineOf(file) {
  try {
    return parseJson(git(["show", `HEAD:${file}`]));
  } catch {
    return null;
  }
}

function supersessionErrors(record, schema) {
  const errors = [];
  const superseded = record.status === "superseded";
  if (superseded) {
    const pointer = record.supersession?.supersededBy;
    if (!pointer || typeof pointer !== "object") {
      errors.push("superseded record requires a typed supersession pointer");
    } else {
      const schemaRe = schema === BUILD_V2 ? BUILD_SCHEMA_RE : PLAN_SCHEMA_RE;
      if (!nonEmpty(pointer.artifactId)) errors.push("supersession pointer requires artifactId");
      if (!RUN_ID_RE.test(pointer.runId ?? ""))
        errors.push("supersession pointer requires a runId");
      if (!schemaRe.test(pointer.schema ?? ""))
        errors.push("supersession pointer requires a same-kind /revision schema id");
    }
    if (!DATE_RE.test(record.supersession?.supersededAt ?? ""))
      errors.push("superseded record requires a supersededAt timestamp");
    if (!nonEmpty(record.supersession?.reason)) errors.push("superseded record requires a reason");
  } else if (record.supersession !== undefined) {
    errors.push("a supersession pointer is only valid on a superseded record");
  }
  return errors;
}

function migrationErrors(file, record, baseline) {
  const errors = [];
  if (!baseline || baseline.schema === record.schema) return errors;
  if (record.schema === PLAN_V2) {
    const survived = new Map(record.tasks?.map((task) => [task.taskId, task.status]) ?? []);
    for (const task of baseline.tasks ?? []) {
      if (task.status !== "pending" && task.status !== "in_progress") continue;
      if (!survived.has(task.taskId))
        errors.push(`migration dropped ${task.status} task ${task.taskId}`);
      else if (survived.get(task.taskId) !== task.status)
        errors.push(
          `migration changed ${task.taskId} status ${task.status} -> ${survived.get(task.taskId)}`,
        );
    }
  } else if (record.schema === BUILD_V2) {
    const active = new Set(record.control?.activeTasks ?? []);
    for (const taskId of baseline.control?.activeTasks ?? [])
      if (!active.has(taskId)) errors.push(`migration dropped activeTask ${taskId}`);
  }
  return errors;
}

// The canonical schema a supporting-data file declares, if it parses and names one.
function declaredOutputSchema(file) {
  try {
    const schema = parseJson(readFileSync(resolve(ROOT, file), "utf8"))?.schema;
    return OUTPUT_SCHEMAS.has(schema) ? schema : undefined;
  } catch {
    return undefined;
  }
}

function validateOutputRecords(registry) {
  const files = trackedFiles([".agents/research/*.json", ".agents/reviews/*.json"]);
  const failures = [];
  let validated = 0;
  let exempt = 0;
  for (const file of files) {
    const expected =
      OUTPUT_CLASSES.find(({ pattern }) => pattern.test(file))?.schema ??
      declaredOutputSchema(file);
    if (!expected) continue;
    const errors = [];
    try {
      const bytes = readFileSync(resolve(ROOT, file));
      if (LEGACY_OUTPUT_EXEMPTIONS.get(file) === createHash("sha256").update(bytes).digest("hex")) {
        exempt += 1;
        continue;
      }
      validated += 1;
      const record = parseJson(bytes.toString("utf8"));
      if (record.schema !== expected) {
        errors.push(`schema must be ${expected} (got ${JSON.stringify(record.schema ?? null)})`);
      } else {
        errors.push(...schemaErrors(registry, expected, record));
      }
    } catch (error) {
      errors.push(`unreadable: ${error.message}`);
    }
    if (errors.length) failures.push({ file, errors });
  }
  return { validated, exempt, failures };
}

function schemaErrors(registry, schema, record) {
  const structural = registry.validate(schema, record);
  if (structural.valid) return [];
  return structural.errors.map(
    (error) =>
      `${error.instancePath || "/"} ${error.message}${
        error.params?.additionalProperty ? ` (${error.params.additionalProperty})` : ""
      }`,
  );
}

async function main() {
  const quiet = process.argv.includes("--quiet");
  const registry = await loadSchemaRegistry({ root: ROOT });
  const { files, excluded } = enumerateCorpus();
  const failures = [];
  const records = new Map();
  let supersededCount = 0;

  for (const file of files) {
    const errors = [];
    const record = parseJson(readFileSync(resolve(ROOT, file), "utf8"));
    // .agents/builds records carry digest/transition contracts the JSON schema
    // alone does not check; run the build-state validator so a fabricated digest
    // or an invalid transition fails the gate.
    if (file.startsWith(".agents/builds/")) {
      const state = validateBuildState(record);
      for (const issue of state.errors) errors.push(`build-state: ${issue.message}`);
    }
    records.set(file, record);
    const schema = record.schema;
    const isV1 = schema === "csm-plan/1" || schema === "csm-build-state/1";
    if (!PLAN_SCHEMA_RE.test(schema ?? "") && !BUILD_SCHEMA_RE.test(schema ?? "")) {
      errors.push(
        `unexpected revision ${JSON.stringify(schema)} (want a csm-plan/* or csm-build-state/* schema id)`,
      );
    } else {
      const wantRevision = isV1 ? 1 : 2;
      if (record.schemaRevision !== wantRevision)
        errors.push(
          `schemaRevision must be ${wantRevision} for ${schema} (got ${JSON.stringify(record.schemaRevision)})`,
        );
      errors.push(...schemaErrors(registry, schema, record));
      errors.push(...supersessionErrors(record, schema));
      if (!isV1 && record.status === "superseded") {
        supersededCount += 1;
        const terminal =
          schema === PLAN_V2
            ? { state: "STOP", next: "none; closed as superseded" }
            : { state: "SUPERSEDED", next: "none (terminal)" };
        if (record.control?.currentState !== terminal.state)
          errors.push(`superseded record must close on a ${terminal.state} cursor`);
        if (record.control?.nextTransition !== terminal.next)
          errors.push(`superseded record must not be resumable (${terminal.next})`);
      }
      if (!isV1) errors.push(...migrationErrors(file, record, baselineOf(file)));
    }
    if (errors.length) failures.push({ file, errors });
  }

  // Supersession pointers must resolve to a same-corpus successor with matching
  // artifact/run identity (a typed pointer, not just a free-text note).
  for (const [file, record] of records) {
    const pointer = record.supersession?.supersededBy;
    if (!pointer) continue;
    const target = pointer.path ? records.get(pointer.path) : null;
    const errors = [];
    if (!target) errors.push(`supersession target not in corpus: ${pointer.path ?? "(no path)"}`);
    else {
      if (target.artifactId !== pointer.artifactId) errors.push("supersession artifactId mismatch");
      if (target.runId !== pointer.runId) errors.push("supersession runId mismatch");
    }
    if (errors.length) failures.push({ file, errors });
  }

  const outputs = validateOutputRecords(registry);
  failures.push(...outputs.failures);

  if (!quiet) {
    console.log(
      `outputs: ${outputs.validated} research/review records validated, ${outputs.exempt} legacy exemptions`,
    );
    console.log(`corpus: ${files.length} records (${excluded.length} excluded)`);
    console.log(`excluded: ${excluded.join(", ") || "(none)"}`);
    console.log(`superseded: ${supersededCount}`);
    for (const file of files)
      if (!failures.some((f) => f.file === file)) console.log(`ok   ${file}`);
  }
  for (const { file, errors } of failures) {
    console.log(`FAIL ${file}`);
    for (const error of errors) console.log(`     - ${error}`);
  }
  console.log(`validate-corpus-v2: ${files.length} records, ${failures.length} failures`);
  process.exitCode = failures.length === 0 ? 0 : 1;
}

main().catch((error) => {
  console.error(`validate-corpus-v2: ${error.stack ?? error}`);
  process.exitCode = 1;
});

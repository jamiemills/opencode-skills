import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const read = (rel) => readFileSync(resolve(ROOT, rel), "utf8");
const registryEntries = JSON.parse(read("schemas/registry.json")).entries.length;

test("config-inventory registry count matches the live registry", () => {
  const doc = read("docs/config-inventory.md");
  assert.ok(!/\b57[- ]entry\b|\b57 entries\b/.test(doc), "the stale 57-entry count remains");
  assert.ok(doc.includes(`${registryEntries} entries`), `must state ${registryEntries} entries`);
});

test("config-inventory no longer denies the existing config resolver", () => {
  const doc = read("docs/config-inventory.md");
  assert.ok(
    !/no suite-wide configuration loader, no `\.csm-skills\.json`/.test(doc),
    "the false 'no .csm-skills.json consumer' claim remains",
  );
  assert.match(doc, /trace-config\.mjs/);
});

test("enforcement-evaluator-spike names a script that exists", () => {
  const doc = read("docs/enforcement-evaluator-spike.md");
  assert.ok(!doc.includes("scripts/loop-guard.mjs"), "names a nonexistent script");
  assert.match(doc, /csm-build\/lib\/loop-guard\.mjs/);
  assert.ok(
    existsSync(resolve(ROOT, "csm-build/lib/loop-guard.mjs")),
    "the named script must exist",
  );
});

test("config-inventory does not mislabel csm-ddd caps as a host ceiling", () => {
  const doc = read("docs/config-inventory.md");
  assert.ok(
    !/\*\*host ceiling\*\*; CLI can only shrink/.test(doc),
    "the false narrow-only host-ceiling claim remains",
  );
  assert.ok(!/Narrow-only scan caps mirroring `DEFAULT_LIMITS`/.test(doc));
  assert.match(doc, /overridable up to the schema `maximum`/);
});

test("typed-decisions does not call the registered enforcement ids unregistered", () => {
  const doc = read("docs/typed-decisions.md");
  assert.ok(
    !/none is registered in\s+`schemas\/registry\.json`/.test(doc),
    "the stale 'none is registered' line remains",
  );
});

test("Makefile .PHONY lists the documented test targets", () => {
  const phony = (read("Makefile").match(/^\.PHONY:.*$/m) ?? [""])[0];
  for (const target of [
    "test-osv-audit",
    "test-progress-tracker",
    "regen-check",
    "test-decision-live-parity",
  ]) {
    assert.ok(phony.includes(target), `.PHONY must list ${target}`);
  }
});

const unwrapped = (rel) => read(rel).replace(/\s+/g, " ");
const has = (rel, ...patterns) => {
  const doc = flat(rel);
  for (const pattern of patterns) assert.match(doc, pattern, `${rel} must match ${pattern}`);
};
const lacks = (rel, ...patterns) => {
  const doc = flat(rel);
  for (const pattern of patterns)
    assert.doesNotMatch(doc, pattern, `${rel} must not match ${pattern}`);
};

test("A-18: trace policy docs state the Jev, unknown-value and exit-code rules", () => {
  for (const rel of ["AGENTS.md", "docs/action-traces-and-cleanup.md"])
    has(
      rel,
      /Jev[^.]*forces `?required`?[^.]*`CSM_TRACE_ENFORCE=off`/,
      /only `--no-require-trace`/,
      /case-insensitive/,
      /unknown value[^.]*`required`/,
      /`--approach`[^.]*`VERIFIED`[^.]*`REQUIRES_REVIEW`/,
    );
});

test("B-17: the publishOutput adapter contract is documented", () => {
  has(
    "docs/dynamic-worker-runtime.md",
    /publishOutput\(\{ request, output(, signal)? \}\)/,
    /outputArtifactRefs/,
    /no-artifacts/,
    /sandbox-publication-failed/,
  );
});

test("X-Ba-1: the external anchor recipe includes the anchor domain and key", () => {
  has(
    "docs/dynamic-worker-runtime.md",
    /anchorTrustDomain: "external"/,
    /workerAnchorKey/,
    /createExternalAnchor/,
  );
});

test("X-Bb-1: ledger, session, relay and redaction rules are documented", () => {
  has(
    "docs/dynamic-worker-runtime.md",
    /ledgerKey/,
    /ledgerRunId/,
    /sessionTimeoutMs/,
    /per-relay token/,
    /worker-removal-failed/,
    /invalid-target/,
  );
  has("docs/typed-decisions.md", /decision-adapter\/redaction\.mjs/, /plus `"?none"?`/);
});

test("X-E-2: the completion supervisor doc matches the supervisor's behaviour", () => {
  lacks(
    "docs/completion-supervisor.md",
    /fail-closed and silent/,
    /own deterministic loop guard/,
    /else by matching/,
    /csm-continue(-core)?\.(js|mjs):\d/,
    /install-opencode-plugin\.mjs:\d/,
  );
  has(
    "docs/completion-supervisor.md",
    /\.agents\/state\/csm-continue\.json/,
    /status-only/,
    /budget-state-unreadable/,
    /record-unreadable/,
    /provenance\.sourcePlan/,
  );
});

test("W12/doc-enforcement-model: the completion gate is described where it runs", () => {
  has(
    "docs/enforcement-model.md",
    /closePlan/,
    /appendPlanJournal/,
    /writePlanArtifact/,
    /validatePlanArtifact` does not/,
    /empty-plan/,
    /completion-gate-required/,
    /2026-10-01T00:00:00Z/,
  );
  has("docs/enforcement-compatibility.md", /completion-gate-required/);
});

test("X-D-1: cleanup, merge and reconcile docs match wt-session", () => {
  has(
    "docs/worktree-hygiene.md",
    /diverged/,
    /git stash apply <sha>/,
    /origin\/main/,
    /exits? non-zero/,
  );
  has(
    "docs/action-traces-and-cleanup.md",
    /no landed work of its own/,
    /current process directory/,
    /pack-bootstrap\.mjs/,
  );
});

test("W29/doc-action-traces: redaction, torn tails and verifier arguments", () => {
  has(
    "docs/action-traces-and-cleanup.md",
    /pattern-based/,
    /tornTailBefore/,
    /incomplete/,
    /16 MiB/,
  );
});

test("W29/readme-guard: the owned-path commit note says to format first", () => {
  has("README.md", /In that mode the formatter only checks, so format first\./);
});

test("F-12: the README does not claim incomplete searches are reported", () => {
  lacks("README.md", /incomplete searches/);
});

test("C-15: rollout docs state the measurement and pointer rules", () => {
  has(
    "docs/rollout-policy.md",
    /non-finite or negative measurements/,
    /zero control p99/,
    /only if the fenced version was (the )?active/,
    /version-fenced/,
  );
  has("docs/config-inventory.md", /negative measurements/, /only if the fenced version was/);
});

test("C-16, W01, A-03: orchestration store docs", () => {
  has(
    "docs/config-inventory.md",
    /recon:<childRunId>:<n>/,
    /`"dispatched"` is (not|non-)/,
    /StaleFenceError[^.]*without a valid token|without a valid[^.]*token[^.]*StaleFenceError/,
    /receipt-<run>-<phase>-r<N>/,
  );
  lacks("docs/config-inventory.md", /Known pre-existing orchestrator quirk/);
});

test("X-C-4, W24, W25: config-inventory cites functions and current behaviour", () => {
  lacks(
    "docs/config-inventory.md",
    /lib\/durable-json\/index\.mjs:\d/,
    /csm-upload\/scripts\/upload\.mjs:\d/,
    /csm-autoresearch\/lib\/optimizer\/index\.mjs:\d/,
    /default stop reason `"trial_budget"`/,
    /nothing invokes them yet/,
    /Exactly two run-owned artifacts/,
  );
  has(
    "docs/config-inventory.md",
    /candidates_exhausted/,
    /csm-autoresearch-report\/2/,
    /date the run started/,
    /created exclusively/,
    /-test-package\.json/,
  );
});

test("I-19: the evaluator spike quotes the current autoresearch wording", () => {
  lacks("docs/enforcement-evaluator-spike.md", /own their score/);
  has("docs/enforcement-evaluator-spike.md", /Candidates never own their evaluator/, /scoreOutput/);
});

test("W25: the evaluator spike cites sections, and its quotes are still in the sources", () => {
  const doc = "docs/enforcement-evaluator-spike.md";
  lacks(doc, /SKILL\.md:\d/, /index\.mjs:\d/, /\(`:\d/);
  has(doc, /Core Rules/);
  const unwrapped = (rel) => read(rel).replace(/\s+/g, " ");
  const autoresearch = unwrapped("csm-autoresearch/SKILL.md");
  for (const quote of [
    "Deterministic hard gates outrank targets, LLM proposals, and LLM judges",
    "declared threshold and all hard gates pass",
  ]) {
    assert.ok(autoresearch.includes(quote), `autoresearch SKILL.md no longer says: ${quote}`);
    assert.ok(unwrapped(doc).includes(quote), `spike no longer quotes: ${quote}`);
  }
});

test("W25: config-inventory names the callers of the skill config adapters", () => {
  const doc = "docs/config-inventory.md";
  lacks(doc, /nothing invokes (them|the adapters) yet/i, /csm-make-tests\/SKILL\.md:\d/);
  has(doc, /`scripts\/run-orchestrator\.mjs` \(`--config`\)/, /`lib\/evals\/orchestration`/);
  // Ground truth for those sentences.
  assert.match(read("scripts/run-orchestrator.mjs"), /csm-orchestrate\/lib\/config\.mjs/);
  for (const skill of ["orchestrate", "plan", "make-tests"])
    assert.ok(read("lib/evals/orchestration/index.mjs").includes(`csm-${skill}/lib/config.mjs`));
});

test("X-A-4: the typed decisions runbook cites functions, not lines", () => {
  lacks("docs/typed-decisions-runbook.md", /run-orchestrator\.mjs:\d/);
});

test("P0C/doc-keep-staging: release docs keep the tarball where it is needed", () => {
  has("bootstrap/publication-runbook.md", /--keep-staging/, /kept by the `--release`/);
  has("bootstrap/release-checklist.md", /--keep-staging/);
});

test("X-J-2: the publishing defect list points at the regeneration targets", () => {
  lacks("PUBLISHING-DEFECTS.md", /no Make target for regeneration/);
  has("PUBLISHING-DEFECTS.md", /make regen\b/, /make regen-check/);
});

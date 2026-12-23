---
name: csm-autoresearch
description: Orchestrate bounded, evaluator-owned hill climbing over declared functions or evolution regions with registered, trusted-local, or gated generated sources. Use ONLY on an explicit autoresearch or evaluator-optimization request; never plans or implements production changes.
---

# CSM Autoresearch

## Progress Tracker

Progress tracking is ON by default for every invocation. Create and maintain a
versioned `csm-skill-progress/1` JSON record via `lib/progress-tracker.mjs` (update it only through `node lib/progress-tracker.mjs update <record> M<id>=<status>[:<fraction>]`, which derives `overallPercent` and normalizes statuses — never hand-edit the JSON); it supplements this skill's lifecycle,
artifacts, permissions, receipts, and evidence and never replaces them.
Declare 3–6 milestones before work begins, each with a positive weight; weights
must total exactly 100%.

Render one overall horizontal bar and one horizontal milestone row as work advances:

```text
TASK PROGRESS  [████████████████░░░░░░░░░░░░] 53%
Milestones
[Declare ✓ 20%] [Generate ✓ 15%] [Evaluate ▶ 45%] [Select ○ 20%]
```

The milestone row has no per-milestone progress bars. Use `✓` complete, `▶` active, and `○` pending. Calculate `completed_weight + active_weight × verified_fraction` using named checkpoints actually completed by this skill. Retries retain one logical item and weight and never add credit. If scope cannot be estimated honestly, emit `TASK PROGRESS  not estimated` and keep it indeterminate. Unknown, skipped, cancelled, blocked, failed, and incomplete work is never silently complete. For a scope change, record old/new scope, reason, and revised weights before recalculating; discarded work gets no retroactive credit. `--quiet-progress` suppresses tracker bars and milestone text only; it never disables tracking, changes JSON state, hides blockers, or suppresses required lifecycle, safety, receipt, or evidence output. `--progress` is never required to activate tracking. At every state transition and at SAVED/COMPLETE/BLOCKED/PAUSED, render the bar and persist the record via `node lib/progress-tracker.mjs update ...` to `.agents/progress/<date>-<goal-slug>-<run-id>-progress.json`, indexed in `.agents/README.md`.

Run a bounded generate-evaluate-select loop over one declared mutation surface.
The CSM owns orchestration, proposals, selection, approval, and durable
artifacts. A separate evaluator owns candidate execution, metrics, hard gates,
resource limits, and status. Candidates never own their evaluator. A candidate
owns no score only when the host supplies `scoreOutput` to the generated or
trusted-local provider: its return value is then output that the host scores.
Without it, and always for registered callables, the return value is read as the
metrics, so treat those metrics as candidate-reported.

Every response from the generated and trusted-local providers says which applies
in `provenance.limits.metricsSource` (`host-scored` or `candidate-reported`), and
the provider exposes the same value as `metricsSource`. Their `requireScorer`
option (default `false`, also accepted by `createDockerGeneratedProvider`) refuses
construction without `scoreOutput`.

## Interface

- Consumes: an explicit run contract, one declared callable or evolution region,
  deterministic evaluator policy, datasets, and a bounded trial budget.
- Produces: bounded JSONL evaluator exchanges, append-only ledger at
  `.agents/autoresearch/<yyyy-mm-dd>-<run-id>-ledger.jsonl`, and an atomic report
  at `.agents/autoresearch/<yyyy-mm-dd>-<run-id>-report.json` (the date is the
  day the run started; a resume keeps it), validated by
  `csm-autoresearch-report/1` (`schemas/report.schema.json`). A run blocked
  before its baseline was measured writes `csm-autoresearch-report/2`
  (`schemas/report.v2.schema.json`), which carries the real baseline status.
- Hands off: a rejected, quarantined, or approval-ready artifact set; protected
  promotion remains a separate human decision.
- Never invokes: csm-bdd-tdd, csm-browse, csm-build, csm-grill, csm-plan, csm-review, csm-scan, csm-upload, csm-deep-research, csm-make-tests, csm-review-python, csm-ddd

## Activation Boundary

Activate only after an explicit request to optimize a declared function,
benchmark, prompt, or evolution region using the autoresearch evaluator. A
general implementation, refactor, benchmark request, or request to change the
evaluator is not activation. Refuse or ask for the missing contract when the
target, metric, mutation allowlist, budget, or validation partition is absent.

The three source modes are intentionally different:

- `registered`: a pre-registered callable identified by stable ID and hash;
  deterministic execution may run without a sandbox, subject to policy.
- `trusted-local`: a user-declared local source snapshot; execute only from an
  explicit source/dependency/mutation allowlist, reject undeclared workspace
  imports and symlinks, enforce the snapshot byte cap during copying, and keep
  evaluator or policy files outside the candidate boundary. A candidate with its
  own entry module is declared in `candidateSources` (id to path and hash);
  otherwise it runs the declared source.
- `generated`: hostile candidate source; remain blocked unless a verified
  sandbox provider and explicit generated-mode gate are present. Never fall back
  to an ordinary subprocess.

## Core Rules

- Treat evaluator, tests, fixtures, dependencies, credentials, policy, clocks,
  and audit storage as immutable and outside the candidate boundary.
- Mutate only declared callables or evolution regions; reject path and diff
  scope violations before execution.
- Use bounded JSONL: one request produces one response, with byte, line, field,
  candidate, and proposal limits enforced before parsing or execution.
- Deterministic hard gates outrank targets, LLM proposals, and LLM judges.
  Judge output is blinded, advisory, ordinal or pairwise, and never accepts a
  hard failure. Live adapters are unconditionally refused until a live transport ships (`DEF-EVAL` resolution, egress policy, credentials, and budgets are reserved preconditions for that future transport, not a reachable path today); the default is a deterministic stub.
- Record every attempt, retry, exclusion, timeout, policy violation, and
  quarantine in the append-only ledger. Never silently discard a trial.
- Target mode stops when the declared threshold and all hard gates pass. Hill
  climb keeps only a materially better incumbent with all gates passing.
- Population search is disabled until measured stagnation or a declared
  diversity need activates its policy. Promotion of protected changes requires
  human approval and exact rollback identity.
- Redact secrets, credentials, absolute paths, and provider payloads from
  persisted provenance.

## Autoresearch State Machine

`INTAKE -> BASELINE -> PROPOSE -> SCREEN -> EVALUATE -> VALIDATE -> DECIDE -> LEDGER -> STOPPED`

### 1. INTAKE

Require the run contract, target, metric, mutation boundary, validation partition, and bounded budget.
`budget.timeoutMs` is the time available for trials: no new trial starts once it
is spent, and each evaluation is bounded by the execution limits.
`budget.timeoutMs` is counted over the whole run, across resumes. What is counted is the time of each candidate's evaluations and of its held-out validation; the baseline evaluation is not counted. A resume counts a trial's time only if the run that spent it went on to record the trial's decision or quarantine, or that its validator threw. The time of a trial cut off before that (for example by a killed process) is not counted, even when its evaluation or validation was already recorded.
`budget.maxCost` is refused because no evaluator reports cost. The mutation
boundary is checked against the `changedPaths`, `paths`, `changedBytes` and
`diff` that a candidate declares.

### 2. BASELINE

Measure and persist the incumbent before proposing candidates.

### 3. PROPOSE

Generate bounded hypotheses or diffs through the configured proposer.

### 4. SCREEN

Deduplicate and run deterministic schema, scope, and fast safety checks.

### 5. EVALUATE

Run the candidate through the evaluator helper and collect bounded observations.

### 6. VALIDATE

Apply hard gates, repeated measurement, held-out validation, and anomaly checks.

### 7. DECIDE

Keep, reject, quarantine, or route to approval; advisory judges never override hard failures.

### 8. LEDGER

Append the complete trial event, provenance, artifacts, and decision atomically.

### 9. STOPPED

Stop on target, budget, stagnation policy, human decision, or an explicit blocker.

`ARCHIVE -> (PROPOSE | APPROVAL | STOPPED)` is the future population-search
extension, activated only by the policy. `APPROVAL -> (PROMOTE | ROLLBACK | STOPPED)`
is human-mediated. `BLOCKED` is terminal for missing sandbox, open `DEF-EVAL`,
invalid contracts, or policy violations; it cannot be retried by changing the
status alone.

`promote()` compares the approved content hash with the candidate's content only when the caller passes `hashContent`; without it the hash is caller-declared.
`hashContent` is called with the normalised candidate that apply receives, may
be async, and its result must equal `approval.contentHash`.

## Artifact Contracts

Schemas in `schemas/` are the machine interface. `run-contract.schema.json`
defines source modes, metrics, mutation boundaries, and budgets.
`evaluator-request.schema.json` and `evaluator-response.schema.json` define one
bounded JSONL exchange and its status taxonomy. `policy.schema.json` defines
target, hill-climb, hard gates, and staged population activation.
`ledger-event.schema.json` and `report.schema.json` define durable provenance,
decisions, quarantine, approval, and rollback. `llm-adapter.schema.json`
defines provider-neutral proposal and advisory-judge messages.

## Never-Invoke Boundary

This skill is terminal. It may consume cited artifacts, but it does not dispatch
another CSM skill. A later task or user may explicitly invoke a separate skill
using these artifacts; that handoff is not an invocation by this skill.

## Done Criteria

- Contract and all exchanged artifacts validate against the shipped schemas.
- Baseline, candidate, hard-gate, target/hill-climb decision, and provenance
  records are present for every trial.
- Generated source is blocked without verified sandbox evidence, and live LLM
  behavior is blocked while `DEF-EVAL` remains unresolved.
- Report and ledger are complete, redacted, append-only/atomic as applicable,
  and promotion has an explicit approval or remains approval-pending.

## Worker Policy

- Execution: `verified-sandbox` isolation, `tmpfs` workspace, no network, no credentials, attestation required.
- Decomposition: `population` (bound 1000); roles: proposer, judge, evaluator.
- Bounds: maxConcurrency 4, maxDepth 2, maxAgents 64, maxItems 1000.
- Milestones: Frame 20 · Execute 50 · Verify 20 · Close 10.

## Optional Jev Advisory

When Jev is opted in, the advisory judge may consult the
`autoresearch-judge-ranking` point through the `csm-orchestrate` consult seam.
The deterministic hard gates and the evaluator-owned metrics outrank the judge,
the existing blinded judge is the fallback, and absent or disabled behavior is
unchanged.

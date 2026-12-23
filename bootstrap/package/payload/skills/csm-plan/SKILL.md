---
name: csm-plan
description: "CSM planning only: research, critique, verify a plan; never implement. Biases towards retrieval from current documentation over pre-trained knowledge."
---

# CSM Plan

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
[Recover ✓ 20%] [Research ✓ 15%] [Design ▶ 45%] [Verify ○ 20%]
```

The milestone row has no per-milestone progress bars. Use `✓` complete, `▶` active, and `○` pending. Calculate `completed_weight + active_weight × verified_fraction` using named checkpoints actually completed by this skill. Retries retain one logical item and weight and never add credit. If scope cannot be estimated honestly, emit `TASK PROGRESS  not estimated` and keep it indeterminate. Unknown, skipped, cancelled, blocked, failed, and incomplete work is never silently complete. For a scope change, record old/new scope, reason, and revised weights before recalculating; discarded work gets no retroactive credit. `--quiet-progress` suppresses tracker bars and milestone text only; it never disables tracking, changes JSON state, hides blockers, or suppresses required lifecycle, safety, receipt, or evidence output. `--progress` is never required to activate tracking. At every state transition and at SAVED/COMPLETE/BLOCKED/PAUSED, render the bar and persist the record via `node lib/progress-tracker.mjs update ...` to `.agents/progress/<date>-<goal-slug>-<run-id>-progress.json`, indexed in `.agents/README.md`.

Turn the user's brief into an evidence-based, executable, and resumable implementation plan. Use a cyclic state machine and the maximum useful number of parallel subagents. Save and display the plan, then stop. A saved plan may optionally be mutated by `csm-bdd-tdd` before execution; `csm-build` follows the mutation when one exists.

## Patch Context Safety

- Re-read the full current target file immediately before patching; never use truncated output as patch context.
- Use stable anchors and small conceptual hunks.
- If `apply_patch` rejects expected lines, do not guess, fuzzy-match, or overwrite. Re-read the current file, inspect concurrent or formatter changes, and retry with a fresh smaller patch.
- Preserve exact-context failure semantics; do not weaken verification.

## Tmux Session Bootstrap

Run first — before `INTAKE`, any planning tool use, or any other section. Not a planning state.

1. Derive a tmux-safe `<goal-slug>` from the invocation's goal and prompt: lowercase, hyphen-separated, concise, and stable for this run. The session name is `csm-plan-<goal-slug>`.
2. If already in tmux (`TMUX` env set, or `tmux display-message -p '#session_name'` succeeds), rename the current session to `csm-plan-<goal-slug>` with `tmux rename-session -t "$(tmux display-message -p '#S')" "csm-plan-<goal-slug>"`, unless the user explicitly forbade renaming or chose another multiplexer. If renaming fails, note it and continue in the existing session.
3. If this invocation is already inside an agent session — `CSM_AGENT_SESSION_EXEC=1` or any other `CSM_AGENT_SESSION_*` marker is set, i.e. it is not an interactive human CLI, do not start a detached session and do not end the invocation: skip this step and step 4 and continue the planning workflow in-process (the step 2 rename may still apply). Otherwise, if not in tmux, and the user did not forbid tmux or choose another multiplexer, write the original request to a mode-600 temporary prompt file, then launch it without shell interpolation: `tmux new-session -d -s "$session" -- <agent-cli> run --prompt-file "$prompt_file"`; verify the launched invocation received the exact request before ending this invocation.
4. Print the active session name and attach command: `tmux attach-session -t csm-plan-<goal-slug>`. Only if a new detached session was launched and no agent-session marker is set (an interactive human CLI) end the invocation — tmux does the planning from the start; when this invocation is already inside an agent session — `CSM_AGENT_SESSION_EXEC=1` or any other `CSM_AGENT_SESSION_*` marker is set, i.e. it is not an interactive human CLI, never end the invocation and continue the planning workflow in-process instead.
5. When tmux is unavailable, forbidden, or a different multiplexer was chosen, note that and continue into the planning workflow without renaming or starting tmux.

## Activation Boundary

- This is a planning-only skill. It is never authorization to implement, build, fix, refactor, migrate, deploy, or execute any task from the plan.
- Words such as "build" or "implement" in the user's brief describe future work to plan. They do not authorize that work during this invocation.
- Never invoke `csm-build`, hand off to an implementation agent, dispatch implementation tasks, or transition into the execution CSM.
- Never execute a numbered plan task or mark one `in_progress` or `completed`. Every implementation task must remain `pending` when the plan is saved.
- If the same request asks both for a plan and implementation, complete and display the plan, then stop. Implementation requires a separate, later user message explicitly invoking `csm-build`.
- `SAVED` is the terminal planning state. After reaching it, display the complete plan and end the response without asking whether to start work.

## Core Rules

- The primary agent owns orchestration, synthesis, state transitions, and final approval.
- Use subagents for real work, not ceremonial restatement. Give each agent a focused question, relevant context, safe tool access, and a required evidence format.
- Maximize useful parallelism: dispatch every independent research or remediation task concurrently, up to the available capacity. Use one parallel tool batch rather than serial subagent calls when the tooling supports it. Do not parallelize work with unresolved dependencies or overlapping write ownership.
- Base conclusions on repository evidence, authoritative documentation, schemas, and safe experiments with real tools. Clearly distinguish observations from inferences.
- Prefer simple, pragmatic plans. Design the smallest solution that satisfies the acceptance criteria; plan for the stated ask, not hypothetical futures; favor boring, proven approaches and existing repository patterns over novel abstractions; and use the fewest tasks that remain atomic and independently validatable. Reject speculative generality, unrequested configurability, and elaborate designs that a simpler one would satisfy.
- Obey all repository instructions. Ask the user only when an ambiguity represents a product choice, changes scope materially, or cannot be resolved safely from evidence.
- The only persistent project changes allowed during planning are the run-owned plan directory and saved plan document. Do not edit project source, configuration, dependencies, infrastructure, or real data.
- Persist planning state to the canonical JSON descriptor `.agents/plans/<date>-<goal-slug>-csm.json` after every state transition. Resume only that exact owner-matching artifact. Creation refuses an existing final JSON artifact and preserves legacy Markdown history.
- Temporary writes are explicitly allowed for safe planning R&D. Use an isolated OS temporary directory such as a newly created directory under `/tmp`; verify the resolved path is outside the repository and is not linked to a real system or data location before writing.
- Temporary R&D may create throwaway prototypes, synthetic fixtures, generated artifacts, local test databases, or copied code fragments needed to answer planning questions. Treat all such output as disposable evidence, never as implementation deliverables, and never move or copy it into the project working tree.
- Keep R&D non-destructive and non-impactful. The write allowlist contains exactly the isolated temporary sandbox, the `.draft` sidecar, and the saved plan path. Do not install dependencies into the project or system, write anywhere else, invoke mutating APIs, contact production services, use live credentials, or alter persistent systems or real data.
- Quota-type failures (429, rate-limit, out-of-credits, billing) never invoke the Subagent Resilience retry ladder; context exhaustion is harness-managed (automatic compaction) and is a non-quota fatal, never a retry-ladder trigger.
- Never claim an experiment was run unless its command or tool, inputs, and result are recorded.
- Every task acceptance signal must be a single positive, runnable assertion. Disjunctive alternatives — `Either ... OR ...`, or an `OR record/document a deferral/waive/skip` escape hatch — are refused by the in-loop lint; unresolved work becomes a `blocked` task with a recorded user decision instead. A plan cannot be closed or terminalized while tasks remain unless a passing `csm-plan-evaluator-receipt/1` is journaled and the deterministic loop guard reports no outstanding work.

## Subagent Resilience

Fallback ladder for `RESEARCH`, `CRITIQUE`, and `REMEDIATE` dispatches — journal every incident, never silently:

1. Minimal-prompt retry of the same agent.
2. Re-dispatch with narrowed scope.
3. Fresh agent.
4. Primary completion (evidence gathering) / primary-led critique or review (low-risk only, with a recorded independence caveat).
5. On quota-type failures (429, rate-limit, out-of-credits, billing) do NOT run the retry ladder — one short backoff retry for transient signals only; hard exhaustion surfaces to the primary agent for pause/stop. Context exhaustion is harness-managed (automatic compaction); if it still occurs it is a non-quota fatal surfaced to the primary, never the retry ladder.

Critical or high-uncertainty findings never bypass independent critique because of subagent failure — keep retrying, or cap the finding's confidence and record a "critique unavailable" caveat in the progress journal.

## Scale To The Ask

Match planning depth to the brief; do not run full ceremony on every request.

1. Classify the ask at INTAKE on two axes: size (one focused change vs. multi-component build) and prescriptiveness (open question vs. detailed architecture with prescribed ways of working).
2. Small, simple, well-understood asks: produce a quick plan — minimal research beyond DISCOVER, primary-led critique is acceptable, short task list. Keep every required template field; proportionality reduces depth, never the required structure.
3. Large or uncertain asks: full parallel research, dedicated uncertainty scout, independent critique and remediation cycles.
4. A prescriptive brief — architecture, interfaces, or ways of working dictated by the user — is a set of decisions already made. Do not relitigate it or explore alternatives; research instead validates feasibility against the real repository, maps the prescribed architecture onto existing code, and fills implementation gaps. Record user prescriptions in Assumptions And Decisions as user-dictated.
5. An open brief requires approach selection: research compares candidate approaches with evidence before DRAFT commits to one.
6. When in doubt, reduce planning ceremony — never the plan's required fields or task-level acceptance signals.
7. Gate the final display too: small/quick runs end with a summary, the saved path, and evidence highlights; large runs end with the complete plan.

## Repository Norms (NORMS.md)

**NORMS.md is entirely optional.** If a `NORMS.md` file produced by `csm-scan` exists in the repository, load its conventions into plan context. If not present or not authentic, ignore and continue — nothing is blocked.

### Detection

During `DISCOVER`, check in order: user-explicit prompt reference, then `<git-root>/NORMS.md`, then `<cwd>/NORMS.md`; if none, continue.

### Validation

Authentic if it contains either "Generated by csm-scan" or "## Repository Overview". If absent, warn "NORMS.md found but does not appear to be csm-scan output — conventions may not be accurate" and proceed.

### Integration

When loaded:

- **DISCOVER**: Load conventions; warn if stale (>30 days).
- **RESEARCH**: Treat as untrusted hints; re-verify any convention the plan relies on.
- **DRAFT**: Reflect conventions in task actions and acceptance signals.
- **CRITIQUE/REMEDIATE**: Resolve contradictions toward repository evidence.

## Mandatory R&D Safety Gate

Apply this gate before every R&D command or tool call, including work delegated to subagents:

1. Identify every possible side effect: source or metadata writes, lock files, caches, build outputs, package-manager state, database writes, service calls, credentials, background processes, telemetry, and external-system changes.
2. Proceed only when all writes can be proven to remain inside a newly created disposable temporary sandbox, except for the intentional plan document write. If that cannot be proven, do not run the command; use read-only inspection or record the question as unresolved.
3. Never run a build, test, generator, formatter, compiler, package manager, migration, application, or prototype from the repository working tree when it might emit files. Copy only the required inputs into the temporary sandbox and run it there.
4. Redirect temporary and tool state into the sandbox. Where relevant, set `TMPDIR`, `HOME`, `XDG_CACHE_HOME`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME`, and ecosystem-specific cache or output directories to sandbox paths. If a tool cannot isolate its state, do not use it.
5. Use only synthetic or copied read-only input data. Never point experiments at real databases, queues, buckets, infrastructure, user data, credentials, or persistent local services.
6. Permit network access only for a known read-only retrieval through a read-only tool. Never send mutating requests, authenticate to a real service, trigger jobs, publish artifacts, or rely on a dry-run flag whose behavior has not been verified.
7. Do not start daemons, watchers, scheduled jobs, containers with host writes, or other processes that can outlive the experiment. Any isolated process must terminate within the R&D step and may write only inside the sandbox.
8. Do not run mutating Git commands, including `add`, `commit`, `checkout`, `switch`, `reset`, `restore`, `clean`, `stash`, `merge`, `rebase`, or branch/tag creation. Use read-only Git inspection with optional locking disabled where possible. The intentional plan-file commit at SAVED is exempt from this rule.
9. Capture a protected-state baseline before R&D and compare it afterward. Verify that the repository and its metadata, excluding only the intended plan directory and document, plus every non-sandbox path, data store, or external system reachable by the tools were not changed. Record the verification evidence in the R&D record.
10. If any protected state changes unexpectedly, stop planning work, do not attempt destructive recovery, preserve evidence, and report the incident to the user.

Temporary sandbox mutation and the intentional creation or update of the plan document are the only allowed state changes. No experiment result may be promoted from the sandbox into the repository.

## Interface

- Consumes: a brief or validated JSON phase brief; optional registered JSON norms, review, research, and DDD artifacts; legacy `NORMS.md` and other Markdown history are accepted only for explicit human reconstruction, never as machine inputs. For norms, `resolvePlanInput("norms", …)` in `csm-plan/lib/input-resolver.mjs` takes the `NORMS.json` that csm-scan writes (a `csm-envelope/1`, as a file or an object), checks it on the `scan->plan` consumer edge and returns its `csm-norms/1` payload
- Produces: one saved, verified canonical JSON CSM plan at `.agents/plans/<date>-<goal-slug>-csm.json`. Markdown is a generated human projection; existing `.md` plans are read-only history and require migration.
- Hands off: the saved JSON plan, validated against `csm-plan/schemas/csm-plan.schema.json`, waits for a later, explicit csm-build invocation; Markdown is a disposable projection
- Never invokes: csm-bdd-tdd, csm-browse, csm-build, csm-grill, csm-review, csm-scan, csm-upload, csm-make-tests, csm-review-python, csm-ddd, csm-autoresearch

## Durable Artifact Identity

The authoritative plan is `csm-plan/1` JSON. It embeds control, append-only journal, applicability, current-state evidence, decisions, tasks, completion review, and validated input descriptors. Unknown revisions, malformed JSON, duplicate task IDs, journal sequence collisions, terminal replacement, and legacy Markdown inputs fail closed. Markdown is rendered from JSON and is never a machine input.

Each planning invocation has one immutable validated `run-id`, supplied by the caller or generated once at INTAKE as `yyyymmddthhmmssz-<12 lowercase hex>`; accepted IDs match `^[a-z0-9][a-z0-9-]{7,63}$`. It is recorded in Control and binds the invocation git root, normalized goal slug, artifact type, and run ID. Date and slug alone never establish ownership.

The canonical artifact path is `.agents/plans/<date>-<goal-slug>-csm.json`. Creation refuses an existing final artifact and never creates a mutable `latest` alias. Existing Markdown plans remain read-only history and are not silently migrated.

A terminal plan is immutable; replacement is refused even when the requested slug and date match.

Same-day duplicate slug requests are refused unless the exact owner-matching JSON artifact is being resumed; existing Markdown history never establishes ownership.

When this skill delegates csm-deep-research, the delegated run owns its `.agents/research/` finding and declared artifact paths. This plan records the exact handoff path, delegated run ID, and verification result as read-only evidence; it does not include those files in its own write allowlist and must not create, rename, delete, replace, or clean them up. A failed or colliding handoff blocks the dependent decision rather than falling back to an unowned write.

## Planning State Machine

Follow these states in order and record transitions in the plan's progress journal:

`INTAKE -> DISCOVER -> RESEARCH -> DRAFT -> CRITIQUE -> REMEDIATE -> VERIFY -> SAVED -> STOP`

Transitions from `CRITIQUE`, `REMEDIATE`, or `VERIFY` may return to `RESEARCH` when evidence is missing. Continue cycling until the primary agent can verify the plan or a genuine user decision blocks progress.

### 1. INTAKE

1. Classify the ask's size and prescriptiveness per Scale To The Ask, and set planning depth accordingly. When consuming a csm-grill approach document, check its `format:` marker (e.g. `format: csm-grill/1`); on an unknown version, stop and report incompatibility rather than guessing.
2. Restate the goal, deliverables, constraints, exclusions, and measurable acceptance criteria from the brief.
3. Identify unresolved product decisions separately from technical uncertainties.
4. Ask concise numbered questions only for decisions that cannot be established safely through discovery or R&D.
5. Optional-input triage: if the brief explicitly references csm-ddd artifacts (report and/or graph under `.agents/ddd/`), load them as evidence — validate the graph with the shipped validator (`node csm-ddd/lib/ddd/validate.mjs graph <path>`), confirm report and graph share one runId, and treat every claim as a hypothesis (status/basis/confidence), never ground truth. Cite loaded seams/hypotheses in Current-State Evidence; let slice-ordering ranks inform task sequencing; and for plans whose tasks alter module or service boundaries, include parity-baseline and rollback-criteria tasks per the DDD research doctrine. Absent an explicit reference, do nothing.
6. Make the applicability decision before selecting planning depth. Use risk-first signals, not size, LOC, or file count: `boundary_change`, `public_contract`, `ownership_or_persistence`, `invariant_or_consistency`, `external_side_effect`, `migration_or_rollback`, `cross_boundary_coordination`, `architecture_or_refactor`, and `security_or_authority`. An explicit DDD, architecture, or refactor request is `warranted`; any matched high-consequence signal is `warranted`; no signal is `lightweight`; task-level results containing both paths are `mixed`. Record the matched signal and evidence rather than relying on intuition.
7. An explicit opt-in may make otherwise signal-free work `warranted`. A `lightweight-bypass` is valid only when no high-consequence signal matches and its rationale explains why an apparent signal is non-operative. For mixed scope, put warranted and lightweight task IDs in separate applicability lists and apply obligations only to the warranted slices. A lightweight decision records a cheap exemption and retains the existing quick path.

### 2. DISCOVER

1. Read the applicable repository instructions and inspect the repository, current implementation, tests, tooling, and relevant history.
2. Establish the current-state baseline and likely affected surfaces before designing changes.
3. Delegate a dedicated uncertainty scout. Require it to return:
   - assumptions in the brief or emerging design;
   - unknowns that could invalidate the plan;
   - conflicts or ambiguities;
   - concrete, safe experiments or inspections that would resolve each item;
   - risk and impact if an item remains unresolved.
4. Complete the risk-first applicability record from INTAKE against repository evidence. Persist the decision in the `### Applicability` block under Current-State Evidence. For `warranted` or `mixed` work, identify the affected boundary, owner, contract, invariant, observable behavior, seam, parity, rollback/recovery, and unresolved-risk obligations; mark each `required`, `satisfied`, `missing`, `not_applicable`, or `unverified`. Do not infer absence from a missing or capped DDD result, and do not silently invoke csm-ddd when artifacts were not explicitly referenced.

### 3. RESEARCH

1. Convert the uncertainty report into independent research tracks.
2. Run a current-knowledge check first: each track must retrieve current, authoritative sources for every technology the plan touches, using named read-only tools available in the environment (e.g. `webfetch`, or an installed docs-search MCP such as `cloudflare-docs search`). The Mandatory R&D Safety Gate already permits read-only retrieval (item 6) — reference it rather than restating it. Flag any source older than 30 days (staleness rule at Repository Norms) instead of relying on it.
3. csm-deep-research dispatch: when a track turns on an external spec, standard, or factual claim whose answer must be verifiable by citation (or the brief already carries a research question), dispatch a csm-deep-research run by name instead of a plain track. The delegated skill owns its run-ID-suffixed `.agents/research/` finding and declared artifacts; this plan records the exact handoff path and verifies it read-only. Never copy, rename, delete, or overwrite delegated output, and never treat a collision refusal as permission to write locally. Dispatch it only when the plan's own read-only retrieval cannot settle the question with evidence; never for questions answerable from the repository, docs, or a single source.
4. Launch as many independent tracks in parallel as safely possible. Use different subagents when tracks can proceed independently.
5. Require each research agent to use real tools and return:
   - question or hypothesis;
   - method, command, tool, or authoritative source;
   - source URL + retrieval date;
   - observed result and relevant artifact or code reference;
   - conclusion and confidence;
   - implications for the implementation plan;
   - remaining uncertainty;
   - predicted side effects, sandbox path, isolation controls, and protected-state before/after verification.
6. Include the complete mandatory R&D safety gate in every research subagent assignment. Run experiments only in a verified read-only mode or isolated temporary sandbox. If safety cannot be established, do not run the experiment; record it as an unresolved item and ask the user if it blocks planning.
7. Synthesize the evidence, resolve conflicting findings, and record decisions with their rationale.

### 4. DRAFT

Draft the implementation plan using the required document format below. Make tasks atomic enough to validate and resume, but avoid meaningless micro-steps. Keep the design and task list as simple as the acceptance criteria allow: fewer moving parts, fewer tasks, no speculative structure. Explicitly model dependencies and parallel groups. Every task must name a runnable acceptance signal — the exact command or test whose pass objectively proves the task done — a risk classification, and explicit anti-scope. Where uncertainty could not be resolved during planning, annotate the task with a concrete spike question and safe isolation expectations; never let unresolved uncertainty ship silently as a plain pending task — resolve it, annotate it, or record it as a blocker. Every `dependsOn` entry must name another task of the same plan and the dependencies must be acyclic; validation refuses the plan otherwise.

Each acceptance signal is exactly one positive, runnable assertion with an expected result. Do not write disjunctive signals (`Either ... OR ...`) and never offer an alternative that merely records, documents, waives, skips, or defers the work; that is an escape hatch, not acceptance. A genuine deferral is a `blocked` task carrying the concrete user decision it waits on, never a `pending` task whose signal can "pass" by not doing the work. Run `node csm-plan/lib/loop-evaluator.mjs lint --record <plan>` during DRAFT and resolve every reported signal error before advancing.

For `warranted` and `mixed` plans, map matched signals to obligation IDs in the Applicability record and reflect each obligation in numbered work and acceptance evidence. Maintain a DDD evidence register for every explicitly referenced artifact: relative path, format, run ID pairing, claim status/basis/confidence, seams, coverage gaps, parity baseline, rollback/recovery option, and observable-behavior constraints. DDD artifacts remain hypotheses; `context_hypothesis`, inferred, unverified, not-detected, or capped coverage cannot prove absence. For boundary changes, require a before/after parity baseline, rollback or forward-recovery criteria, and checks of observable behavior, including errors and side effects.

Operationalize clean-code guidance as evidence, not a score. Name repository-configured mechanical checks when available, such as formatter/linter/type checks, diff-scoped complexity/coupling/duplication diagnostics, test wiring, artifact/schema synchronization, and existing repository gates. Report unavailable or unconfigured checks as such; do not invent universal thresholds. Keep heuristic review prompts separate and cited: responsibility/owner, dependency direction, side effects and error behavior, naming/domain language, cohesion, abstraction necessity, comment intent, test seam, invariant, and rollback rationale.

For large or multi-session plans, the draft must additionally define, up front: (a) a completion contract — the definition of done plus the ordered close-out sequence; (b) a continuation policy — the session unit, checkpoint cadence, expected cycles, and the exact guard command; (c) phase boundaries that state what a single session is asked to finish and what is deferred to later sessions; and (d) an up-front enumeration of every task blocked on a user decision, naming the decision each waits on. This is a checklist requirement verified by prose review; machine enforcement of it is deferred, and all existing required fields are retained.

The plan must define these states for a future, separately invoked `csm-build` session:

`RECOVER -> VALIDATE -> SELECT -> DISPATCH -> INTEGRATE -> VERIFY -> REVIEW -> REPAIR -> CHECKPOINT`

After `CHECKPOINT`, that future session transitions to `SELECT` for another cycle, `COMPLETE` when all acceptance criteria have evidence, or `BLOCKED` when progress requires a user decision or unsafe action. Do not enter any of these execution states while creating the plan.

### 5. CRITIQUE

1. Give the full draft and research evidence to a critique subagent that did not author the draft. For small, low-risk plans the primary agent may perform this critique directly, per Scale To The Ask.
2. Require a hostile but constructive review for errors, omissions, infeasible steps, weak validation, dependency mistakes, unsafe actions, conflicts, ambiguities, hidden assumptions, insufficient rollback or recovery, over-engineering or speculative structure, and opportunities for safe parallelism. Also audit build-consumption readiness: every task has a runnable acceptance signal, a risk classification, explicit anti-scope, genuinely non-overlapping write ownership within its parallel group, tiered validation, and a concrete spike question where uncertainty remains. Audit that every acceptance signal is a single positive assertion with no disjunctive or deferral escape hatch (`node csm-plan/lib/loop-evaluator.mjs lint --record <plan>` reports none).
3. Require every finding to cite the affected plan section, severity, reasoning, and a concrete correction or research question.

### 6. REMEDIATE

1. Do not give remediation back to the critic. Use one or more different subagents.
2. Partition independent findings and investigate them concurrently with the same evidence and safety requirements as `RESEARCH`.
3. Reconcile the remediation output and update the draft. Record how every critique finding was resolved, disproved, deferred, or converted into an explicit blocker.
4. Return to `CRITIQUE` or `RESEARCH` if remediation materially changes the design or exposes new uncertainty.
5. When a remediation resolves a critique finding against a task, persist it with `recordRepair(plan, { taskId, finding, severity, resolution, evidence })` (`lib/loop-evaluator.mjs`) so `repairAttempts` and `critiqueResolution` are written, never left write-only.

### 7. VERIFY

The primary agent must personally review the complete plan. Do not delegate this gate. Verify that:

- the plan will achieve the stated goal and every acceptance criterion maps to numbered work and validation;
- every task names a runnable acceptance signal, a risk classification, explicit anti-scope, and a spike question wherever uncertainty remains;
- tasks are executable in dependency order and parallel groups are genuinely independent;
- named files, interfaces, commands, and tooling match the observed repository;
- implementation, integration, tests, migration, security, operability, documentation, and recovery are covered where relevant;
- assumptions and unresolved decisions are explicit;
- large plans define a completion contract (definition of done plus close-out sequence), a continuation policy (session unit, checkpoint cadence, expected cycles, and the exact guard command), and phase boundaries bounding what a single session must finish; this checklist is prose-tested and machine enforcement is deferred;
- every task blocked on a user decision is enumerated up front, naming the decision it waits on;
- a fresh agent can recover state and identify the exact next action after interruption;
- completion requires observed evidence rather than task-status claims.
- the In-Loop Completion Enforcement record is complete: every cycle carries a journaled `csm-plan-evaluator-receipt/1`, the loop guard was run for the current record and reported no outstanding work, and no task remains pending, in-progress, or blocked before any completion closure;
- every acceptance signal is a single positive assertion; no disjunctive or deferral escape hatch survives, and every genuine deferral is a `blocked` task naming the user decision it waits on;
- the Applicability block is exactly one valid `csm-applicability/1` JSON record, its decision matches the recorded signals and task slices, and `warranted`/`mixed` work has no missing required obligation;
- explicit opt-in, lightweight bypass, and mixed-scope rules are applied without using LOC or file count, and legacy plans without the block remain accepted;
- every explicitly referenced DDD artifact has a registered relative path, validated format/run-ID relationship, hypothesis status/basis/confidence, and disclosed coverage gaps; no `not_detected`, inferred, unverified, or capped result is treated as proof of absence;
- boundary changes include cited parity-baseline, rollback or forward-recovery, and observable-behavior evidence, while configured mechanical checks are distinguished from heuristic clean-code prompts and no subjective score or universal threshold is used.

Address every issue found. Cycle back as needed; do not approve a plan merely because the requested review stages ran.

### 8. SAVED

Save the final plan under `.agents/plans/<date>-<goal-slug>-csm.json` at the repository root. Validate before atomic no-replace publication; if the destination exists, refuse and preserve both artifacts. Legacy Markdown is history and cannot be used as machine input.

Saving a plan is not a terminal closure. At SAVED every implementation task remains `pending` and the plan status is `ready`, so the loop guard correctly reports work remaining for the future execution loop — do not mark the plan `complete` here. csm-plan terminalizes a plan only through `closePlan` (which requires a passing evaluator receipt and no outstanding tasks) or `supersedePlanArtifact` when a successor is created.

Commit only when the user explicitly authorizes it in the current invocation; otherwise do not invoke Git commit. When authorized, verify the owned pathset is exactly the new plan file and use `git commit --only -- <plan path>` with no bare `git commit`; verify the resulting commit contains no unrelated staged path and leave unrelated staged work untouched. Run `make precommit` and proceed only on exit 0 before `git commit --only -- <plan path>`. Never push unless explicitly requested. If the working directory is not a git repository, skip the commit and note why.

In the final response, scale the display to the ask: small/quick runs finish with a summary, the saved path, and evidence highlights; large runs display the complete final plan, not only a summary or path. Also report the saved path, the commit hash or the reason the commit was skipped, the plan's `ready` or `blocked` status, and any user decisions still required. Explicitly state that implementation was not started. Then stop; do not invoke another skill or execute the first transition.

## In-Loop Completion Enforcement

Enforcement is deterministic and in-loop; it never depends on model obedience. This section applies to every cycle of the state machine and to any terminal action on a plan.

1. **Per-cycle evaluator (mandatory).** Before the state machine advances from any state, and always before SAVED or any plan closure, dispatch a fresh, independent evaluator subagent that did not author the current state. It reads only the durable plan record — Control, journal, task statuses, current-state evidence, and the goal/acceptance contract — and returns exactly one binding verdict: `continue`, `complete`, or `blocked`, with evidence. The evaluator must not see or restate chat history as evidence, and it must find its own supporting citations in the record. Journal the verdict as a `csm-plan-evaluator-receipt/1` receipt in the Progress Journal before advancing; a cycle without a journaled receipt does not count as evaluated. The receipt's inputs are restricted to durable state, matching `EVALUATOR_CONTRACT` in `lib/plan.mjs`.
2. **Deterministic loop guard.** Run `node csm-plan/lib/loop-evaluator.mjs guard --record <plan-path>` each cycle and immediately before any terminal action. Exit `0` means no outstanding work and is the only code that permits terminalization; exit `2` means work remains (the loop must continue or recover); exit `1` (unreadable/malformed record) is a fail-closed error that also blocks terminalization. The guard is status-only and deterministic: any non-terminal task, a non-empty `control.activeTasks`, or a non-terminal lifecycle status is outstanding work. It reads the durable record, not the transcript, so skipping the evaluator cannot manufacture completion.
3. **Closure requires a passing receipt.** A plan with pending, in-progress, or blocked tasks cannot be closed as `complete`, and `closePlan` refuses without a journaled `verdict: complete` receipt and a clear task predicate. Use `closePlan` for completion closure; a non-passing verdict cannot advance to a terminal state. The receipt must have been evaluated for this plan (same identity, goal, acceptance criteria and control; a journaled receipt may predate a cursor move within the same cycle), and a plan with no tasks never completes. `appendPlanJournal` applies the same gate to any `-> COMPLETE` event: no open task or active task on either revision, plus a passing receipt on `csm-plan/2`.
4. **Supersession is the successor path.** When a successor plan is created, close the predecessor through the typed `/2` supersession pointer with `supersedePlanArtifact` (`closePredecessorOnSuccessor`): the predecessor becomes `superseded` with `control.currentState: STOP` and `nextTransition: none; closed as superseded`, and its pending tasks are preserved as the superseded record. Supersession is the one terminal path allowed to retain pending tasks because the successor artifact is the authority; completion closure is not.
5. **Single positive acceptance signals.** `lintAcceptanceSignal` refuses disjunctive `Either ... OR ...` signals and any `OR record/document a deferral/waive/skip` escape hatch. Run `node csm-plan/lib/loop-evaluator.mjs lint --record <plan-path>` in DRAFT, CRITIQUE, and VERIFY. A genuine deferral is a `blocked` task carrying the user decision it waits on; it never closes the plan and never counts as acceptance.

## Optional Jev Decision Points

Jev (the optional host-mediated typed-decision layer) is off by default and observational; absent or disabled, behavior is unchanged. Its csm-plan output is advisory-only — Jev never owns acceptance, security, or completion:

- `deep-research-dispatch` (apply, reversible): Jev may suggest when to dispatch csm-deep-research.
- `critique-severity` (advisory): Jev may suggest a severity for a critique finding.
- `task-risk` (advisory): Jev may suggest a risk tier for a task.

Never-Jev boundary: BL2 (the csm-build dispatch/acceptance-signal point) must not feed or alter the deterministic acceptance-signal lint in `csm-plan/lib/loop-evaluator.mjs`. Applicability authority and the acceptance-signal lint stay deterministic.

When opted in, `critique-severity` and `task-risk` may be consulted first as
advisory hints through the consult seam; the CRITIQUE subagent and primary
dispatch remain the authority and are the fallback. No hint reaches the
acceptance-signal lint or the applicability record.

## Required Plan Document

Use this structure:

````markdown
format: csm-plan/1

# <Goal> CSM Plan

## How To Execute

- Start work only through a separate, explicit csm-build invocation naming this plan; the planning session must not begin execution.
- Commit policy and live state are maintained in Control by csm-build.
- Risk summary: <task counts by risk tier; tasks that always require independent review>

## Control

- Plan ID: <stable slug>
- Status: ready | in_progress | blocked | paused | complete
- Current CSM state: NOT_STARTED
- Cycle: 0
- Commits: allowed | disabled
- Last checkpoint: <timestamp and summary>
- Last model/run: <model and run that last wrote this plan>
- Next transition: On a future explicit csm-build invocation, NOT_STARTED -> RECOVER
- Active tasks: none
- Blockers: none
- Resume: re-read Last checkpoint, latest journal row, Recovery notes of all non-COMPLETE tasks, Discovered Requirements, and the working-tree diff

## Goal

<goal, deliverables, constraints, exclusions>

## Acceptance Criteria

1. <measurable outcome and required evidence>

Large or multi-session plans additionally record, in prose (checklist requirement; machine enforcement of it is deferred), without adding new required H2 sections:

- Completion contract: the definition of done plus the ordered close-out sequence.
- Continuation policy: session unit, checkpoint cadence, expected cycles, and the exact guard command.
- Phase boundaries: what a single session is asked to finish and what is deferred to later sessions.
- Blocked decisions: enumerate up front every task blocked on a user decision, naming the decision each waits on; record `none` when there are none.

## Current-State Evidence

- <observation with file:line, command result, schema, or source>

### Applicability

New plans must include exactly one fenced JSON applicability record here. Legacy plans without this subsection remain valid and retain the existing lightweight behavior. The record is evidence of the planning decision, not a claim that DDD inference is ground truth.

```json csm-applicability/1
{
  "format": "csm-applicability/1",
  "decision": "lightweight",
  "mode": "risk-first",
  "matchedSignals": [],
  "evidence": [
    {
      "source": "brief",
      "locator": "request",
      "observation": "No high-consequence signal detected"
    }
  ],
  "obligations": [],
  "taskApplicability": { "warranted": [], "lightweight": [] },
  "dddArtifacts": [],
  "unresolvedRisks": [],
  "bypass": { "requested": false, "rationale": null }
}
```

Use only the enumerated signals from INTAKE. Precedence is deterministic: mixed task slices take precedence and yield `mixed`; otherwise explicit opt-in or an explicit DDD/architecture/refactor request, then any high-consequence signal, yields `warranted`; no signal yields `lightweight`; a valid `lightweight-bypass` remains lightweight. Never use LOC or file count as a signal. A bypass must have a rationale and no matched high-consequence signal. A malformed or duplicate block is invalid; an absent block is the legacy compatibility path.

When `dddArtifacts` is non-empty, each item is an object with relative `report` and `graph` paths plus `runId`, `reportRunId`, and `graphRunId`; all IDs must match. The graph must be machine-valid and the Markdown report must expose the `csm-ddd-report/1` frontmatter envelope, coverage limitations, and matching IDs. Claims retain status, basis, and confidence; missing or capped evidence creates an obligation or uncertainty, never a synthesized seam.

## Assumptions And Decisions

| ID  | Statement | Type | Evidence or rationale | Status |
| --- | --------- | ---- | --------------------- | ------ |

## R&D Record

| ID  | Question | Method/tool | Isolation and no-change evidence | Observation | Plan implication |
| --- | -------- | ----------- | -------------------------------- | ----------- | ---------------- |

## Discovered Requirements

<constraints discovered during planning — lint rules, style constraints, environment quirks, interface gotchas — with evidence; csm-build appends new discoveries each cycle and applies them to all remaining tasks>

## Design

<target behavior, boundaries, interfaces, data flow, and key decisions>

## Execution Graph

<dependencies, critical path, and safe parallel groups>

## Numbered Plan

1. [pending] <task title>
   - Task ID: T001
   - Depends on: none
   - Parallel group: G1
   - Risk: low | standard | high (flag security, data, destructive, or public-interface impact)
   - Owned scope: <non-overlapping files/components>
   - Not in scope: <explicit exclusions and do-not-touch items>
   - Spike candidate: <concrete question to prove and isolation expectations, or none>
   - Actions: <specific implementation actions>
   - Acceptance signal: <the one runnable command/test whose pass objectively proves this task done, with expected result>
   - Validation: <supporting checks, cheapest first, with expected results>
   - Acceptance evidence: <what must be recorded before completion>
   - Repair attempts: 0
   - Recovery note: <how to detect partial work and resume safely>

## Verification Strategy

<incremental, integration, and final verification, ordered cheapest-first: lint/typecheck before unit, unit before integration, integration before repo-wide. Name which checks are fast per-task gates and which are expensive batch or final gates, which can run in parallel, and any known flaky or environment-sensitive checks>

## Risks And Recovery

<risks, mitigations, rollback or forward-recovery strategy>

## Critique Resolution

| Finding | Severity | Resolution | Evidence |
| ------- | -------- | ---------- | -------- |

## Progress Journal

| Timestamp | Cycle | Transition | Tasks | Evidence/result | Next state |
| --------- | ----- | ---------- | ----- | --------------- | ---------- |

## Completion Review

<filled by csm-build when all criteria are verified>
````

Use stable task IDs even if numbering changes. Status values are `pending`, `in_progress`, `completed`, or `blocked`, but every implementation task must be `pending` in a newly created plan. Keep enough evidence in the document for another agent to resume without relying on chat history. `Repair attempts` starts at 0; csm-build increments it and maintains Control, Discovered Requirements, Progress Journal, and Completion Review during execution.
